using System;
using System.IO;
using System.IO.Compression;
using System.Text;
using GxMcp.Worker.Models;
using GxMcp.Worker.Helpers;
using System.Threading;
using System.Threading.Tasks;
using System.Linq;
using System.Collections.Generic;
using System.Collections.Concurrent;
using Artech.Architecture.Common.Objects;
using Artech.Genexus.Common.Parts;
using GxMcp.Worker.Services.Structure;

namespace GxMcp.Worker.Services
{
    public class IndexCacheService
    {
        // PERFORMANCE (W-A3): bump the disk-flush throttle so write bursts during bulk index
        // don't thrash. The in-memory index is always current; the on-disk copy is for
        // cold-start only, so a slightly stale snapshot is acceptable.
        private const int FlushThrottleSeconds = 30;

        private SearchIndex _index;
        private string _indexPath;

        public event Action<SearchIndex> OnIndexReady;

        private void FireIndexReady()
        {
            try
            {
                var idx = _index;
                if (idx != null) OnIndexReady?.Invoke(idx);
            }
            catch { }
        }

        // ── Dirty-generation tracking (stale-index-forever fix) ─────────────────
        // Every in-memory mutation bumps _dirtyGeneration; a successful FlushToDisk
        // records the generation it captured at snapshot time into _flushedGeneration.
        // FlushNow() only reports success once the generation that was dirty at its
        // entry is confirmed on disk — so callers (KbService) can gate the meta
        // sidecar on a body that actually contains their changes. _flushedGeneration
        // starts at -1 so a clean index still gets one real write on FlushNow().
        private long _dirtyGeneration = 0;
        private long _flushedGeneration = -1;
        // Plan 003: bare MarkDirty() (no key known at the call site) conservatively marks
        // every shard dirty — used by whole-index replace paths (ReplaceAll/UpdateIndex).
        // MarkDirtyForKey is the precise per-object path (UpdateEntry/RemoveEntry/…) that
        // only dirties the one shard the mutated storage key falls into, which is what
        // lets FlushToDisk skip clean shards instead of re-serializing everything.
        // Ordem importa: shard primeiro, geração depois. Um flush que capturar a geração
        // após o Increment tem garantia (fence do Interlocked) de enxergar os shards já
        // marcados; na ordem inversa, um flush podia capturar a geração nova sem o shard
        // e gravar _flushedGeneration sem a mutação (stale-index-forever).
        private long MarkNonSourceDirty()
        {
            return System.Threading.Interlocked.Increment(ref _dirtyGeneration);
        }

        internal void MarkDirty() { MarkAllShardsDirty(); MarkNonSourceDirty(); }
        internal void MarkDirtyForKey(string storageKey) { MarkShardDirty(storageKey); MarkNonSourceDirty(); }

        // FullSource is already a complete primary source read. It does not change the
        // object set, lifecycle high-water-mark, or enrichment state, so this narrow dirty
        // path may retain the previous sidecar and make the promotion useful after restart.
        internal void MarkSourceDirtyForKey(string storageKey)
        {
            MarkShardDirty(storageKey);
            System.Threading.Interlocked.Increment(ref _dirtyGeneration);
        }

        internal long DirtyGeneration => System.Threading.Interlocked.Read(ref _dirtyGeneration);

        // ── Sharded on-disk snapshot (plan 003) ─────────────────────────────────
        // Fixed number of buckets keyed by a stable hash of the storage key ("Type:Name").
        // A flush only re-serializes shards containing entries dirtied since the last
        // flush, so cost scales with dirty-entry count instead of total index size.
        internal const int ShardCount = 16;

        // Which shards have unflushed changes. Starts fully populated: FlushedGeneration
        // begins at -1 (nothing confirmed on disk yet), so until the first real flush
        // succeeds every shard is — by definition — potentially dirty. This also covers
        // the legacy-snapshot migration case: loading an old single-file body doesn't
        // clear any shard, so the very next flush writes the complete sharded layout.
        private readonly ConcurrentDictionary<int, byte> _dirtyShards = MakeAllDirty();
        private static ConcurrentDictionary<int, byte> MakeAllDirty()
        {
            var d = new ConcurrentDictionary<int, byte>();
            for (int i = 0; i < ShardCount; i++) d[i] = 1;
            return d;
        }
        private void MarkAllShardsDirty() { for (int i = 0; i < ShardCount; i++) _dirtyShards[i] = 1; }
        private void MarkShardDirty(string storageKey) { if (!string.IsNullOrEmpty(storageKey)) _dirtyShards[ShardOf(storageKey)] = 1; }

        // FNV-1a 32-bit over the upper-invariant chars. NOT String.GetHashCode — that's
        // randomized per-process in .NET (security hardening), so it can't be used to
        // decide an on-disk shard id that has to mean the same thing across runs.
        internal static int ShardOf(string storageKey)
        {
            if (string.IsNullOrEmpty(storageKey)) return 0;
            unchecked
            {
                uint hash = 2166136261;
                for (int i = 0; i < storageKey.Length; i++)
                {
                    char c = storageKey[i];
                    char upper = (c >= 'a' && c <= 'z') ? (char)(c - 32) : char.ToUpperInvariant(c);
                    hash ^= upper;
                    hash *= 16777619;
                }
                return (int)(hash % ShardCount);
            }
        }

        // Test observability: per-shard write counter so a shard-isolation test can assert
        // that dirtying one entry only rewrites that entry's shard file.
        private readonly ConcurrentDictionary<int, long> _shardWriteCounts = new ConcurrentDictionary<int, long>();

        // Issue #345: publication I/O accounting, kept apart from SDK timings so the
        // cost of a publication can be read directly rather than inferred. `_shardReuseBytes`
        // is what the new generation inherited instead of copying; `_shardLinkCounts` is
        // how many of those were hard-linked rather than copied, so a filesystem without
        // link support is visible as a fallback instead of a silent regression.
        private readonly ConcurrentDictionary<int, long> _shardReuseBytes = new ConcurrentDictionary<int, long>();
        private readonly ConcurrentDictionary<int, long> _shardLinkCounts = new ConcurrentDictionary<int, long>();
        private readonly ConcurrentDictionary<int, long> _shardHashCarryForward = new ConcurrentDictionary<int, long>();

        /// <summary>Total bytes a publication inherited rather than re-serialized. Observability.</summary>
        internal long ShardReuseBytes => _shardReuseBytes.Values.Sum();

        /// <summary>Publications whose manifest carried hashes forward instead of recomputing them.</summary>
        internal long ShardHashCarryForwardCount => _shardHashCarryForward.Values.Sum();

        /// <summary>Shards hard-linked rather than copied in the most recent publications.</summary>
        internal long ShardLinkedCount => _shardLinkCounts.Values.Sum();

        private int _lastPublicationShardsWritten;
        private int _lastPublicationShardsReused;

        /// <summary>Shards re-serialized by the most recent publication.</summary>
        internal int LastPublicationShardsWritten => System.Threading.Volatile.Read(ref _lastPublicationShardsWritten);

        /// <summary>Shards inherited from the previous generation by the most recent publication.</summary>
        internal int LastPublicationShardsReused => System.Threading.Volatile.Read(ref _lastPublicationShardsReused);
        // Mutations observed while the lite walk builds its replacement list.
        private readonly ConcurrentDictionary<string, byte> _liteWalkMutations = new ConcurrentDictionary<string, byte>(StringComparer.OrdinalIgnoreCase);
        private readonly ConcurrentDictionary<string, byte> _liteWalkRemovals = new ConcurrentDictionary<string, byte>(StringComparer.OrdinalIgnoreCase);
        private volatile bool _liteWalkActive;
        internal void BeginLiteWalk()
        {
            _liteWalkMutations.Clear();
            _liteWalkRemovals.Clear();
            _liteWalkActive = true;
        }
        internal void EndLiteWalk() => _liteWalkActive = false;
        internal long ShardWriteCountForTest(int shardId) => _shardWriteCounts.TryGetValue(shardId, out var v) ? v : 0;
        internal void ResetShardWriteCountsForTest() => _shardWriteCounts.Clear();

        // PERF-02: HasPendingEnrichment used to scan the whole Objects map on every
        // qualifying search — O(n) per call, worst-case a full walk once everything is
        // enriched (no early exit). Cache the result against _dirtyGeneration: any mutation
        // bumps the generation, so a cache hit means Objects is byte-for-byte the same set
        // it was scanned against. Steady state (drained) → cache hit, no scan; during
        // enrichment the generation moves each write but the rescan early-exits at the
        // first un-enriched entry. A Tuple<gen,result> read/written through a volatile
        // reference is torn-read-free. A missed generation bump can only cost an extra
        // scan, never a wrong-but-cached answer.
        private volatile System.Tuple<long, bool> _pendingEnrichCache;
        internal long FlushedGeneration => System.Threading.Interlocked.Read(ref _flushedGeneration);
        internal bool IsFullyFlushed => FlushedGeneration >= DirtyGeneration;
        // PERFORMANCE (W-A3): mirror path with .gz extension. Derived from _indexPath so
        // the two never drift; new flushes go here gzipped, legacy plain-JSON still readable.
        private string _indexPathGz => _indexPath + ".gz";
        // Plan 003: sharded snapshot directory + manifest, derived from _indexPath the same
        // way _indexPathGz is so the paths never drift relative to each other.
        private string _shardDirPath => string.IsNullOrEmpty(_indexPath) ? null : _indexPath + "_shards";
        private string _shardManifestPath => string.IsNullOrEmpty(ActiveShardDirPath) ? null : Path.Combine(ActiveShardDirPath, "manifest.json");
        private string _snapshotSlotsPath => string.IsNullOrEmpty(_indexPath) ? null : _indexPath + "_slots";
        private string _snapshotPointerPath => string.IsNullOrEmpty(_snapshotSlotsPath) ? null : Path.Combine(_snapshotSlotsPath, "certified.json");
        private string _liteCheckpointSlotsPath => string.IsNullOrEmpty(_indexPath) ? null : _indexPath + "_checkpoints";
        private string _liteCheckpointPointerPath => string.IsNullOrEmpty(_liteCheckpointSlotsPath) ? null : Path.Combine(_liteCheckpointSlotsPath, "latest.json");
        private string _certifiedSlotPath;
        private const int SnapshotMutexTimeoutMs = 30000;
        private string ActiveShardDirPath => _certifiedSlotPath ?? _shardDirPath;
        private string ShardFilePath(int shardId) => Path.Combine(ActiveShardDirPath, string.Format("shard_{0:00}.json.gz", shardId));

        // Test observability only — lets tests locate on-disk shard/manifest files without
        // duplicating the path-derivation logic above.
        internal string ShardDirPathForTest => _shardDirPath;
        internal string ShardManifestPathForTest => _shardManifestPath;
        internal string ShardFilePathForTest(int shardId) => ShardFilePath(shardId);
        internal string IndexPathForTest => _indexPath;
        internal string IndexPathGzForTest => _indexPathGz;
        internal string SnapshotSlotsPathForTest => _snapshotSlotsPath;
        internal string SnapshotPointerPathForTest => _snapshotPointerPath;
        internal string CertifiedSlotPathForTest => _certifiedSlotPath;
        private BuildService _buildService;
        private bool _initialized = false;
        private readonly object _lock = new object();
        private TaskCompletionSource<SearchIndex> _loadState;
        private int _loadInvocationCount;
        internal int LoadInvocationCountForTest => System.Threading.Volatile.Read(ref _loadInvocationCount);
        private int _shardFileOpenCount;
        internal int ShardFileOpenCountForTest => System.Threading.Volatile.Read(ref _shardFileOpenCount);
        private DateTime _lastFlushTime = DateTime.MinValue;
        private bool _savingInProgress = false;
        // PERFORMANCE (W-M2): track consecutive flush failures so a silently failing
        // disk (full / locked / permission) surfaces through whoami instead of going
        // unnoticed until the next cold start finds a stale snapshot.
        private static int _consecutiveFlushFailures = 0;
        private static DateTime _lastFlushSuccessUtc = DateTime.MinValue;
        private static string _lastFlushErrorMessage = null;
        public static int ConsecutiveFlushFailures => System.Threading.Volatile.Read(ref _consecutiveFlushFailures);
        public static DateTime LastFlushSuccessUtc => _lastFlushSuccessUtc;
        public static string LastFlushErrorMessage => _lastFlushErrorMessage;

        // Fase 0 instrumentation: per-sub-step enrichment timing accumulators (raw
        // Stopwatch ticks, Interlocked because the ref/textual scans run on the
        // background dispatcher thread). These decide whether Fase 3 parallelization
        // is worth it: typeExtract+embedding are CPU-only (parallelizable), refScan is
        // STA-bound (GetReferences). Snapshot via GetEnrichTimingSummary() at drain end.
        // NOTE: refScan/textualScan are enqueued on Program.EnqueueBackground and may
        // still be accumulating when [ENRICH-DONE] is logged — read as "work so far".
        private static long _enrichTypeExtractTicks = 0;
        private static long _enrichEmbeddingTicks = 0;
        private static long _enrichRefScanTicks = 0;
        private static long _enrichTextualScanTicks = 0;
        public static string GetEnrichTimingSummary()
        {
            double tickToMs = 1000.0 / System.Diagnostics.Stopwatch.Frequency;
            long te = System.Threading.Interlocked.Read(ref _enrichTypeExtractTicks);
            long em = System.Threading.Interlocked.Read(ref _enrichEmbeddingTicks);
            long rs = System.Threading.Interlocked.Read(ref _enrichRefScanTicks);
            long ts = System.Threading.Interlocked.Read(ref _enrichTextualScanTicks);
            return $"typeExtractMs={(long)(te * tickToMs)} embeddingMs={(long)(em * tickToMs)} refScanMs={(long)(rs * tickToMs)} textualScanMs={(long)(ts * tickToMs)}";
        }

        private readonly VectorService _vectorService = new VectorService();

        // PERFORMANCE (W-M5): cache resolved hierarchy by object Guid to avoid re-walking
        // the parent chain on repeated UpdateEntry calls for the same object. Invalidated
        // on Clear/RemoveEntry. Bulk-index hits each Guid once so the win comes from
        // incremental re-indexing after saves.
        private readonly ConcurrentDictionary<Guid, (string ParentName, string ParentPath, string Path, string ModuleName)> _hierarchyCache
            = new ConcurrentDictionary<Guid, (string, string, string, string)>();

        // v2.3.8 (Task 1.1): unified IndexState surface so downstream services (whoami,
        // search, analyze) share a single source of truth for index readiness.
        private IndexState _state = new IndexState { Status = "Cold", TotalObjects = 0 };
        private readonly object _stateLock = new object();

        // issue #25 #1: an index-state-change signal so a `lifecycle status wait`
        // call can block and return the moment the state transitions (or a walk
        // progress tick lands) instead of polling. Fires on every Mark* transition
        // and on MarkReindexProgress. Arm-then-check pattern in the caller avoids
        // missing a transition between the state read and the wait.
        private readonly System.Threading.ManualResetEventSlim _stateSignal =
            new System.Threading.ManualResetEventSlim(false);
        private void SignalStateChanged() { try { _stateSignal.Set(); } catch { } }
        /// <summary>Wakes status waiters when the index operation finishes: a freshness wait
        /// also depends on the operation, which changes without any cache-state transition.</summary>
        public void NotifyOperationCompleted() { SignalStateChanged(); }
        /// <summary>Arm the state-change signal before reading state, so a change
        /// that lands before the subsequent WaitStateSignal is not missed.</summary>
        public void ArmStateSignal() { try { _stateSignal.Reset(); } catch { } }
        /// <summary>Block up to <paramref name="timeoutMs"/> for the next index-state
        /// transition or walk progress tick. Returns true if signalled, false on timeout.</summary>
        public bool WaitStateSignal(int timeoutMs)
        {
            if (timeoutMs <= 0) return false;
            try { return _stateSignal.Wait(timeoutMs); } catch { return false; }
        }

        public IndexState GetState()
        {
            IndexState snapshot;
            lock (_stateLock)
            {
                snapshot = new IndexState
                {
                    Status = _state.Status,
                    Freshness = _state.Freshness,
                    LastIndexedAt = _state.LastIndexedAt,
                    LastSuccessfulScanAt = _state.LastSuccessfulScanAt,
                    TotalObjects = _state.TotalObjects,
                    Progress = _state.Progress,
                    EtaMs = _state.EtaMs,
                    LitePassCompletedUtc = _state.LitePassCompletedUtc,
                    EnrichmentStartedUtc = _state.EnrichmentStartedUtc
                };
            }

            // KbService owns the worker activity lease; keep it out of the cache
            // state machine so a stalled build remains observable without changing
            // Ready/Reindexing availability semantics.
            var kb = KbService;
            if (kb != null)
            {
                var activity = kb.GetIndexOperationSnapshot();
                snapshot.OperationId = activity.OperationId;
                snapshot.OperationState = activity.State;
                snapshot.OperationActive = activity.Active;
                snapshot.WorkerAlive = activity.WorkerAlive;
                snapshot.Recoverable = activity.Recoverable
                    || (string.Equals(snapshot.Status, "Cold", StringComparison.OrdinalIgnoreCase)
                        && string.Equals(activity.State, "Idle", StringComparison.OrdinalIgnoreCase));
                snapshot.Stalled = activity.Stalled;
                snapshot.LastProgressAtUtc = kb.IndexLastProgressAtUtc;
                snapshot.StalledAtUtc = activity.StalledAtUtc;
            }
            return snapshot;
        }

        public void MarkReindexStarted(int totalEstimated)
        {
            lock (_stateLock)
            {
                _state.Status = "Reindexing";
                _state.Freshness = "refreshing";
                _state.Progress = 0;
                _state.EtaMs = null;
                _state.LastIndexedAt = null;
                _state.TotalObjects = totalEstimated;
            }
            // Fase 0: re-arm the once-per-build [TIME-TO-USABLE] guards so a repeated
            // force-reindex in the same process logs the milestones again.
            System.Threading.Interlocked.Exchange(ref _loggedUltraLiteUsable, 0);
            System.Threading.Interlocked.Exchange(ref _loggedLiteUsable, 0);
            // Reset the enrichment-timing accumulators so [INDEX-SAVE]/[ENRICH-DONE] report
            // per-build cost, not a process-global cumulative total across multiple builds.
            System.Threading.Interlocked.Exchange(ref _enrichTypeExtractTicks, 0);
            System.Threading.Interlocked.Exchange(ref _enrichEmbeddingTicks, 0);
            System.Threading.Interlocked.Exchange(ref _enrichRefScanTicks, 0);
            System.Threading.Interlocked.Exchange(ref _enrichTextualScanTicks, 0);
            // Issue #594: a rebuild is the one point where a new KB/SDK view can appear,
            // so it re-arms the textual-scan breaker.
            ResetTextualScanBreaker();
            SignalStateChanged();
        }

        public void MarkReindexProgress(double progress, int etaMs)
        {
            lock (_stateLock)
            {
                _state.Progress = progress;
                _state.EtaMs = etaMs;
            }
            SignalStateChanged();
        }

        public void MarkIndexFailed()
        {
            lock (_stateLock)
            {
                _state.Status = "Cold";
                _state.Freshness = "stale";
                _state.Progress = null;
                _state.EtaMs = null;
            }
            SignalStateChanged();
        }

        /// <summary>
        /// Publishes a validated on-disk index without claiming that the current KB
        /// has been scanned in this worker lifetime. The snapshot timestamp is the
        /// last known successful scan, while Freshness remains stale until a delta
        /// or full scan completes.
        /// </summary>
        public void MarkIndexRestored(int totalObjects, DateTime? snapshotCapturedAtUtc)
        {
            DateTime? captured = snapshotCapturedAtUtc.HasValue
                ? SdkTimestampNormalizer.NormalizeUtc(snapshotCapturedAtUtc.Value)
                : (DateTime?)null;
            lock (_stateLock)
            {
                _state.Status = "Ready";
                _state.Freshness = "stale";
                _state.LastIndexedAt = captured;
                _state.LastSuccessfulScanAt = captured;
                _state.TotalObjects = totalObjects;
                _state.Progress = null;
                _state.EtaMs = null;
            }
            SignalStateChanged();
        }

        /// <summary>Marks a usable snapshot as being checked against the open KB.</summary>
        public void MarkIndexRefreshing()
        {
            lock (_stateLock)
            {
                _state.Freshness = "refreshing";
            }
            SignalStateChanged();
        }

        public void MarkIndexComplete(int totalObjects)
        {
            lock (_stateLock)
            {
                _state.Status = "Ready";
                _state.Freshness = "current";
                _state.LastIndexedAt = DateTime.UtcNow;
                _state.LastSuccessfulScanAt = _state.LastIndexedAt;
                _state.TotalObjects = totalObjects;
                _state.Progress = null;
                _state.EtaMs = null;
            }
            SignalStateChanged();
            FireIndexReady();
        }

        // Fase 0: log [TIME-TO-USABLE] once per usable milestone so the SM warmup
        // (captured in sdkReadyMs) is cleanly separated from the object walk
        // (sinceSdkReadyMs). processMs is absolute since process start.
        private static int _loggedUltraLiteUsable = 0;
        private static int _loggedLiteUsable = 0;

        public void MarkLitePassComplete(int totalObjects)
        {
            lock (_stateLock)
            {
                _state.Status = "LiteReady";
                _state.Freshness = "current";
                _state.TotalObjects = totalObjects;
                _state.LitePassCompletedUtc = DateTime.UtcNow;
                _state.LastSuccessfulScanAt = _state.LitePassCompletedUtc;
                _state.Progress = 1.0;
                _state.EtaMs = 0;
            }
            if (System.Threading.Interlocked.Exchange(ref _loggedLiteUsable, 1) == 0)
            {
                long p = Program.ProcessElapsedMs;
                Logger.Info($"[TIME-TO-USABLE] event=liteReady processMs={p} sdkReadyMs={Program.SdkReadyAtMs} sinceSdkReadyMs={Math.Max(0, p - Program.SdkReadyAtMs)} objects={totalObjects}");
            }
            SignalStateChanged();
        }

        // v2.6.9 perf: signal that the lite walk has emitted enough entries to
        // make list_objects / query / inspect useful, even though it hasn't
        // walked the full catalogue yet. Status stays at "UltraLiteReady" until
        // MarkLitePassComplete promotes it to "LiteReady". Partial flag lets
        // ListService surface a `partial:true` hint so the agent knows the
        // catalogue is still growing.
        public void MarkUltraLiteReady(int objectsSoFar)
        {
            lock (_stateLock)
            {
                // Don't downgrade if we've already advanced past UltraLite.
                if (_state.Status == "LiteReady" || _state.Status == "Enriching" || _state.Status == "Ready")
                    return;
                _state.Status = "UltraLiteReady";
                _state.Freshness = "refreshing";
                _state.TotalObjects = objectsSoFar;
                _state.Progress = null;
                _state.EtaMs = null;
            }
            if (System.Threading.Interlocked.Exchange(ref _loggedUltraLiteUsable, 1) == 0)
            {
                long p = Program.ProcessElapsedMs;
                Logger.Info($"[TIME-TO-USABLE] event=ultraLiteReady processMs={p} sdkReadyMs={Program.SdkReadyAtMs} sinceSdkReadyMs={Math.Max(0, p - Program.SdkReadyAtMs)} objects={objectsSoFar}");
            }
            SignalStateChanged();
        }

        public void MarkEnrichmentStarted()
        {
            lock (_stateLock)
            {
                _state.Status = "Enriching";
                _state.Freshness = "current";
                _state.EnrichmentStartedUtc = DateTime.UtcNow;
                _state.Progress = 0;
            }
            SignalStateChanged();
        }

        // issue #25 follow-up (P3): surface Enriching-phase progress. Previously only
        // Reindexing set Progress/EtaMs, so an agent polling during enrichment saw a
        // fixed "Enriching" with no denominator. Now Progress reflects enriched/total
        // and EtaMs is a linear estimate from elapsed time.
        public void MarkEnrichmentProgress(int processed, int total)
        {
            if (total <= 0) return;
            double frac = Math.Min(1.0, (double)processed / total);
            int? eta = null;
            lock (_stateLock)
            {
                if (_state.Status != "Enriching") return; // don't clobber a later state
                _state.Progress = frac;
                if (_state.EnrichmentStartedUtc.HasValue && processed > 0 && frac > 0)
                {
                    double elapsedMs = (DateTime.UtcNow - _state.EnrichmentStartedUtc.Value).TotalMilliseconds;
                    eta = (int)Math.Max(0, (elapsedMs / frac) - elapsedMs);
                    _state.EtaMs = eta;
                }
            }
            SignalStateChanged();
        }

        public IndexCacheService()
        {
            _indexPath = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "cache", "search_index.json");
        }

        // v2.3.8 (Task 1.3): test-only seam. Bypasses disk load so unit tests for
        // graph services (CallerGraphService) can drive a deterministic in-memory
        // index without spinning up a KB. Not intended for production code paths.
        internal void LoadFromEntries(IEnumerable<SearchIndex.IndexEntry> entries)
        {
            LoadFromEntries(entries, markReady: true);
        }

        // markReady=false leaves the state where it was (Cold by default) so tests
        // can drive a partial state (MarkUltraLiteReady/MarkLitePassComplete) after
        // loading a fixture — MarkIndexComplete would otherwise pin it to Ready and
        // the downgrade guard would block the transition.
        internal void LoadFromEntries(IEnumerable<SearchIndex.IndexEntry> entries, bool markReady)
        {
            lock (_lock)
            {
                var idx = new SearchIndex();
                if (entries != null)
                {
                    foreach (var e in entries)
                    {
                        if (e == null || string.IsNullOrEmpty(e.Name)) continue;
                        string type = string.IsNullOrEmpty(e.Type) ? "Object" : e.Type;
                        string key = type + ":" + e.Name;
                        idx.Objects[key] = e;
                    }
                }
                idx.LastUpdated = DateTime.UtcNow;
                idx.GraphRevision = 1;
                _index = idx;
                ReconcileFullSourceChars(idx); // #364
                _initialized = true;
                PrimeHierarchyCacheFromIndex(idx);
            }
            // v2.6.9 perf: flip state to Ready so the gateway-side / list-service
            // fast-fail path doesn't treat fixture-loaded indexes as still-building.
            if (markReady) MarkIndexComplete(_index.Objects.Count);
        }

        public void SetBuildService(BuildService bs) { _buildService = bs; }
        public KbService KbService => _buildService?.KbService;

        // Name-keyed projection of the index, rebuilt lazily when the underlying
        // _index reference changes. Lookups are O(1); previously each call
        // iterated up to 38k entries (review-finding: build with 100 error lines
        // hammered the index ~3.8M times). _byNameIndex is invalidated by
        // setting _byNameIndexFor = null whenever _index is replaced.
        private Dictionary<string, SearchIndex.IndexEntry> _byNameIndex;
        private SearchIndex _byNameIndexFor;
        private readonly object _byNameLock = new object();

        private Dictionary<string, SearchIndex.IndexEntry> GetByNameIndex()
        {
            var idx = GetIndex();
            if (idx?.Objects == null) return null;
            lock (_byNameLock)
            {
                if (!ReferenceEquals(idx, _byNameIndexFor) || _byNameIndex == null)
                {
                    var built = new Dictionary<string, SearchIndex.IndexEntry>(StringComparer.OrdinalIgnoreCase);
                    foreach (var v in idx.Objects.Values)
                    {
                        if (v == null || string.IsNullOrEmpty(v.Name)) continue;
                        // Last-write-wins on name collision (rare; storage key
                        // is Type:Name so two objects can share a bare Name).
                        built[v.Name] = v;
                    }
                    _byNameIndex = built;
                    _byNameIndexFor = idx;
                }
                return _byNameIndex;
            }
        }

        // v2.6.6 Stream E (FR#7): index-aware verification used by the normalizer
        // (BuildService.NormalizeMissingObjectName) and by the orphan-sweep /
        // CS2001-demotion paths.
        public bool IsObjectKnown(string name)
        {
            if (string.IsNullOrWhiteSpace(name)) return false;
            try
            {
                var byName = GetByNameIndex();
                return byName != null && byName.ContainsKey(name);
            }
            catch (Exception ex)
            {
                Logger.Warn("[IsObjectKnown] lookup failed for '" + name + "': " + ex.Message);
                return false;
            }
        }

        // v2.6.6 Stream E (FR#3/#9): companion to IsObjectKnown — returns the
        // first index entry matching the case-insensitive Name, or null.
        public SearchIndex.IndexEntry TryGetEntryByName(string name)
        {
            if (string.IsNullOrWhiteSpace(name)) return null;
            try
            {
                var byName = GetByNameIndex();
                if (byName == null) return null;
                byName.TryGetValue(name, out var entry);
                return entry;
            }
            catch (Exception ex)
            {
                Logger.Warn("[TryGetEntryByName] lookup failed for '" + name + "': " + ex.Message);
                return null;
            }
        }

        /// <summary>Returns every typed entry sharing a bare name.</summary>
        public IReadOnlyList<SearchIndex.IndexEntry> FindEntriesByName(string name)
        {
            if (string.IsNullOrWhiteSpace(name)) return Array.Empty<SearchIndex.IndexEntry>();
            try
            {
                var idx = GetIndex();
                return idx?.FindByName(name) ?? (IReadOnlyList<SearchIndex.IndexEntry>)Array.Empty<SearchIndex.IndexEntry>();
            }
            catch (Exception ex)
            {
                Logger.Warn("[FindEntriesByName] lookup failed for '" + name + "': " + ex.Message);
                return Array.Empty<SearchIndex.IndexEntry>();
            }
        }

         public bool IsIndexMissing
         {
             get
             {
                 try
                 {
                     if (string.IsNullOrEmpty(_indexPath)) return true;
                     // PERFORMANCE (W-A3): accept the gzipped (legacy) snapshot, the plain
                     // (older legacy) snapshot, a (plan 003) sharded snapshot's manifest,
                     // or the certified-slot pointer published by the atomic snapshot path.
                     // The latter is the normal post-sharding path; ignoring it forces a
                     // full lite walk on every worker boot even though GetIndex() can load it.
                     bool certifiedSlotPresent = TrySelectCertifiedSlot();
                     bool shardManifestPresent = !string.IsNullOrEmpty(_shardManifestPath) && File.Exists(_shardManifestPath);
                     if (!File.Exists(_indexPathGz) && !File.Exists(_indexPath) && !shardManifestPresent && !certifiedSlotPresent) return true;

                     var index = GetIndex();
                     return index == null || index.Objects.Count == 0;
                 }
                 catch { return true; }
             }
         }
 
         public bool IsScanning => KbService?.IsIndexing ?? false;

         public bool IsInitialized => _initialized;

        // Public so the index build (KbService.BulkIndex) can force the on-disk cache path
        // to be resolved BEFORE any read/write. Otherwise force=true (which never touches
        // GetIndex/IsIndexMissing) writes to the constructor's <BaseDir>\cache\search_index.*
        // fallback while the warm-start read path resolves the %LOCALAPPDATA%\…\index_{hash}.*
        // path — so the sidecar written by one is never found by the other (metaPresent=False,
        // delta never engages).
        // proactiveLoad=false resolves the on-disk cache path WITHOUT kicking the background
        // GetIndex() warm load. BulkIndex(force=true) needs the path resolved (so the right
        // %LOCALAPPDATA%\…\index_{hash}.* files get deleted) but must NOT start a background
        // load that would race Clear()/DeleteOnDiskSnapshot() and briefly republish the stale
        // snapshot as Ready.
        public void EnsureInitialized(bool proactiveLoad = true)
        {
            if (_initialized) return;
            try
            {
                string kbPath = _buildService.GetKBPath();
                if (!string.IsNullOrEmpty(kbPath)) Initialize(kbPath, proactiveLoad);
            }
            catch { }
        }

        public void Initialize(string kbPath, bool proactiveLoad = true)
        {
            if (string.IsNullOrEmpty(kbPath)) return;
            if (kbPath.EndsWith(".gxw", StringComparison.OrdinalIgnoreCase)) kbPath = Path.GetDirectoryName(kbPath);

            try
            {
                string localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
                string cacheDir = Path.Combine(localAppData, "GxMcp", "Cache");
                if (!Directory.Exists(cacheDir)) Directory.CreateDirectory(cacheDir);

                string hash = GetHash(kbPath);
                _indexPath = Path.Combine(cacheDir, string.Format("index_{0}.json", hash));
                _initialized = true;
                // Orphan sweep: historical KB paths leave dead index_<hash> families
                // behind. Once per boot, best-effort, never breaks initialization.
                try
                {
                    int swept = SweepOrphanSnapshots(cacheDir, hash);
                    if (swept > 0) Logger.Info(string.Format("[INDEX-CACHE-SWEEP] removed {0} orphan snapshot families", swept));
                }
                catch { }
                // Fase 1 diagnostic: log the resolved cache paths so a sidecar-not-found on warm
                // start (metaPresent=False) can be traced to a hash/path mismatch between runs.
                Logger.Info(string.Format("[INDEX-CACHE-PATHS] kbPathIn={0} hash={1} gz={2} meta={3}", kbPath, hash, _indexPathGz, _metaPath));

                // PERFORMANCE: Pro-active loading in background. Skipped when proactiveLoad=false
                // (force reindex) so it doesn't race the imminent Clear()/DeleteOnDiskSnapshot().
                if (proactiveLoad) StartLoadTask();
            }
            catch (Exception ex) { Logger.Error("IndexCache Init Error: " + ex.Message); }
        }

        private string GetHash(string input)
        {
            return ComputeKbHash(input);
        }

        // Static twin of GetHash for the orphan sweep (no instance needed).
        internal static string ComputeKbHash(string input)
        {
            // Fase 1: canonicalize the KB path so the same KB always maps to the same cache
            // hash across worker runs — otherwise a sidecar written under one path-spelling
            // (trailing slash, casing, forward vs back slashes) isn't found under another and
            // the warm-start delta never engages (metaPresent=False).
            // NOTE (path-safety consolidation): no PathSafety.TryResolveWithinRoot/MakeRelative call
            // here — `input` (the KB path itself, from BuildService.GetKBPath()) is being
            // canonicalized to build a cache-key hash, not resolved against a root or turned into a
            // relative path. There's no "root" in this operation, so the shared helper doesn't apply.
            string canonical = input ?? string.Empty;
            try { canonical = Path.GetFullPath(canonical); } catch { /* keep raw on malformed paths */ }
            canonical = canonical.TrimEnd('\\', '/').ToLowerInvariant();
            using (var sha = System.Security.Cryptography.SHA256.Create())
            {
                var bytes = sha.ComputeHash(System.Text.Encoding.UTF8.GetBytes(canonical));
                return BitConverter.ToString(bytes).Replace("-", "").Substring(0, 16);
            }
        }

        // Orphan snapshot sweep (cache disk weight). Every historical KB path leaves
        // an index_<hash> family (meta/json/gz/shards/slots) under %LOCALAPPDATA%\GxMcp\Cache
        // that nothing ever deletes. Runs once per worker boot from Initialize: for each
        // meta file, delete the whole family ONLY when the meta names a KB path AND that
        // path no longer exists (dir or file). Anything else — unreadable/corrupt meta,
        // missing KbPath, live path, current KB hash — is left alone. Returns families
        // removed. Total (never throws); disable with GXMCP_SNAPSHOT_SWEEP=0.
        internal static int SweepOrphanSnapshots(string cacheDir, string keepHash)
        {
            int removed = 0;
            try
            {
                if (string.IsNullOrEmpty(cacheDir) || !Directory.Exists(cacheDir)) return 0;
                var raw = Environment.GetEnvironmentVariable("GXMCP_SNAPSHOT_SWEEP");
                if (!string.IsNullOrWhiteSpace(raw) && raw.Trim() == "0") return 0;
                foreach (var metaPath in Directory.GetFiles(cacheDir, "index_*.meta.json"))
                {
                    try
                    {
                        string file = Path.GetFileName(metaPath);
                        if (!file.EndsWith(".meta.json", StringComparison.OrdinalIgnoreCase)) continue;
                        string hash = file.Substring("index_".Length, file.Length - "index_".Length - ".meta.json".Length);
                        if (hash.Length != 16) continue;
                        if (!string.IsNullOrEmpty(keepHash) && string.Equals(hash, keepHash, StringComparison.OrdinalIgnoreCase)) continue;
                        string kbPath = ReadSnapshotKbPath(metaPath);
                        if (string.IsNullOrWhiteSpace(kbPath)) continue; // can't prove orphan — leave
                        if (Directory.Exists(kbPath) || File.Exists(kbPath)) continue; // KB alive — leave
                        DeleteSnapshotFamily(cacheDir, hash);
                        removed++;
                    }
                    catch { /* per-family best-effort */ }
                }
            }
            catch { }
            return removed;
        }

        private static string ReadSnapshotKbPath(string metaPath)
        {
            try
            {
                var meta = Newtonsoft.Json.Linq.JObject.Parse(File.ReadAllText(metaPath));
                return meta["KbPath"]?.ToString();
            }
            catch { return null; }
        }

        private static void DeleteSnapshotFamily(string cacheDir, string hash)
        {
            try { File.Delete(Path.Combine(cacheDir, "index_" + hash + ".meta.json")); } catch { }
            try { File.Delete(Path.Combine(cacheDir, "index_" + hash + ".json")); } catch { }
            try { File.Delete(Path.Combine(cacheDir, "index_" + hash + ".json.gz")); } catch { }
            try { if (Directory.Exists(Path.Combine(cacheDir, "index_" + hash + ".json_shards"))) Directory.Delete(Path.Combine(cacheDir, "index_" + hash + ".json_shards"), true); } catch { }
            try { if (Directory.Exists(Path.Combine(cacheDir, "index_" + hash + ".json_slots"))) Directory.Delete(Path.Combine(cacheDir, "index_" + hash + ".json_slots"), true); } catch { }
        }

        private void BuildParentIndex(SearchIndex index)
        {
            var byParent = new System.Collections.Concurrent.ConcurrentDictionary<string, System.Collections.Generic.List<SearchIndex.IndexEntry>>(StringComparer.OrdinalIgnoreCase);
            // O(1) dedup companion, built in lockstep with byParent (see AddOrUpdateEntryInParentIndex).
            var keysByParent = new System.Collections.Concurrent.ConcurrentDictionary<string, System.Collections.Generic.HashSet<string>>(StringComparer.OrdinalIgnoreCase);
            // Fase 2: (re)build the Guid → storage-key map alongside the parent index — both
            // derive from a single full pass over Objects, so do them together.
            var guidToKey = new System.Collections.Concurrent.ConcurrentDictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            var entityKeyToKey = new System.Collections.Concurrent.ConcurrentDictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            // Plan 002: Type/BusinessDomain derived indexes, built in the same pass.
            var typeIndex = new System.Collections.Concurrent.ConcurrentDictionary<string, System.Collections.Generic.HashSet<string>>(StringComparer.OrdinalIgnoreCase);
            var domainIndex = new System.Collections.Concurrent.ConcurrentDictionary<string, System.Collections.Generic.HashSet<string>>(StringComparer.OrdinalIgnoreCase);
            // PERF (perf-review): Name → storage keys multimap (all entries sharing a
            // bare Name across types), so usedby:/name lookups skip the O(n) scan.
            var nameIndex = new System.Collections.Concurrent.ConcurrentDictionary<string, System.Collections.Generic.HashSet<string>>(StringComparer.OrdinalIgnoreCase);
            var sourceTokenIndex = new System.Collections.Concurrent.ConcurrentDictionary<string, System.Collections.Generic.HashSet<string>>(StringComparer.OrdinalIgnoreCase);
            var referencedByIndex = new System.Collections.Concurrent.ConcurrentDictionary<string, System.Collections.Generic.HashSet<string>>(StringComparer.OrdinalIgnoreCase);

            foreach (var kv in index.Objects)
            {
                var entry = kv.Value;
                if (!string.Equals(entry.FullSourcePart, ObjectService.ResolveSearchPartName(entry.Type), StringComparison.OrdinalIgnoreCase))
                {
                    // Both warm sidecars and legacy/sharded loads pass here before
                    // token postings are rebuilt. An old body cannot prove absence.
                    // Issue #364: the cleared characters leave the running total.
                    if (entry.FullSource != null) AddFullSourceChars(-entry.FullSource.Length);
                    entry.FullSource = null;
                    entry.FullSourcePart = null;
                }
                string parent = entry.ParentPath ?? entry.Parent ?? "";
                if (!byParent.TryGetValue(parent, out var list))
                {
                    list = new System.Collections.Generic.List<SearchIndex.IndexEntry>();
                    byParent[parent] = list;
                    keysByParent[parent] = new System.Collections.Generic.HashSet<string>(StringComparer.OrdinalIgnoreCase);
                }

                // PERFORMANCE: Since we are iterating dictionary values, there are NO duplicates.
                // Using .Add() directly changes this from an O(N^2) operation to O(N).
                list.Add(entry);
                if (string.IsNullOrEmpty(entry.StorageKey) && !string.IsNullOrEmpty(kv.Key))
                    entry.StorageKey = kv.Key;
                string storageKey = GetEntryStorageKey(entry);
                keysByParent[parent].Add(storageKey);

                if (!string.IsNullOrEmpty(entry.Guid)) guidToKey[entry.Guid] = kv.Key;
                if (!string.IsNullOrWhiteSpace(entry.EntityKey)) entityKeyToKey[entry.EntityKey.Trim()] = kv.Key;

                if (!string.IsNullOrWhiteSpace(entry.Type))
                {
                    typeIndex.GetOrAdd(entry.Type, _ => new System.Collections.Generic.HashSet<string>(StringComparer.OrdinalIgnoreCase)).Add(storageKey);
                }
                if (!string.IsNullOrWhiteSpace(entry.BusinessDomain))
                {
                    domainIndex.GetOrAdd(entry.BusinessDomain, _ => new System.Collections.Generic.HashSet<string>(StringComparer.OrdinalIgnoreCase)).Add(storageKey);
                }
                if (!string.IsNullOrWhiteSpace(entry.Name))
                {
                    nameIndex.GetOrAdd(entry.Name, _ => new System.Collections.Generic.HashSet<string>(StringComparer.OrdinalIgnoreCase)).Add(storageKey);
                }
                AddEntryToReferencedByIndexUnlocked(referencedByIndex, entry, storageKey);
                AddSourceTokens(sourceTokenIndex, entry);
            }
            index.ChildrenByParent = byParent;
            index.ChildKeysByParent = keysByParent;
            index.GuidToKey = guidToKey;
            index.EntityKeyToKey = entityKeyToKey;
            index.TypeIndex = typeIndex;
            index.DomainIndex = domainIndex;
            index.ByNameIndex = nameIndex;
            index.SourceTokenIndex = sourceTokenIndex;
            index.ReferencedByIndex = referencedByIndex;
            if (index.GraphRevision <= 0)
            {
                index.GraphRevision = 1;
            }
        }

        private static void TouchGraph(SearchIndex index)
        {
            if (index != null)
            {
                System.Threading.Interlocked.Increment(ref index.GraphRevision);
            }
        }

        private static void SetEntityKeyMapping(SearchIndex index, string entityKey, string storageKey)
        {
            if (index?.EntityKeyToKey == null || string.IsNullOrWhiteSpace(entityKey) || string.IsNullOrEmpty(storageKey))
                return;
            index.EntityKeyToKey[entityKey.Trim()] = storageKey;
        }

        private static void RemoveEntityKeyMapping(SearchIndex index, string entityKey, string expectedStorageKey = null)
        {
            if (index?.EntityKeyToKey == null || string.IsNullOrWhiteSpace(entityKey))
                return;
            string trimmed = entityKey.Trim();
            if (expectedStorageKey == null
                || (index.EntityKeyToKey.TryGetValue(trimmed, out var mappedKey)
                    && string.Equals(mappedKey, expectedStorageKey, StringComparison.OrdinalIgnoreCase)))
            {
                index.EntityKeyToKey.TryRemove(trimmed, out _);
            }
        }

        private static IEnumerable<string> ExtractUniqueSourceTokens(string source)
        {
            if (string.IsNullOrEmpty(source) || source.Length < 3) return Array.Empty<string>();
            var tokens = new HashSet<string>(StringComparer.Ordinal);
            int i = 0;
            int len = source.Length;
            char[] buf = null;
            while (i < len)
            {
                while (i < len && !IsSourceTokenChar(source[i])) i++;
                int start = i;
                while (i < len && IsSourceTokenChar(source[i])) i++;
                int tokLen = i - start;
                if (tokLen >= 3)
                {
                    if (buf == null || buf.Length < tokLen) buf = new char[Math.Max(64, tokLen)];
                    for (int k = 0; k < tokLen; k++)
                    {
                        char c = source[start + k];
                        buf[k] = (c >= 'A' && c <= 'Z') ? (char)(c + 32) : c;
                    }
                    tokens.Add(new string(buf, 0, tokLen));
                }
            }
            return tokens;
        }

        private static bool IsSourceTokenChar(char c)
            => (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_';

        private static void AddSourceTokens(
            System.Collections.Concurrent.ConcurrentDictionary<string, System.Collections.Generic.HashSet<string>> tokenIndex,
            SearchIndex.IndexEntry entry)
        {
            if (tokenIndex == null || entry == null || entry.FullSource == null) return;
            string storageKey = GetEntryStorageKeyStatic(entry);
            foreach (string token in ExtractUniqueSourceTokens(entry.FullSource))
            {
                var set = tokenIndex.GetOrAdd(token, _ => new System.Collections.Generic.HashSet<string>(StringComparer.OrdinalIgnoreCase));
                lock (set) { set.Add(storageKey); }
            }
        }

        private static void RemoveSourceTokens(
            System.Collections.Concurrent.ConcurrentDictionary<string, System.Collections.Generic.HashSet<string>> tokenIndex,
            SearchIndex.IndexEntry entry)
        {
            if (tokenIndex == null || entry == null || entry.FullSource == null) return;
            string storageKey = GetEntryStorageKeyStatic(entry);
            foreach (string token in ExtractUniqueSourceTokens(entry.FullSource))
            {
                if (!tokenIndex.TryGetValue(token, out var set)) continue;
                lock (set)
                {
                    set.Remove(storageKey);
                    if (set.Count == 0) tokenIndex.TryRemove(token, out _);
                }
            }
        }

        private static string GetEntryStorageKeyStatic(SearchIndex.IndexEntry entry)
        {
            if (entry == null) return string.Empty;
            if (!string.IsNullOrEmpty(entry.StorageKey)) return entry.StorageKey;
            string key = string.Equals(entry.Type, "Folder", StringComparison.OrdinalIgnoreCase)
                || string.Equals(entry.Type, "Module", StringComparison.OrdinalIgnoreCase)
                ? (entry.Type ?? string.Empty) + ":" + (entry.Path ?? entry.Name ?? string.Empty)
                : (entry.Type ?? string.Empty) + ":" + (entry.Name ?? string.Empty);
            entry.StorageKey = key;
            return key;
        }

        // LoadFromEntries is intentionally a small test seam and does not build all
        // secondary indexes. Source search can request only this derived map without
        // changing the existing fixture semantics for TypeIndex/ByNameIndex.
        public void EnsureSourceTokenIndex()
        {
            var index = GetIndex();
            if (index == null || index.SourceTokenIndex != null) return;
            lock (_lock)
            {
                if (index.SourceTokenIndex != null) return;
                var rebuilt = new System.Collections.Concurrent.ConcurrentDictionary<string, System.Collections.Generic.HashSet<string>>(StringComparer.OrdinalIgnoreCase);
                if (index.Objects != null)
                    foreach (var entry in index.Objects.Values) AddSourceTokens(rebuilt, entry);
                index.SourceTokenIndex = rebuilt;
            }
        }

        /// <summary>
        /// Restores the explicit warm-reload snapshot captured by
        /// <c>genexus_worker_reload mode=warm</c>. The normal cache loader remains
        /// independent: this path is deliberately gated by the snapshot container,
        /// worker DLL hash, index schema, KB identity and object count before anything
        /// is published to readers. A failed validation returns a diagnostic envelope
        /// and leaves the regular cold/warm cache path untouched.
        /// </summary>
        public Newtonsoft.Json.Linq.JObject TryRestoreWarmSnapshot(string kbPath)
        {
            string snapshotPath = WarmIndexSnapshot.DefaultPath(kbPath);
            var response = new Newtonsoft.Json.Linq.JObject
            {
                ["attempted"] = !string.IsNullOrWhiteSpace(snapshotPath),
                ["path"] = snapshotPath
            };
            if (string.IsNullOrWhiteSpace(snapshotPath))
            {
                response["fallback"] = true;
                response["fallbackReason"] = "no-kb-path";
                return response;
            }

            try
            {
                var loaded = WarmIndexSnapshot.TryLoad(snapshotPath);
                if (!loaded.Loaded)
                {
                    response["fallback"] = true;
                    response["fallbackReason"] = loaded.FallbackReason ?? "snapshot-rejected";
                    if (loaded.Metadata != null)
                    {
                        response["snapshotObjectCount"] = loaded.Metadata.ObjectCount;
                        response["snapshotSchemaVersion"] = loaded.Metadata.SchemaVersion;
                    }
                    return response;
                }

                var metadata = loaded.Metadata;
                if (metadata == null)
                    return WarmRestoreFallback(response, "metadata-missing");
                if (metadata.SchemaVersion != CurrentSchemaVersion)
                    return WarmRestoreFallback(response, "schema-mismatch");

                string expectedKb = WarmIndexSnapshot.NormalizeKbPath(kbPath);
                string snapshotKb = WarmIndexSnapshot.NormalizeKbPath(metadata.KbPath);
                if (string.IsNullOrWhiteSpace(expectedKb)
                    || !string.Equals(expectedKb, snapshotKb, StringComparison.OrdinalIgnoreCase))
                    return WarmRestoreFallback(response, "kb-path-mismatch");

                if (loaded.Payload == null || loaded.Payload.Length == 0)
                    return WarmRestoreFallback(response, "payload-empty");

                SearchIndex restored;
                using (var ms = new MemoryStream(loaded.Payload, writable: false))
                {
                    restored = SearchIndex.FromJsonStream(ms);
                }
                if (restored?.Objects == null)
                    return WarmRestoreFallback(response, "payload-invalid");
                if (metadata.ObjectCount != restored.Objects.Count)
                    return WarmRestoreFallback(response, "object-count-mismatch");
                if (restored.Objects.Count == 0)
                    return WarmRestoreFallback(response, "snapshot-empty");

                // Deserialization minted one string instance per occurrence — collapse
                // shared vocabulary before publishing (still thread-local here).
                SearchIndex.InternSharedStrings(restored);

                lock (_lock)
                {
                    // A proactive regular-cache load may win the race between KB open
                    // and this hook. Never replace a populated live index with an
                    // equally-valid but older warm snapshot.
                    if (_index != null && _index.Objects != null && _index.Objects.Count > 0)
                    {
                        response["loaded"] = false;
                        response["alreadyLoaded"] = true;
                        response["objectCount"] = _index.Objects.Count;
                        return response;
                    }

                    NormalizeLegacyHierarchy(restored);
                    NormalizeLifecycleTimestamps(restored);
                    BuildParentIndex(restored);
                    _index = restored;
                    ReconcileFullSourceChars(restored); // #364
                    _initialized = true;
                    PrimeHierarchyCacheFromIndex(restored);
                    ResetHighWaterMark();
                    if (SdkTimestampNormalizer.TryParseUtc(metadata.HighWaterMarkUtc, out var hwm)
                        )
                    {
                        ObserveLastUpdate(hwm);
                    }
                }

                DateTime? capturedAt = SdkTimestampNormalizer.TryParseUtc(metadata.CapturedAtUtc, out var captured)
                    ? captured
                    : (DateTime?)null;
                MarkIndexRestored(restored.Objects.Count, capturedAt);
                response["loaded"] = true;
                response["fallback"] = false;
                response["objectCount"] = restored.Objects.Count;
                response["schemaVersion"] = metadata.SchemaVersion;
                response["capturedAtUtc"] = metadata.CapturedAtUtc;
                response["highWaterMarkUtc"] = metadata.HighWaterMarkUtc;
                Logger.Info(string.Format("[WARM-RESTORE] restored {0} objects from {1}", restored.Objects.Count, snapshotPath));
                return response;
            }
            catch (Exception ex)
            {
                Logger.Warn("[WARM-RESTORE] rejected snapshot: " + ex.Message);
                response["fallback"] = true;
                response["fallbackReason"] = "restore-failed";
                response["error"] = ex.Message;
                return response;
            }
        }

        private static Newtonsoft.Json.Linq.JObject WarmRestoreFallback(
            Newtonsoft.Json.Linq.JObject response, string reason)
        {
            response["loaded"] = false;
            response["fallback"] = true;
            response["fallbackReason"] = reason;
            return response;
        }

        // Plan 002: maintain TypeIndex/DomainIndex in the same incremental hooks that
        // maintain ChildrenByParent (AddOrUpdateEntryInParentIndex / RemoveEntryFromParentIndex),
        // so every mutation path that already keeps the parent index current (UpdateEntry,
        // AddOrUpdateBatch, RemoveEntry/RemoveEntryByGuid, the rename-collapse branch) picks
        // this up for free without touching each call site individually.
        private void AddOrUpdateEntryInSecondaryIndexes(SearchIndex index, SearchIndex.IndexEntry entry)
        {
            if (entry == null) return;
            string entryKey = GetEntryStorageKey(entry);

            if (index?.TypeIndex != null && !string.IsNullOrWhiteSpace(entry.Type))
            {
                var set = index.TypeIndex.GetOrAdd(entry.Type, _ => new System.Collections.Generic.HashSet<string>(StringComparer.OrdinalIgnoreCase));
                lock (set) { set.Add(entryKey); }
            }
            if (index?.DomainIndex != null && !string.IsNullOrWhiteSpace(entry.BusinessDomain))
            {
                var set = index.DomainIndex.GetOrAdd(entry.BusinessDomain, _ => new System.Collections.Generic.HashSet<string>(StringComparer.OrdinalIgnoreCase));
                lock (set) { set.Add(entryKey); }
            }
            if (index?.ByNameIndex != null && !string.IsNullOrWhiteSpace(entry.Name))
            {
                var set = index.ByNameIndex.GetOrAdd(entry.Name, _ => new System.Collections.Generic.HashSet<string>(StringComparer.OrdinalIgnoreCase));
                lock (set) { set.Add(entryKey); }
            }
            AddEntryToReferencedByIndex(index, entry, entryKey);
        }

        private void RemoveEntryFromSecondaryIndexes(SearchIndex index, SearchIndex.IndexEntry entry)
        {
            if (entry == null) return;
            string entryKey = GetEntryStorageKey(entry);

            if (index?.TypeIndex != null && !string.IsNullOrWhiteSpace(entry.Type)
                && index.TypeIndex.TryGetValue(entry.Type, out var typeSet))
            {
                lock (typeSet) { typeSet.Remove(entryKey); }
            }
            if (index?.DomainIndex != null && !string.IsNullOrWhiteSpace(entry.BusinessDomain)
                && index.DomainIndex.TryGetValue(entry.BusinessDomain, out var domainSet))
            {
                lock (domainSet) { domainSet.Remove(entryKey); }
            }
            if (index?.ByNameIndex != null && !string.IsNullOrWhiteSpace(entry.Name)
                && index.ByNameIndex.TryGetValue(entry.Name, out var nameSet))
            {
                lock (nameSet) { nameSet.Remove(entryKey); }
            }
            RemoveEntryFromReferencedByIndex(index, entry, entryKey);
        }

        private static void AddReferencedByTargetUnlocked(
            System.Collections.Concurrent.ConcurrentDictionary<string, System.Collections.Generic.HashSet<string>> referencedByIndex,
            string targetName,
            string entryKey)
        {
            if (referencedByIndex == null || string.IsNullOrWhiteSpace(targetName) || string.IsNullOrEmpty(entryKey))
                return;
            referencedByIndex.GetOrAdd(targetName, _ => new System.Collections.Generic.HashSet<string>(StringComparer.OrdinalIgnoreCase))
                .Add(entryKey);
        }

        private static void AddEntryToReferencedByIndexUnlocked(
            System.Collections.Concurrent.ConcurrentDictionary<string, System.Collections.Generic.HashSet<string>> referencedByIndex,
            SearchIndex.IndexEntry entry,
            string entryKey)
        {
            if (referencedByIndex == null || entry == null || string.IsNullOrEmpty(entryKey))
                return;
            AddReferencedByTargetUnlocked(referencedByIndex, entry.RootTable, entryKey);
            var calls = entry.CallsOrNull;
            if (calls != null)
            {
                for (int i = 0; i < calls.Count; i++)
                    AddReferencedByTargetUnlocked(referencedByIndex, calls[i], entryKey);
            }
            var tables = entry.TablesOrNull;
            if (tables != null)
            {
                for (int i = 0; i < tables.Count; i++)
                    AddReferencedByTargetUnlocked(referencedByIndex, tables[i], entryKey);
            }
        }

        private static void AddReferencedByTarget(SearchIndex index, string targetName, string entryKey)
        {
            var referencedByIndex = index?.ReferencedByIndex;
            if (referencedByIndex == null || string.IsNullOrWhiteSpace(targetName) || string.IsNullOrEmpty(entryKey))
                return;
            var set = referencedByIndex.GetOrAdd(targetName, _ => new System.Collections.Generic.HashSet<string>(StringComparer.OrdinalIgnoreCase));
            lock (set) { set.Add(entryKey); }
        }

        private static void RemoveReferencedByTarget(SearchIndex index, string targetName, string entryKey)
        {
            var referencedByIndex = index?.ReferencedByIndex;
            if (referencedByIndex == null || string.IsNullOrWhiteSpace(targetName) || string.IsNullOrEmpty(entryKey))
                return;
            if (referencedByIndex.TryGetValue(targetName, out var set) && set != null)
            {
                lock (set) { set.Remove(entryKey); }
            }
        }

        private static void AddEntryToReferencedByIndex(SearchIndex index, SearchIndex.IndexEntry entry, string entryKey)
        {
            if (index?.ReferencedByIndex == null || entry == null || string.IsNullOrEmpty(entryKey))
                return;
            AddReferencedByTarget(index, entry.RootTable, entryKey);
            var calls = entry.CallsOrNull;
            if (calls != null)
            {
                for (int i = 0; i < calls.Count; i++)
                    AddReferencedByTarget(index, calls[i], entryKey);
            }
            var tables = entry.TablesOrNull;
            if (tables != null)
            {
                for (int i = 0; i < tables.Count; i++)
                    AddReferencedByTarget(index, tables[i], entryKey);
            }
        }

        private static void RemoveEntryFromReferencedByIndex(SearchIndex index, SearchIndex.IndexEntry entry, string entryKey)
        {
            if (index?.ReferencedByIndex == null || entry == null || string.IsNullOrEmpty(entryKey))
                return;
            RemoveReferencedByTarget(index, entry.RootTable, entryKey);
            var calls = entry.CallsOrNull;
            if (calls != null)
            {
                for (int i = 0; i < calls.Count; i++)
                    RemoveReferencedByTarget(index, calls[i], entryKey);
            }
            var tables = entry.TablesOrNull;
            if (tables != null)
            {
                for (int i = 0; i < tables.Count; i++)
                    RemoveReferencedByTarget(index, tables[i], entryKey);
            }
        }

        private string GetEntryStorageKey(SearchIndex.IndexEntry entry)
        {
            if (entry == null) return string.Empty;
            // PERFORMANCE (W-B1): cache the computed key on the entry to avoid repeated
            // string.Format in AddOrUpdateEntryInParentIndex's List.Any lookup.
            if (!string.IsNullOrEmpty(entry.StorageKey)) return entry.StorageKey;

            string key;
            if (string.Equals(entry.Type, "Folder", StringComparison.OrdinalIgnoreCase) ||
                string.Equals(entry.Type, "Module", StringComparison.OrdinalIgnoreCase))
            {
                string scopedPath = entry.Path ?? entry.Name ?? string.Empty;
                key = string.Format("{0}:{1}", entry.Type ?? string.Empty, scopedPath);
            }
            else
            {
                key = string.Format("{0}:{1}", entry.Type ?? string.Empty, entry.Name ?? string.Empty);
            }
            entry.StorageKey = key;
            return key;
        }

        private void NormalizeLegacyHierarchy(SearchIndex index)
        {
            if (index?.Objects == null) return;

            foreach (var entry in index.Objects.Values)
            {
                if (string.IsNullOrWhiteSpace(entry.ParentPath))
                {
                    entry.ParentPath = InferLegacyParentPath(entry);
                }

                if (string.IsNullOrWhiteSpace(entry.Path))
                {
                    entry.Path = InferLegacyPath(entry);
                }
            }

            NormalizeParentFolderPaths(index);
        }

        /// <summary>
        /// Rewrites every entry's <c>ParentFolderPath</c> to its canonical value. A snapshot or
        /// lite-walk checkpoint written before #650 carries the doubled "Root Module/Root Module/..."
        /// prefix; reading it back unrepaired would keep <c>pathPrefix</c> blind to those objects
        /// until a full re-index.
        /// </summary>
        internal static void NormalizeParentFolderPaths(SearchIndex index)
        {
            if (index?.Objects == null) return;
            foreach (var entry in index.Objects.Values)
            {
                if (entry == null) continue;
                entry.ParentFolderPath = SearchIndex.InternShared(CanonicalParentFolderPath(entry));
            }
        }

        private static void NormalizeLifecycleTimestamps(SearchIndex index)
        {
            if (index == null) return;
            index.LastUpdated = SdkTimestampNormalizer.NormalizeUtc(index.LastUpdated);
            if (index.Objects == null) return;
            foreach (var entry in index.Objects.Values)
            {
                if (entry == null) continue;
                entry.LastUpdate = SdkTimestampNormalizer.NormalizeUtc(entry.LastUpdate);
                entry.CreatedAt = SdkTimestampNormalizer.NormalizeUtc(entry.CreatedAt);
            }
        }

        private string InferLegacyParentPath(SearchIndex.IndexEntry entry)
        {
            if (entry == null) return string.Empty;

            if (string.IsNullOrWhiteSpace(entry.Parent) ||
                string.Equals(entry.Parent, "Root Module", StringComparison.OrdinalIgnoreCase))
            {
                return string.Empty;
            }

            if (!string.IsNullOrWhiteSpace(entry.Module) &&
                string.Equals(entry.Parent, entry.Module, StringComparison.OrdinalIgnoreCase))
            {
                return entry.Module;
            }

            // When an entry lives inside a Folder under a Module, qualify the
            // folder name with its parent module to preserve hierarchy. Without
            // this, folders sharing names across modules (e.g. "Procs") collapse
            // into a single bucket in the parent index.
            if (!string.IsNullOrWhiteSpace(entry.Module))
            {
                return string.Format("{0}/{1}", entry.Module, entry.Parent);
            }

            return entry.Parent;
        }

        // v2.3.8 (Task 2.2): full folder path always prefixed with the synthetic
        // "Root Module" so callers can pathPrefix-filter by the same string they
        // see in the GeneXus IDE. Empty hierarchy.ParentPath means object lives
        // directly under DesignModel -> we surface "Root Module" as the folder.
        internal static string ComposeParentFolderPath(string hierarchyParentPath)
        {
            if (string.IsNullOrWhiteSpace(hierarchyParentPath))
                return "Root Module";
            // Already prefixed? Be tolerant — never double-prefix.
            if (hierarchyParentPath.Equals("Root Module", StringComparison.OrdinalIgnoreCase) ||
                hierarchyParentPath.StartsWith("Root Module/", StringComparison.OrdinalIgnoreCase))
                return hierarchyParentPath;
            return "Root Module/" + hierarchyParentPath;
        }

        /// <summary>
        /// The folder path an entry is listed and filtered under. The stored
        /// <c>ParentFolderPath</c> wins unless it is blank or has the signature of the #650 defect
        /// ("Root Module/" + a <c>ParentPath</c> that already starts at the Root Module); a
        /// genuinely nested module that is itself called "Root Module" does not have that
        /// signature and is left alone.
        /// </summary>
        internal static string CanonicalParentFolderPath(SearchIndex.IndexEntry entry)
        {
            if (entry == null) return string.Empty;
            string stored = entry.ParentFolderPath;
            if (string.IsNullOrWhiteSpace(stored))
            {
                return entry.ParentPath == null ? string.Empty : ComposeParentFolderPath(entry.ParentPath);
            }

            string parentPath = entry.ParentPath;
            if (!string.IsNullOrWhiteSpace(parentPath)
                && (parentPath.Equals("Root Module", StringComparison.OrdinalIgnoreCase)
                    || parentPath.StartsWith("Root Module/", StringComparison.OrdinalIgnoreCase))
                && stored.Equals("Root Module/" + parentPath, StringComparison.OrdinalIgnoreCase))
            {
                return parentPath;
            }

            return stored;
        }

        private string InferLegacyPath(SearchIndex.IndexEntry entry)
        {
            if (entry == null) return string.Empty;

            var parentPath = entry.ParentPath ?? InferLegacyParentPath(entry);
            if (string.IsNullOrWhiteSpace(parentPath))
            {
                return entry.Name ?? string.Empty;
            }

            return string.Format("{0}/{1}", parentPath, entry.Name ?? string.Empty);
        }

        private void AddOrUpdateEntryInParentIndex(SearchIndex index, SearchIndex.IndexEntry entry)
        {
            if (index?.ChildrenByParent == null || entry == null) return;
            string parent = entry.ParentPath ?? entry.Parent ?? "";
            var list = index.ChildrenByParent.GetOrAdd(parent, _ => new System.Collections.Generic.List<SearchIndex.IndexEntry>());
            var keys = index.ChildKeysByParent?.GetOrAdd(parent, _ => new System.Collections.Generic.HashSet<string>(StringComparer.OrdinalIgnoreCase));

            lock (list)
            {
                string entryKey = GetEntryStorageKey(entry);
                // The primary map replaces entries at the same Type:Name key. Keep the
                // parent projection in lockstep as well; merely deduplicating here leaves
                // a deleted object's GUID in parent-filtered list_objects results.
                int existingIndex = list.FindIndex(e =>
                    string.Equals(GetEntryStorageKey(e), entryKey, StringComparison.OrdinalIgnoreCase));
                if (existingIndex >= 0)
                {
                    list[existingIndex] = entry;
                    for (int i = list.Count - 1; i >= 0; i--)
                    {
                        if (i != existingIndex && string.Equals(GetEntryStorageKey(list[i]), entryKey, StringComparison.OrdinalIgnoreCase))
                            list.RemoveAt(i);
                    }
                    keys?.Add(entryKey);
                }
                else
                {
                    keys?.Add(entryKey);
                    list.Add(entry);
                }
            }
            AddOrUpdateEntryInSecondaryIndexes(index, entry);
        }

        // Fase 2: drop an entry from its parent-children list (used by rename collapse and
        // RemoveEntryByGuid). Matches by storage key under the same per-list lock the add path uses.
        private void RemoveEntryFromParentIndex(SearchIndex index, SearchIndex.IndexEntry entry)
        {
            if (index?.ChildrenByParent == null || entry == null) return;
            string parent = entry.ParentPath ?? entry.Parent ?? "";
            if (index.ChildrenByParent.TryGetValue(parent, out var list))
            {
                var keys = index.ChildKeysByParent != null && index.ChildKeysByParent.TryGetValue(parent, out var k) ? k : null;
                string entryKey = GetEntryStorageKey(entry);
                lock (list)
                {
                    list.RemoveAll(e => string.Equals(GetEntryStorageKey(e), entryKey, StringComparison.OrdinalIgnoreCase));
                    keys?.Remove(entryKey);
                }
            }
            RemoveEntryFromSecondaryIndexes(index, entry);
            RemoveSourceTokens(index.SourceTokenIndex, entry);
        }

        // Fase 2: remove an object by its (stable) Guid — used by the warm-start deletion
        // sweep when an object that was in the persisted index no longer exists in the KB.
        // Resolves the storage key via GuidToKey so renames don't strand it.
        // Called after an object's folder/module parent changes (genexus_properties
        // action=move / create-with-folder). The per-Guid hierarchy cache and the object's
        // ChildrenByParent slot are keyed on the OLD parent; the move leaves the Type:Name
        // storage key unchanged, so a plain UpdateEntry would reuse the cached (stale) parent
        // and never drop the old-parent child entry. Drop both here so the following
        // UpdateEntry re-walks the parent chain and re-files the entry under the new parent.
        public void InvalidateHierarchy(Guid guid)
        {
            _hierarchyCache.TryRemove(guid, out _);
            var index = _index;
            if (index?.GuidToKey == null || index.Objects == null) return;
            lock (_lock)
            {
                if (index.GuidToKey.TryGetValue(guid.ToString(), out var key)
                    && index.Objects.TryGetValue(key, out var existing)
                    && index.ChildrenByParent != null)
                {
                    RemoveEntryFromParentIndex(index, existing);
                }
            }
        }

        public void RemoveEntryByGuid(string guid)
        {
            if (string.IsNullOrWhiteSpace(guid)) return;
            var index = GetIndex();
            string removedKey = null;
            string requestedGuid = guid.Trim();
            lock (_lock)
            {
                if (index.GuidToKey == null || index.Objects == null) return;

                string key = null;
                if (!index.GuidToKey.TryGetValue(requestedGuid, out key))
                {
                    // Keep deletion safe even if an older snapshot was missing its
                    // derived reverse map. This is a read-only fallback; normal paths
                    // remain O(1) through GuidToKey.
                    var fallback = index.Objects.FirstOrDefault(pair =>
                        pair.Value != null && string.Equals(pair.Value.Guid, requestedGuid, StringComparison.OrdinalIgnoreCase));
                    key = fallback.Key;
                }
                if (string.IsNullOrEmpty(key)) return;

                // A Type:Name key can now belong to a newly-created object. A stale
                // reverse mapping must never turn deletion of the old GUID into deletion
                // of that replacement.
                if (!index.Objects.TryGetValue(key, out var current)
                    || current == null
                    || !string.Equals(current.Guid, requestedGuid, StringComparison.OrdinalIgnoreCase))
                {
                    index.GuidToKey.TryRemove(requestedGuid, out _);
                    if (current != null && !string.IsNullOrWhiteSpace(current.Guid))
                        index.GuidToKey[current.Guid] = key;
                    if (current != null && !string.IsNullOrWhiteSpace(current.EntityKey))
                        SetEntityKeyMapping(index, current.EntityKey, key);
                    return;
                }

                if (index.Objects.TryRemove(key, out var removed))
                {
                    removedKey = key;
                    if (_liteWalkActive)
                    {
                        _liteWalkRemovals[key] = 1;
                        _liteWalkMutations.TryRemove(key, out _);
                    }
                    TouchGraph(index);
                    if (index.ChildrenByParent != null) RemoveEntryFromParentIndex(index, removed);
                    if (Guid.TryParse(requestedGuid, out var g)) _hierarchyCache.TryRemove(g, out _);
                    RemoveEntityKeyMapping(index, removed?.EntityKey, key);
                }
                index.GuidToKey.TryRemove(requestedGuid, out _);
            }
            MarkDirtyForKey(removedKey);
        }

        /// <summary>
        /// An object's folder path, for the index.
        /// </summary>
        /// <remarks>
        /// <para>
        /// NOTE: <c>ListService.ResolveHierarchy</c> walks the same <c>Parent</c> chain,
        /// line for line, under the same name. The two are deliberately not shared, and
        /// this comment exists so nobody merges them on the strength of the similarity.
        /// </para>
        /// <para>
        /// The walk is the same: skip anything that is not a Module or a Folder, stop at
        /// the DesignModel, refuse to loop on a parent whose Guid matches the object's,
        /// and record the first container's name as the parent. It is written
        /// differently for no reason - this copy hoists the container test into a local
        /// and skips ahead, the other falls through - and neither shape is better.
        /// </para>
        /// <para>
        /// What follows the walk is where they part, and it is the whole reason. This one
        /// feeds <c>_hierarchyCache</c>, which is the index's own identity for an object,
        /// so when the chain yields nothing it promotes the module into the path to keep
        /// identity stable across a cache rebuild. <c>ListService</c> feeds
        /// <c>item["parentPath"]</c>, which reports where the object actually is;
        /// promoting a module there would state a location that is not the object's. A
        /// shared helper would have to pick one of those, and either choice makes one
        /// consumer wrong.
        /// </para>
        /// </remarks>
        private (string ParentName, string ParentPath, string Path, string ModuleName) ResolveHierarchy(global::Artech.Architecture.Common.Objects.KBObject obj)
        {
            // PERFORMANCE (W-M5): fast-path for objects whose hierarchy has already been resolved.
            if (obj != null && _hierarchyCache.TryGetValue(obj.Guid, out var cached))
            {
                return cached;
            }

            string parentName = string.Empty;
            string moduleName = null;
            var parentSegments = new System.Collections.Generic.List<string>();

            try
            {
                dynamic currentParent = obj?.Parent;
                bool isImmediateParent = true;

                while (currentParent != null)
                {
                    try
                    {
                        if (currentParent.Guid == obj.Guid)
                        {
                            break;
                        }
                    }
                    catch
                    {
                    }

                    string parentTypeName = null;
                    try { parentTypeName = currentParent.TypeDescriptor?.Name; } catch { }

                    if (string.Equals(parentTypeName, "DesignModel", StringComparison.OrdinalIgnoreCase))
                    {
                        if (isImmediateParent)
                        {
                            parentName = "Root Module";
                        }
                        break;
                    }

                    bool isContainer =
                        currentParent is global::Artech.Architecture.Common.Objects.Module ||
                        currentParent is global::Artech.Architecture.Common.Objects.Folder;

                    if (!isContainer)
                    {
                        currentParent = currentParent.Parent;
                        isImmediateParent = false;
                        continue;
                    }

                    string currentName = null;
                    try { currentName = currentParent.Name; } catch { }

                    if (!string.IsNullOrWhiteSpace(currentName))
                    {
                        parentSegments.Insert(0, currentName);
                        if (isImmediateParent)
                        {
                            parentName = currentName;
                        }

                        if (moduleName == null &&
                            currentParent is global::Artech.Architecture.Common.Objects.Module)
                        {
                            moduleName = currentName;
                        }
                    }

                    currentParent = currentParent.Parent;
                    isImmediateParent = false;
                }
            }
            catch
            {
            }

            if (string.IsNullOrWhiteSpace(moduleName))
            {
                try
                {
                    if (obj?.Module != null && obj.Module.Guid != obj.Guid)
                    {
                        moduleName = obj.Module.Name;
                    }
                }
                catch
                {
                }
            }

            // Some modular SDK objects expose Module but not the full Parent chain
            // during the lite walk. Keep the module in the qualified path so identity
            // lookup remains deterministic after a cache rebuild.
            if (parentSegments.Count == 0 && !string.IsNullOrWhiteSpace(moduleName))
            {
                parentSegments.Add(moduleName);
                parentName = moduleName;
            }

            string parentPath = string.Join("/", parentSegments.Where(segment => !string.IsNullOrWhiteSpace(segment)));
            string path = parentPath;
            if (!string.IsNullOrWhiteSpace(obj?.Name))
            {
                path = string.IsNullOrEmpty(parentPath) ? obj.Name : parentPath + "/" + obj.Name;
            }

            var result = (parentName, parentPath, path, moduleName);
            if (obj != null)
            {
                _hierarchyCache[obj.Guid] = result;
            }
            return result;
        }

        // v2.6.9 perf: non-blocking probe. Returns the in-memory index if it's
        // already loaded, otherwise returns null without taking the loader lock.
        // Use this from hot paths (list_objects, query) that prefer to fast-fail
        // with an "Indexing" envelope rather than block 30-60s on a cold load.
        // GetIndex() retains the blocking-load behaviour for callers that
        // genuinely need the index synchronously.
        public SearchIndex TryGetLoadedIndex()
        {
            return _index;
        }

        // Best-effort: kick off the background load if it hasn't started yet.
        // Idempotent — safe to call repeatedly. Caller still uses
        // TryGetLoadedIndex() to test readiness without blocking.
        public void EnsureLoadStarted()
        {
            if (_index != null) return;
            try { EnsureInitialized(); } catch { /* best-effort */ }
            try { StartLoadTask(); } catch { /* best-effort */ }
        }

        public SearchIndex GetIndex()
        {
            if (_index != null) return _index;
            EnsureInitialized();

            var loadState = StartLoadTask();
            try
            {
                return loadState.Task.GetAwaiter().GetResult();
            }
            catch (ShardedIntegrityException)
            {
                throw;
            }
            catch (Exception ex)
            {
                Logger.Error("Load Index Error: " + ex.Message);
                System.Threading.Interlocked.CompareExchange(ref _loadState, null, loadState);
                return new SearchIndex();
            }
        }

        private TaskCompletionSource<SearchIndex> StartLoadTask()
        {
            var state = System.Threading.Volatile.Read(ref _loadState);
            if (state != null) return state;

            var candidate = new TaskCompletionSource<SearchIndex>(TaskCreationOptions.RunContinuationsAsynchronously);
            state = System.Threading.Interlocked.CompareExchange(ref _loadState, candidate, null) ?? candidate;
            if (ReferenceEquals(state, candidate))
            {
                Task.Run(() => CompleteLoad(candidate));
            }
            return state;
        }

        private sealed class ShardedIntegrityException : Exception
        {
            public ShardedIntegrityException(string message) : base(message) { }
            public ShardedIntegrityException(string message, Exception inner) : base(message, inner) { }
        }

        private sealed class SnapshotMutexLease : IDisposable
        {
            private System.Threading.Mutex _mutex;

            internal SnapshotMutexLease(System.Threading.Mutex mutex)
            {
                _mutex = mutex;
            }

            public void Dispose()
            {
                var mutex = System.Threading.Interlocked.Exchange(ref _mutex, null);
                if (mutex == null) return;
                try { mutex.ReleaseMutex(); } catch { }
                mutex.Dispose();
            }
        }

        private SnapshotMutexLease AcquireSnapshotMutex()
        {
            string identity = Path.GetFullPath(_snapshotSlotsPath ?? _indexPath ?? string.Empty).ToLowerInvariant();
            string hash;
            using (var sha = System.Security.Cryptography.SHA256.Create())
                hash = BitConverter.ToString(sha.ComputeHash(Encoding.UTF8.GetBytes(identity))).Replace("-", "");

            var mutex = new System.Threading.Mutex(false, "Local\\GxMcp.IndexCache." + hash);
            bool acquired = false;
            try
            {
                try { acquired = mutex.WaitOne(SnapshotMutexTimeoutMs); }
                catch (System.Threading.AbandonedMutexException) { acquired = true; }
                if (!acquired)
                    throw new IOException("Timed out acquiring the index snapshot publication lock.");
                return new SnapshotMutexLease(mutex);
            }
            catch
            {
                mutex.Dispose();
                throw;
            }
        }

        private string ReadCertifiedSlotPath()
        {
            try
            {
                if (string.IsNullOrEmpty(_snapshotPointerPath) || !File.Exists(_snapshotPointerPath)) return null;
                var pointer = Newtonsoft.Json.JsonConvert.DeserializeObject<SnapshotPointer>(File.ReadAllText(_snapshotPointerPath));
                if (pointer == null || string.IsNullOrEmpty(pointer.Slot) || string.IsNullOrEmpty(pointer.Generation)
                    || !string.Equals(pointer.Slot, pointer.Generation, StringComparison.Ordinal)) return null;
                string root = Path.GetFullPath(_snapshotSlotsPath);
                string slot = Path.GetFullPath(Path.Combine(root, pointer.Slot));
                if (!slot.StartsWith(root + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase)
                    || !Directory.Exists(slot) || !File.Exists(Path.Combine(slot, "manifest.json"))) return null;
                return slot;
            }
            catch (Exception ex)
            {
                Logger.Warn("Invalid certified snapshot pointer: " + ex.Message);
                return null;
            }
        }

        private static long ReadSlotGeneration(string slotPath)
        {
            string name = string.IsNullOrEmpty(slotPath) ? string.Empty : Path.GetFileName(slotPath);
            if (string.IsNullOrEmpty(name) || !name.StartsWith("generation-", StringComparison.OrdinalIgnoreCase)) return 0;
            int start = "generation-".Length;
            int end = name.IndexOf('-', start);
            long generation;
            return end > start && long.TryParse(name.Substring(start, end - start), out generation) ? generation : 0;
        }

        internal sealed class LiteWalkCheckpoint
        {
            internal SearchIndex Index { get; set; }
            internal int ProcessedCount { get; set; }
            internal string LastProcessedGuid { get; set; }
            internal DateTime WalkStartedAtUtc { get; set; }
            internal DateTime CapturedAtUtc { get; set; }
        }

        private sealed class LiteWalkCheckpointMetadata
        {
            public int SchemaVersion { get; set; }
            public string KbPath { get; set; }
            public int ProcessedCount { get; set; }
            public string LastProcessedGuid { get; set; }
            public string WalkStartedAtUtc { get; set; }
            public string CapturedAtUtc { get; set; }
        }

        private sealed class LiteWalkCheckpointPointer
        {
            public string Slot { get; set; }
        }

        private string ReadLiteCheckpointSlot()
        {
            try
            {
                if (string.IsNullOrEmpty(_liteCheckpointPointerPath) || !File.Exists(_liteCheckpointPointerPath)) return null;
                var pointer = Newtonsoft.Json.JsonConvert.DeserializeObject<LiteWalkCheckpointPointer>(File.ReadAllText(_liteCheckpointPointerPath));
                if (pointer == null || string.IsNullOrEmpty(pointer.Slot)) return null;
                string root = Path.GetFullPath(_liteCheckpointSlotsPath);
                string slot = Path.GetFullPath(Path.Combine(root, pointer.Slot));
                if (!slot.StartsWith(root + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase)
                    || !Directory.Exists(slot)
                    || !File.Exists(Path.Combine(slot, "body.json.gz"))
                    || !File.Exists(Path.Combine(slot, "meta.json"))) return null;
                return slot;
            }
            catch (Exception ex)
            {
                Logger.Warn("Invalid lite-walk checkpoint pointer: " + ex.Message);
                return null;
            }
        }

        internal LiteWalkCheckpoint TryLoadLiteWalkCheckpoint()
        {
            try
            {
                using (AcquireSnapshotMutex())
                {
                    string slot = ReadLiteCheckpointSlot();
                    if (slot == null) return null;
                    var metadata = Newtonsoft.Json.JsonConvert.DeserializeObject<LiteWalkCheckpointMetadata>(
                        File.ReadAllText(Path.Combine(slot, "meta.json")));
                    DateTime walkStarted;
                    DateTime captured;
                    if (metadata == null || metadata.SchemaVersion != CurrentSchemaVersion
                        || !DateTime.TryParse(metadata.WalkStartedAtUtc, null, System.Globalization.DateTimeStyles.RoundtripKind, out walkStarted)
                        || !DateTime.TryParse(metadata.CapturedAtUtc, null, System.Globalization.DateTimeStyles.RoundtripKind, out captured)
                        || metadata.ProcessedCount <= 0)
                        return null;

                    string currentKbPath = _buildService?.GetKBPath();
                    if (!string.IsNullOrWhiteSpace(currentKbPath) && !string.IsNullOrWhiteSpace(metadata.KbPath)
                        && !string.Equals(NormalizeCachePath(currentKbPath), NormalizeCachePath(metadata.KbPath), StringComparison.OrdinalIgnoreCase))
                        return null;

                    SearchIndex index = null;
                    string bodyPath = Path.Combine(slot, "body.json.gz");
                    if (File.Exists(bodyPath))
                    {
                        using (var fs = new FileStream(bodyPath, FileMode.Open, FileAccess.Read, FileShare.Read))
                        using (var gz = new GZipStream(fs, CompressionMode.Decompress))
                        {
                            index = SearchIndex.FromJsonStream(gz);
                        }
                    }
                    if (index == null || index.Objects == null || index.Objects.Count == 0) return null;
                    // Resumed lite entries are reused verbatim by the walk, so a checkpoint written
                    // before #650 must be repaired here or its doubled folder paths survive the resume.
                    NormalizeParentFolderPaths(index);
                    Logger.Info($"[LITE-RESUME] checkpoint loaded processed={metadata.ProcessedCount} objects={index.Objects.Count} capturedAtUtc={captured:o}");
                    return new LiteWalkCheckpoint
                    {
                        Index = index,
                        ProcessedCount = metadata.ProcessedCount,
                        LastProcessedGuid = metadata.LastProcessedGuid,
                        WalkStartedAtUtc = walkStarted,
                        CapturedAtUtc = captured
                    };
                }
            }
            catch (Exception ex)
            {
                Logger.Warn("Lite-walk checkpoint load failed; starting a fresh walk: " + ex.Message);
                return null;
            }
        }

        internal bool WriteLiteWalkCheckpoint(SearchIndex snapshot, int processedCount, string lastProcessedGuid, DateTime walkStartedAtUtc)
        {
            if (snapshot == null || snapshot.Objects == null || snapshot.Objects.Count == 0 || processedCount <= 0) return false;
            string slots = _liteCheckpointSlotsPath;
            if (string.IsNullOrEmpty(slots)) return false;
            using (AcquireSnapshotMutex())
            {
                string slotName = "checkpoint-" + DateTime.UtcNow.Ticks.ToString(System.Globalization.CultureInfo.InvariantCulture) + "-" + Guid.NewGuid().ToString("N");
                string tempSlot = Path.Combine(slots, ".write-" + Guid.NewGuid().ToString("N"));
                string finalSlot = Path.Combine(slots, slotName);
                try
                {
                    Directory.CreateDirectory(slots);
                    Directory.CreateDirectory(tempSlot);
                    string bodyPath = Path.Combine(tempSlot, "body.json.gz");
                    using (var fs = File.Create(bodyPath))
                    using (var gz = new GZipStream(fs, CompressionLevel.Fastest))
                        snapshot.WriteToStream(gz);

                    var metadata = new LiteWalkCheckpointMetadata
                    {
                        SchemaVersion = CurrentSchemaVersion,
                        KbPath = _buildService?.GetKBPath(),
                        ProcessedCount = processedCount,
                        LastProcessedGuid = lastProcessedGuid,
                        WalkStartedAtUtc = SdkTimestampNormalizer.NormalizeUtc(walkStartedAtUtc).ToString("o"),
                        CapturedAtUtc = DateTime.UtcNow.ToString("o")
                    };
                    File.WriteAllText(Path.Combine(tempSlot, "meta.json"),
                        Newtonsoft.Json.JsonConvert.SerializeObject(metadata), new UTF8Encoding(false));
                    Directory.Move(tempSlot, finalSlot);

                    string pointerTemp = _liteCheckpointPointerPath + ".tmp-" + Guid.NewGuid().ToString("N");
                    try
                    {
                        File.WriteAllText(pointerTemp,
                            Newtonsoft.Json.JsonConvert.SerializeObject(new LiteWalkCheckpointPointer { Slot = slotName }),
                            new UTF8Encoding(false));
                        if (File.Exists(_liteCheckpointPointerPath)) File.Replace(pointerTemp, _liteCheckpointPointerPath, null);
                        else File.Move(pointerTemp, _liteCheckpointPointerPath);
                    }
                    finally { try { if (File.Exists(pointerTemp)) File.Delete(pointerTemp); } catch { } }

                    foreach (var directory in Directory.GetDirectories(slots))
                        if (!string.Equals(Path.GetFullPath(directory), Path.GetFullPath(finalSlot), StringComparison.OrdinalIgnoreCase))
                            try { Directory.Delete(directory, true); } catch { }
                    Logger.Info($"[LITE-CHECKPOINT] processed={processedCount} objects={snapshot.Objects.Count} capturedAtUtc={metadata.CapturedAtUtc}");
                    return true;
                }
                catch (Exception ex)
                {
                    Logger.Warn("Lite-walk checkpoint write failed: " + ex.Message);
                    return false;
                }
                finally { try { if (Directory.Exists(tempSlot)) Directory.Delete(tempSlot, true); } catch { } }
            }
        }

        internal void LoadLiteWalkCheckpoint(SearchIndex checkpoint)
        {
            if (checkpoint == null) return;
            lock (_lock)
            {
                SearchIndex.InternSharedStrings(checkpoint);
                BuildParentIndex(checkpoint);
                _index = checkpoint;
                ReconcileFullSourceChars(checkpoint); // #364
                _initialized = true;
                PrimeHierarchyCacheFromIndex(checkpoint);
            }
            MarkAllShardsDirty();
        }

        internal void DeleteLiteWalkCheckpoint()
        {
            if (string.IsNullOrEmpty(_liteCheckpointSlotsPath)) return;
            try
            {
                using (AcquireSnapshotMutex())
                {
                    if (Directory.Exists(_liteCheckpointSlotsPath)) Directory.Delete(_liteCheckpointSlotsPath, true);
                }
            }
            catch (Exception ex) { Logger.Warn("Delete lite-walk checkpoint failed: " + ex.Message); }
        }

        private static string NormalizeCachePath(string path)
        {
            try { return Path.GetFullPath(path).TrimEnd('\\', '/').ToLowerInvariant(); }
            catch { return (path ?? string.Empty).Trim().TrimEnd('\\', '/').ToLowerInvariant(); }
        }

        private void CompleteLoad(TaskCompletionSource<SearchIndex> state)
        {
            try { state.TrySetResult(LoadIndexCore()); }
            catch (Exception ex)
            {
                System.Threading.Interlocked.CompareExchange(ref _loadState, null, state);
                if (!string.IsNullOrEmpty(_shardManifestPath) && File.Exists(_shardManifestPath)
                    && !(ex is ShardedIntegrityException))
                    ex = new ShardedIntegrityException("invalid sharded snapshot", ex);
                state.TrySetException(ex);
            }
        }

        private SearchIndex LoadIndexCore()
        {
            using (AcquireSnapshotMutex())
                return LoadIndexCoreUnlocked();
        }

        private SearchIndex LoadIndexCoreUnlocked()
        {
            System.Threading.Interlocked.Increment(ref _loadInvocationCount);
            // A certified pointer is the commit record for a complete shard set.
            // Abandoned rebuild directories are intentionally never discovered here.
            if (TrySelectCertifiedSlot())
            {
                Logger.Debug(string.Format("Loading certified index slot from disk: {0}", _certifiedSlotPath));
                var certified = LoadShardedIndex();
                return InstallLoadedIndex(certified);
            }
            // Plan 003: prefer the sharded snapshot (manifest present = the shard
            // directory is trustworthy); fall back to the legacy single-file gz/plain
            // snapshot so existing installs keep working without re-indexing.
            SearchIndex loaded = null;
            if (!string.IsNullOrEmpty(_shardManifestPath) && File.Exists(_shardManifestPath))
            {
                Logger.Debug(string.Format("Loading sharded index from disk: {0}", _shardDirPath));
                loaded = LoadShardedIndex();
            }
            else
            {
                if (File.Exists(_indexPathGz))
                {
                    Logger.Debug(string.Format("Loading gzipped index from disk: {0}", _indexPathGz));
                    using (var fs = new FileStream(_indexPathGz, FileMode.Open, FileAccess.Read, FileShare.Read))
                    using (var gz = new GZipStream(fs, CompressionMode.Decompress))
                    {
                        loaded = SearchIndex.FromJsonStream(gz);
                    }
                }
                else if (File.Exists(_indexPath))
                {
                    Logger.Debug(string.Format("Loading legacy plain index from disk: {0}", _indexPath));
                    using (var fs = new FileStream(_indexPath, FileMode.Open, FileAccess.Read, FileShare.Read))
                    {
                        loaded = SearchIndex.FromJsonStream(fs);
                    }
                }
            }

            if (loaded == null) loaded = new SearchIndex();
            return InstallLoadedIndex(loaded);
        }

        private SearchIndex InstallLoadedIndex(SearchIndex loaded)
        {
            if (loaded == null) loaded = new SearchIndex();
            SearchIndex.InternSharedStrings(loaded);
            NormalizeLegacyHierarchy(loaded);
            NormalizeLifecycleTimestamps(loaded);
            BuildParentIndex(loaded);
            PrimeHierarchyCacheFromIndex(loaded);
            lock (_lock)
            {
                if (_index != null) return _index;
                _index = loaded;
                ReconcileFullSourceChars(loaded); // #364
            }
            Logger.Info(string.Format("Index loaded. Objects: {0}", loaded.Objects.Count));
            if (loaded.Objects.Count > 0)
            {
                DateTime? snapshotAt = loaded.LastUpdated == DateTime.MinValue ? (DateTime?)null : loaded.LastUpdated;
                MarkIndexRestored(loaded.Objects.Count, snapshotAt);
            }
            return loaded;
        }

        private bool TrySelectCertifiedSlot()
        {
            string slot = ReadCertifiedSlotPath();
            if (slot == null)
            {
                _certifiedSlotPath = null;
                return false;
            }
            _certifiedSlotPath = slot;
            return true;
        }

        private sealed class SnapshotPointer
        {
            public string Generation { get; set; }
            public string Slot { get; set; }
        }

        private FileStream OpenShardFileForRead(string path)
        {
            System.Threading.Interlocked.Increment(ref _shardFileOpenCount);
            return new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read, bufferSize: 16384, FileOptions.SequentialScan);
        }

        private string GetShardFileSha256(string path)
        {
            using (var sha = System.Security.Cryptography.SHA256.Create())
            using (var stream = OpenShardFileForRead(path))
                return BitConverter.ToString(sha.ComputeHash(stream)).Replace("-", "");
        }

        private sealed class HashingReadStream : Stream
        {
            private readonly Stream _inner;
            private readonly System.Security.Cryptography.IncrementalHash _hash;
            private readonly byte[] _singleByte = new byte[1];
            private bool _disposed;

            public HashingReadStream(Stream inner, bool computeHash)
            {
                _inner = inner ?? throw new ArgumentNullException(nameof(inner));
                if (computeHash)
                {
                    _hash = System.Security.Cryptography.IncrementalHash.CreateHash(
                        System.Security.Cryptography.HashAlgorithmName.SHA256);
                }
            }

            public override bool CanRead => _inner.CanRead;
            public override bool CanSeek => false;
            public override bool CanWrite => false;
            public override long Length => _inner.Length;
            public override long Position
            {
                get => _inner.Position;
                set => throw new NotSupportedException();
            }

            public override int Read(byte[] buffer, int offset, int count)
            {
                int read = _inner.Read(buffer, offset, count);
                if (read > 0 && _hash != null)
                    _hash.AppendData(buffer, offset, read);
                return read;
            }

            public override int ReadByte()
            {
                int b = _inner.ReadByte();
                if (b >= 0 && _hash != null)
                {
                    _singleByte[0] = (byte)b;
                    _hash.AppendData(_singleByte, 0, 1);
                }
                return b;
            }

            public void DrainToEnd()
            {
                var buffer = new byte[16384];
                while (Read(buffer, 0, buffer.Length) > 0) { }
            }

            public string GetHashHex()
            {
                if (_hash == null) return null;
                return BitConverter.ToString(_hash.GetHashAndReset()).Replace("-", "");
            }

            public override void Flush() => _inner.Flush();
            public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
            public override void SetLength(long value) => throw new NotSupportedException();
            public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();

            protected override void Dispose(bool disposing)
            {
                if (!_disposed)
                {
                    _disposed = true;
                    if (disposing)
                        _hash?.Dispose();
                }
                base.Dispose(disposing);
            }
        }

        // Plan 003: reconstruct the full index in a single pass per shard, computing
        // SHA-256 inline while streaming IndexEntry objects through JsonTextReader to
        // avoid double disk reads, full-shard LOH strings, and JObject DOM allocations.
        private SearchIndex LoadShardedIndex()
        {
            var idx = new SearchIndex();
            var manifest = ReadAndValidateShardedSnapshot(verifyHashes: false);
            bool verifyHashes = manifest.ShardHashes != null;
            if (verifyHashes && manifest.ShardHashes.Count != ShardCount)
                throw new ShardedIntegrityException("shard hash manifest is incomplete");

            var keys = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            var serializer = Newtonsoft.Json.JsonSerializer.CreateDefault();
            for (int id = 0; id < ShardCount; id++)
            {
                string shardPath = ShardFilePath(id);
                using (var fs = OpenShardFileForRead(shardPath))
                using (var hashing = new HashingReadStream(fs, verifyHashes))
                {
                    using (var gz = new GZipStream(hashing, CompressionMode.Decompress, leaveOpen: true))
                    using (var sr = new StreamReader(gz, Encoding.UTF8, detectEncodingFromByteOrderMarks: true, bufferSize: 16384, leaveOpen: true))
                    using (var jr = new Newtonsoft.Json.JsonTextReader(sr) { CloseInput = false })
                    {
                        if (!jr.Read() || jr.TokenType != Newtonsoft.Json.JsonToken.StartObject)
                            throw new ShardedIntegrityException("invalid shard json root: " + id);

                        while (jr.Read())
                        {
                            if (jr.TokenType == Newtonsoft.Json.JsonToken.EndObject)
                                break;
                            if (jr.TokenType != Newtonsoft.Json.JsonToken.PropertyName)
                                throw new ShardedIntegrityException("unexpected shard json token: " + jr.TokenType);

                            string key = (string)jr.Value;
                            if (!keys.Add(key))
                                throw new ShardedIntegrityException("duplicate shard key: " + key);
                            if (!jr.Read())
                                throw new ShardedIntegrityException("truncated shard entry: " + key);

                            var entry = serializer.Deserialize<SearchIndex.IndexEntry>(jr);
                            if (entry == null || string.IsNullOrEmpty(entry.Name) || string.IsNullOrEmpty(entry.Type))
                                throw new ShardedIntegrityException("invalid shard entry: " + key);
                            string derivedKey = GetEntryStorageKeyStatic(entry);
                            if (!string.Equals(key, derivedKey, StringComparison.OrdinalIgnoreCase)
                                || ShardOf(key) != id)
                                throw new ShardedIntegrityException("key stored in wrong shard: " + key);
                            idx.Objects[key] = entry;
                        }

                        if (jr.TokenType != Newtonsoft.Json.JsonToken.EndObject)
                            throw new ShardedIntegrityException("truncated shard json: " + id);
                        if (jr.Read())
                            throw new ShardedIntegrityException("content after shard json root: " + id);
                    }

                    if (verifyHashes)
                    {
                        hashing.DrainToEnd();
                        string actual = hashing.GetHashHex();
                        if (!manifest.ShardHashes.TryGetValue(id, out var expected)
                            || !string.Equals(actual, expected, StringComparison.OrdinalIgnoreCase))
                            throw new ShardedIntegrityException("shard hash mismatch: " + id);
                    }
                }
            }
            if (idx.Objects.Count != manifest.ObjectCount)
                throw new ShardedIntegrityException("shard object count does not match manifest");
            return idx;
        }

        private ShardManifest ReadAndValidateShardedSnapshot(bool verifyHashes = true)
        {
            if (string.IsNullOrEmpty(_shardManifestPath) || !File.Exists(_shardManifestPath))
                throw new ShardedIntegrityException("shard manifest is missing");
            var manifest = Newtonsoft.Json.JsonConvert.DeserializeObject<ShardManifest>(File.ReadAllText(_shardManifestPath));
            DateTime captured;
            if (manifest == null || manifest.ShardCount != ShardCount || manifest.SchemaVersion != CurrentSchemaVersion
                || manifest.ObjectCount < 0 || string.IsNullOrEmpty(manifest.CapturedAtUtc)
                || !DateTime.TryParse(manifest.CapturedAtUtc, null, System.Globalization.DateTimeStyles.RoundtripKind, out captured))
                throw new ShardedIntegrityException("invalid shard manifest");
            for (int id = 0; id < ShardCount; id++)
                if (!File.Exists(ShardFilePath(id))) throw new ShardedIntegrityException("missing shard: " + id);
            if (verifyHashes && manifest.ShardHashes != null)
            {
                if (manifest.ShardHashes.Count != ShardCount)
                    throw new ShardedIntegrityException("shard hash manifest is incomplete");
                for (int id = 0; id < ShardCount; id++)
                {
                    string actual = GetShardFileSha256(ShardFilePath(id));
                    if (!manifest.ShardHashes.TryGetValue(id, out var expected)
                        || !string.Equals(actual, expected, StringComparison.OrdinalIgnoreCase))
                        throw new ShardedIntegrityException("shard hash mismatch: " + id);
                }
            }
            return manifest;
        }

        public bool LooksLikeAttributeName(string term)
        {
            if (string.IsNullOrEmpty(term)) return false;
            return GetIndex().Objects.ContainsKey($"Attribute:{term}");
        }

        public void UpdateIndex(SearchIndex index)
        {
            lock (_lock)
            {
                BuildParentIndex(index);
                TouchGraph(index);
                _index = index;
                ReconcileFullSourceChars(index); // #364
            }
            MarkDirty();
            // Fire and forget save to disk with throttling (W-A3: 10s → 30s)
            ScheduleThrottledFlush();
        }

        // Fase 0.5: route per-object enrichment flushes through the 30s throttle so a
        // bulk enrichment pass doesn't re-serialize the whole (growing) index on every
        // object — measured 261 full-index serializations in one pass on a 38.6k KB,
        // serializeMs climbing 300→1800ms as the index swelled 12→45MB. The direct
        // Task.Run(FlushToDisk) calls bypassed the throttle that UpdateIndex already had.
        //
        // Trailing-edge debounce: writes landing INSIDE the throttle window used to be
        // dropped on the floor (nothing re-armed a flush), so the last burst of changes
        // before the process went idle never reached disk until exit. Now a one-shot
        // timer fires at the end of the window and flushes whatever is still dirty.
        private double _flushThrottleSeconds = FlushThrottleSeconds;
        internal void SetFlushThrottleForTest(double seconds) { _flushThrottleSeconds = seconds; }

        // Test observability only — counts real writes (FlushToDisk's success path),
        // not no-op calls. Lets regression tests pin how many times the on-disk index
        // is actually re-serialized under a burst of dirty updates (see plans/001).
        private long _flushWriteCount;
        internal long FlushWriteCountForTest => System.Threading.Interlocked.Read(ref _flushWriteCount);
        internal void ResetFlushWriteCountForTest() => System.Threading.Interlocked.Exchange(ref _flushWriteCount, 0);
        private System.Threading.Timer _trailingFlushTimer;
        private int _trailingFlushArmed = 0;
        private readonly object _trailingTimerLock = new object();

        internal void ScheduleThrottledFlush()
        {
            if (!_savingInProgress && (DateTime.Now - _lastFlushTime).TotalSeconds > _flushThrottleSeconds)
            {
                Task.Run(() => FlushToDisk());
                return;
            }
            ArmTrailingFlush();
        }

        private void ArmTrailingFlush()
        {
            if (System.Threading.Interlocked.CompareExchange(ref _trailingFlushArmed, 1, 0) != 0) return;
            try
            {
                lock (_trailingTimerLock)
                {
                    if (_trailingFlushTimer == null)
                        _trailingFlushTimer = new System.Threading.Timer(OnTrailingFlush, null,
                            System.Threading.Timeout.Infinite, System.Threading.Timeout.Infinite);
                    double elapsed = (DateTime.Now - _lastFlushTime).TotalSeconds;
                    int dueMs = (int)Math.Max(250, (_flushThrottleSeconds - elapsed) * 1000);
                    _trailingFlushTimer.Change(dueMs, System.Threading.Timeout.Infinite);
                }
            }
            catch (Exception ex)
            {
                System.Threading.Interlocked.Exchange(ref _trailingFlushArmed, 0);
                Logger.Warn("ArmTrailingFlush failed: " + ex.Message);
            }
        }

        private void OnTrailingFlush(object state)
        {
            System.Threading.Interlocked.Exchange(ref _trailingFlushArmed, 0);
            try
            {
                if (IsFullyFlushed) return;
                bool flushed = FlushToDisk();
                // A concurrent flush was in flight (or this one failed) and changes are
                // still pending — re-arm so the trailing write isn't lost.
                if (!flushed && !IsFullyFlushed) ArmTrailingFlush();
            }
            catch (Exception ex) { Logger.Warn("Trailing flush failed: " + ex.Message); }
        }

        // Force a confirmed-current flush regardless of the throttle window. Call at the
        // end of a bulk enrichment drain / delta refresh BEFORE writing the meta sidecar.
        // Returns true only once every change that was dirty at the moment of this call
        // is confirmed on disk; returns false (never lies) when the deadline elapses —
        // in which case the caller MUST NOT stamp the sidecar, otherwise the persisted
        // high-water-mark would claim changes the body doesn't contain and the next warm
        // start's delta would skip them forever.
        public bool FlushNow(int timeoutMs = 30000)
        {
            if (_index == null) return false; // nothing loaded — nothing to certify
            long target = System.Threading.Interlocked.Read(ref _dirtyGeneration);
            var deadline = DateTime.UtcNow.AddMilliseconds(Math.Max(100, timeoutMs));
            while (true)
            {
                if (System.Threading.Interlocked.Read(ref _flushedGeneration) >= target) return true;
                FlushToDisk(); // no-ops (returns false) while another flush is mid-flight
                if (System.Threading.Interlocked.Read(ref _flushedGeneration) >= target) return true;
                if (DateTime.UtcNow >= deadline)
                {
                    Logger.Warn($"[FLUSH-NOW] timed out after {timeoutMs}ms (flushedGen={FlushedGeneration} targetGen={target}) — caller must not stamp the meta sidecar.");
                    return false;
                }
                System.Threading.Thread.Sleep(20);
            }
        }

        // Issue #208: the sidecar stamps the persisted high-water-mark, so it may only be
        // written for a body the flush actually certified. Ignoring FlushNow()'s verdict let a
        // timed-out flush stamp a hwm the body did not contain, and the next warm start's delta
        // then skipped those objects until they were edited again. Returning false leaves the
        // previous sidecar (and its older hwm) in place, so the next warm start re-delivers the
        // delta — the same degradation used when a worker dies mid-enrichment (body, no sidecar).
        // Only the PERSISTED claim is held back: the in-memory index (and therefore this session's
        // reads) stays current, because the refresh did merge its objects; it is the on-disk body
        // that lags until the next flush or warm-start delta re-delivers them.
        public bool FlushAndStampSidecar(int objectCount, string label = null, int timeoutMs = 30000)
        {
            if (!FlushNow(timeoutMs))
            {
                Logger.Warn(
                    "[INDEX-META] sidecar NOT stamped" + (string.IsNullOrEmpty(label) ? string.Empty : " (" + label + ")")
                    + ": flush did not certify the dirty state within " + timeoutMs + "ms"
                    + (string.IsNullOrEmpty(LastFlushErrorMessage) ? string.Empty : " (" + LastFlushErrorMessage + ")")
                    + " — keeping the previous sidecar so the next warm start re-processes this refresh (see whoami index.flushHealth).");
                return false;
            }
            return WriteMetaSidecar(objectCount);
        }

        // ===== Fase 1: persistible incremental index (version stamp + high-water-mark + delta-on-open) =====

        // Bump whenever IndexEntry's serialized shape changes. A mismatch on warm start
        // forces a full cold rebuild (IntelliJ stub-index pattern) instead of silently
        // deserialising a 38k index into a different layout.
        public const int CurrentSchemaVersion = 1;

        // Sidecar holding the validation header (schema version, worker-DLL hash, high-water-mark).
        // Written ONLY when enrichment fully completes (PersistEnrichedComplete) or after a delta
        // refresh — never on the throttled mid-enrichment body flushes. So the sidecar's presence
        // means "the body on disk is fully enriched and this hwm is trustworthy"; a worker that
        // dies mid-enrichment leaves a body but no sidecar → next warm start does a full rebuild.
        private string LegacyMetaPath => string.IsNullOrEmpty(_indexPath) ? null : _indexPath.Replace(".json", ".meta.json");
        private string _metaPath => string.IsNullOrEmpty(ActiveShardDirPath) ? null :
            (_certifiedSlotPath == null ? LegacyMetaPath : Path.Combine(ActiveShardDirPath, "meta.json"));

        // High-water-mark: max KBObject.LastUpdate observed. Stored as ticks for lock-free CAS.
        // Instance field (per index / per KB) — not process-global.
        private long _hwmTicks = 0;

        /// <summary>Advance the high-water-mark if <paramref name="lastUpdate"/> is newer. Lock-free.</summary>
        public void ObserveLastUpdate(DateTime lastUpdate)
        {
            long t = SdkTimestampNormalizer.NormalizeUtc(lastUpdate).Ticks;
            long cur;
            while (true)
            {
                cur = System.Threading.Interlocked.Read(ref _hwmTicks);
                if (t <= cur) return;
                if (System.Threading.Interlocked.CompareExchange(ref _hwmTicks, t, cur) == cur) return;
            }
        }

        /// <summary>Reset the high-water-mark (called on a full reindex so a stale max doesn't persist).</summary>
        public void ResetHighWaterMark() => System.Threading.Interlocked.Exchange(ref _hwmTicks, 0);

        /// <summary>
        /// Snapshot of entries that were never fully enriched (no embedding) — used by the
        /// warm-start delta path to resume enrichment when the persisted body was lite-only
        /// or partially enriched (e.g. a worker idle-evicted before completing).
        /// Embedding==null/empty is the reliable signal: UpdateEntry always sets a 128-float
        /// embedding, lite stubs never carry one.
        /// </summary>
        // issue #25 follow-up (P0): cheap early-exit probe. In lazy mode the index
        // flips to Status="Ready" while most entries are still un-enriched (empty
        // Calls/CalledBy/Embedding), so tools that read those edges can silently
        // under-report. This lets a tool flag `enrichmentPending` when a zero/empty
        // edge result might be an artifact of pending enrichment rather than truth.
        public bool HasPendingEnrichment()
        {
            var idx = GetIndex();
            if (idx?.Objects == null) return false;

            // Return the cached answer when nothing has mutated the index since we last
            // scanned (see _pendingEnrichCache). This turns the common "already drained"
            // case — a full O(n) walk that finds nothing — into an O(1) generation compare.
            long gen = System.Threading.Interlocked.Read(ref _dirtyGeneration);
            var cached = _pendingEnrichCache;
            if (cached != null && cached.Item1 == gen) return cached.Item2;

            bool pending = false;
            foreach (var e in idx.Objects.Values)
            {
                if (e == null) continue;
                if (e.Embedding == null || e.Embedding.Length == 0) { pending = true; break; }
            }

            _pendingEnrichCache = System.Tuple.Create(gen, pending);
            return pending;
        }

        public List<SearchIndex.IndexEntry> GetUnenrichedEntries()
        {
            var idx = GetIndex();
            var result = new List<SearchIndex.IndexEntry>();
            if (idx?.Objects == null) return result;
            foreach (var e in idx.Objects.Values)
            {
                if (e == null) continue;
                if (e.Embedding == null || e.Embedding.Length == 0) result.Add(e);
            }
            return result;
        }

        /// <summary>Current high-water-mark as a DateTime (MinValue if none observed).</summary>
        public DateTime CurrentHighWaterMark
        {
            // UTC: the ticks come from KBObject.LastUpdate, which the watcher and GetKeys()
            // treat as UTC (compared against DateTime.UtcNow). Labelling it Utc keeps the
            // persisted *Utc field honest and makes any future cross-comparison safe.
            get { long t = System.Threading.Interlocked.Read(ref _hwmTicks); return t == 0 ? DateTime.MinValue : new DateTime(t, DateTimeKind.Utc); }
        }

        /// <summary>
        /// Persist the validation sidecar. Call AFTER a body flush, only when the body is in a
        /// trustworthy (fully-enriched or delta-merged) state. Atomic temp-then-Replace/Move.
        /// </summary>
        public bool WriteMetaSidecar(int objectCount)
        {
            try
            {
                using (AcquireSnapshotMutex())
                {
                    string currentSlot = ReadCertifiedSlotPath();
                    if (!string.IsNullOrEmpty(_certifiedSlotPath)
                        && !string.Equals(Path.GetFullPath(_certifiedSlotPath), Path.GetFullPath(currentSlot ?? string.Empty), StringComparison.OrdinalIgnoreCase))
                    {
                        Logger.Warn("WriteMetaSidecar skipped because another Worker published a newer certified slot.");
                        return false;
                    }
                    return WriteMetaSidecarAt(Path.GetDirectoryName(_metaPath), objectCount, Path.GetFileName(_metaPath));
                }
            }
            catch (Exception ex)
            {
                Logger.Warn("WriteMetaSidecar publication lock failed: " + ex.Message);
                return false;
            }
        }

        private bool WriteMetaSidecarAt(string directory, int objectCount, string fileName = "meta.json")
        {
            string metaPath = string.IsNullOrEmpty(directory) ? null : Path.Combine(directory, fileName);
            if (string.IsNullOrEmpty(metaPath)) return false;
            try
            {
                var meta = new WarmIndexSnapshotMetadata
                {
                    WorkerDllSha256 = WarmIndexSnapshot.ComputeWorkerDllSha256(),
                    KbPath = _buildService?.GetKBPath(),
                    CapturedAtUtc = DateTime.UtcNow.ToString("o"),
                    ObjectCount = objectCount,
                    SchemaVersion = CurrentSchemaVersion,
                    HighWaterMarkUtc = CurrentHighWaterMark == DateTime.MinValue ? null : CurrentHighWaterMark.ToString("o")
                };
                string json = Newtonsoft.Json.JsonConvert.SerializeObject(meta);
                string dir = Path.GetDirectoryName(metaPath);
                if (!Directory.Exists(dir)) Directory.CreateDirectory(dir);
                string tmp = metaPath + ".tmp";
                File.WriteAllText(tmp, json, new UTF8Encoding(false));
                // Atomic swap: File.Replace replaces the destination in one NTFS operation,
                // so there is no Delete→Move window where the sidecar is missing — a crash
                // in that window used to lose the sidecar and force a full reindex on the
                // next warm start. Mirrors MemoryService.WriteCompacted. First write has
                // no destination yet, so it falls back to a plain Move (Replace throws).
                if (File.Exists(metaPath))
                    File.Replace(tmp, metaPath, null);   // atomic swap on NTFS; consumes tmp
                else
                    File.Move(tmp, metaPath);
                Logger.Info($"[INDEX-META] sidecar written: schema={CurrentSchemaVersion} hwm={meta.HighWaterMarkUtc ?? "<none>"} objects={objectCount}");
                return true;
            }
            catch (Exception ex) { Logger.Warn("WriteMetaSidecar failed: " + ex.Message); return false; }
        }

        /// <summary>Result of validating the on-disk cache against the current worker + schema.</summary>
        public sealed class OnDiskCacheValidation
        {
            public bool BodyPresent;
            public bool MetaPresent;
            public bool SchemaMatch;
            public bool DllMatch;
            public bool ShardedIntegrity = true;
            public DateTime HighWaterMark = DateTime.MinValue;
            public bool CertifiedSlotPresent;
            public long? SlotGeneration;
            public string RejectionReason;
            public bool CanDelta => BodyPresent && MetaPresent && SchemaMatch && DllMatch && ShardedIntegrity && HighWaterMark != DateTime.MinValue;
            public bool CanDeltaAcrossDll => BodyPresent && MetaPresent && SchemaMatch && ShardedIntegrity && HighWaterMark != DateTime.MinValue;
        }

        /// <summary>
        /// Inspect the on-disk cache (cheap — reads the small sidecar, not the body) to decide
        /// whether a warm start can do a bounded delta refresh or must full-rebuild.
        /// </summary>
        public OnDiskCacheValidation ValidateOnDiskCache()
        {
            return ValidateOnDiskCacheCore(verifyIntegrity: true);
        }

        internal OnDiskCacheValidation ValidateOnDiskCacheForDiagnostics()
        {
            return ValidateOnDiskCacheCore(verifyIntegrity: false);
        }

        private OnDiskCacheValidation ValidateOnDiskCacheCore(bool verifyIntegrity)
        {
            var v = new OnDiskCacheValidation();
            try
            {
                using (AcquireSnapshotMutex())
                {
                    EnsureInitialized();
                    v.CertifiedSlotPresent = TrySelectCertifiedSlot();
                    v.SlotGeneration = v.CertifiedSlotPresent ? (long?)ReadSlotGeneration(_certifiedSlotPath) : null;
                    bool hasManifest = !string.IsNullOrEmpty(_shardManifestPath) && File.Exists(_shardManifestPath);
                    v.ShardedIntegrity = !hasManifest;
                    if (hasManifest)
                    {
                        try { ReadAndValidateShardedSnapshot(verifyIntegrity); v.ShardedIntegrity = true; }
                        catch (Exception ex) { v.ShardedIntegrity = false; Logger.Warn("Invalid sharded cache: " + ex.Message); }
                    }
                    v.BodyPresent = hasManifest
                        ? v.ShardedIntegrity
                        : ((!string.IsNullOrEmpty(_indexPathGz) && File.Exists(_indexPathGz))
                           || (!string.IsNullOrEmpty(_indexPath) && File.Exists(_indexPath)));
                    string metaPath = _metaPath;
                    v.MetaPresent = !string.IsNullOrEmpty(metaPath) && File.Exists(metaPath);
                    Logger.Info(string.Format("[INDEX-CACHE-PATHS] validate: bodyPresent={0} metaPresent={1} gz={2} meta={3}", v.BodyPresent, v.MetaPresent, _indexPathGz, metaPath));
                    if (v.MetaPresent)
                    {
                        var meta = Newtonsoft.Json.JsonConvert.DeserializeObject<WarmIndexSnapshotMetadata>(File.ReadAllText(metaPath));
                        v.SchemaMatch = meta != null && meta.SchemaVersion == CurrentSchemaVersion;
                        string currentDll = WarmIndexSnapshot.ComputeWorkerDllSha256();
                        v.DllMatch = meta != null && string.Equals(meta.WorkerDllSha256, currentDll, StringComparison.OrdinalIgnoreCase);
                        if (meta != null && !string.IsNullOrEmpty(meta.HighWaterMarkUtc)
                            && DateTime.TryParse(meta.HighWaterMarkUtc, null, System.Globalization.DateTimeStyles.RoundtripKind, out var hwm))
                        {
                            v.HighWaterMark = hwm;
                        }
                    }
                    v.RejectionReason = GetValidationRejectionReason(v);
                }
            }
            catch (Exception ex) { Logger.Warn("ValidateOnDiskCache failed (treating as full-rebuild): " + ex.Message); }
            return v;
        }

        private static string GetValidationRejectionReason(OnDiskCacheValidation validation)
        {
            if (validation.CanDelta) return "delta-eligible";
            if (!validation.BodyPresent) return "missing-body";
            if (!validation.MetaPresent) return "missing-meta";
            if (!validation.ShardedIntegrity) return "sharded-integrity-failure";
            if (!validation.SchemaMatch) return "schema-mismatch";
            if (validation.HighWaterMark == DateTime.MinValue) return "missing-high-water-mark";
            if (!validation.DllMatch) return "worker-dll-mismatch";
            return "unknown";
        }

        internal Newtonsoft.Json.Linq.JObject BuildCacheValidationDiagnostic(bool verifyIntegrity = false)
        {
            var validation = verifyIntegrity ? ValidateOnDiskCache() : ValidateOnDiskCacheForDiagnostics();
            return new Newtonsoft.Json.Linq.JObject
            {
                ["bodyPresent"] = validation.BodyPresent,
                ["metaPresent"] = validation.MetaPresent,
                ["schemaMatch"] = validation.SchemaMatch,
                ["dllMatch"] = validation.DllMatch,
                ["shardedIntegrity"] = validation.ShardedIntegrity,
                ["canDelta"] = validation.CanDelta,
                ["canDeltaAcrossDll"] = validation.CanDeltaAcrossDll,
                ["rejectionReason"] = validation.RejectionReason ?? "unknown",
                ["slotGeneration"] = validation.SlotGeneration.HasValue
                    ? (Newtonsoft.Json.Linq.JToken)validation.SlotGeneration.Value
                    : Newtonsoft.Json.Linq.JValue.CreateNull(),
                ["highWaterMark"] = validation.HighWaterMark == DateTime.MinValue
                    ? Newtonsoft.Json.Linq.JValue.CreateNull()
                    : (Newtonsoft.Json.Linq.JToken)validation.HighWaterMark.ToUniversalTime().ToString("o")
            };
        }

        // Plan 003: small sidecar recording that the shard directory is a complete,
        // trustworthy sharded snapshot (as opposed to a legacy single-file body).
        // Written only after a flush round that wrote EVERY shard it attempted
        // successfully — never on a partial round — so its mere presence means
        // "load from shards", same certification spirit as WriteMetaSidecar.
        private sealed class ShardManifest
        {
            public int ShardCount { get; set; }
            public int SchemaVersion { get; set; }
            public int ObjectCount { get; set; }
            public string CapturedAtUtc { get; set; }
            // Optional for compatibility with manifests written before integrity
            // hashes were introduced. New manifests certify every shard's bytes.
            public Dictionary<int, string> ShardHashes { get; set; }
        }

        private bool WriteShardManifest(int objectCount)
        {
            string manifestPath = _shardManifestPath;
            if (string.IsNullOrEmpty(manifestPath)) return false;
            string tmp = manifestPath + ".tmp-" + Guid.NewGuid().ToString("N");
            try
            {
                var manifest = new ShardManifest
                {
                    ShardCount = ShardCount,
                    SchemaVersion = CurrentSchemaVersion,
                    ObjectCount = objectCount,
                    CapturedAtUtc = DateTime.UtcNow.ToString("o"),
                    ShardHashes = Enumerable.Range(0, ShardCount).ToDictionary(id => id, id => GetFileSha256(ShardFilePath(id)))
                };
                string dir = Path.GetDirectoryName(manifestPath);
                if (!Directory.Exists(dir)) Directory.CreateDirectory(dir);
                File.WriteAllText(tmp, Newtonsoft.Json.JsonConvert.SerializeObject(manifest), new UTF8Encoding(false));
                if (File.Exists(manifestPath)) File.Replace(tmp, manifestPath, null);
                else File.Move(tmp, manifestPath);
                return true;
            }
            catch (Exception ex) { Logger.Warn("WriteShardManifest failed: " + ex.Message); return false; }
            finally { try { if (File.Exists(tmp)) File.Delete(tmp); } catch { } }
        }

        // Plan 003 (sharded flush): only shards dirtied since the last successful flush
        // are (re)serialized — clean shards are left untouched on disk, so cost scales
        // with dirty-entry count rather than total index size. Each dirty shard id is
        // popped from _dirtyShards BEFORE its content is read/written, so any mutation
        // landing concurrently (even mid-write) re-marks the shard dirty for the next
        // round instead of being silently dropped by an end-of-round clear.
        private void FlushVersionedSlot(SearchIndex snapshot, List<int> idsToWrite, long generation, bool preservePreviousMeta)
        {
            string slots = _snapshotSlotsPath;
            if (string.IsNullOrEmpty(slots)) throw new InvalidOperationException("Index snapshot path is not initialized.");
            using (AcquireSnapshotMutex())
            {
                string expectedSlot = _certifiedSlotPath;
                string currentSlot = ReadCertifiedSlotPath();
                if (!string.IsNullOrEmpty(expectedSlot)
                    && !string.Equals(Path.GetFullPath(expectedSlot), Path.GetFullPath(currentSlot ?? string.Empty), StringComparison.OrdinalIgnoreCase))
                    throw new StaleSnapshotPublicationException("certified slot changed while this Worker held an older snapshot");

                long nextGeneration = Math.Max(ReadSlotGeneration(currentSlot) + 1, generation);
                string slotName = "generation-" + nextGeneration + "-" + Guid.NewGuid().ToString("N");
                string tempSlot = Path.Combine(slots, ".rebuild-" + Guid.NewGuid().ToString("N"));
                string finalSlot = Path.Combine(slots, slotName);
                try
                {
                    Directory.CreateDirectory(slots);
                    Directory.CreateDirectory(tempSlot);
                    var sourceDir = currentSlot ?? _certifiedSlotPath;
                    if (sourceDir == null && File.Exists(_shardManifestPath)) sourceDir = _shardDirPath;
                // Issue #345: only dirty shards are serialized, so only dirty shards are
                // bucketed. This used to build a dictionary per shard over the whole
                // snapshot and then discard every clean one - so a one-object change
                // paid O(total objects) in dictionary inserts and allocations before
                // writing a single byte. The entry -> shard mapping is the same work
                // either way; what is removed is the per-shard bucketing of content
                // that is never read.
                var dirtySet = new HashSet<int>(idsToWrite);
                var buckets = new Dictionary<int, Dictionary<string, SearchIndex.IndexEntry>>(dirtySet.Count);
                foreach (var kv in snapshot.Objects)
                {
                    int shardId = ShardOf(kv.Key);
                    if (!dirtySet.Contains(shardId)) continue;
                    if (!buckets.TryGetValue(shardId, out var bucket))
                        buckets[shardId] = bucket = new Dictionary<string, SearchIndex.IndexEntry>(StringComparer.OrdinalIgnoreCase);
                    bucket[kv.Key] = kv.Value;
                }

                var settings = new Newtonsoft.Json.JsonSerializerSettings {
                    NullValueHandling = Newtonsoft.Json.NullValueHandling.Ignore,
                    DefaultValueHandling = Newtonsoft.Json.DefaultValueHandling.Ignore,
                    Formatting = Newtonsoft.Json.Formatting.None
                };
                var serializer = Newtonsoft.Json.JsonSerializer.Create(settings);
                long reusedBytes = 0;
                int linkedShards = 0;
                int copiedShards = 0;
                foreach (int id in Enumerable.Range(0, ShardCount))
                {
                    string destination = Path.Combine(tempSlot, string.Format("shard_{0:00}.json.gz", id));
                    string previous = sourceDir == null ? null : Path.Combine(sourceDir, string.Format("shard_{0:00}.json.gz", id));
                    if (!dirtySet.Contains(id) && previous != null && File.Exists(previous))
                    {
                        // Issue #345: reuse the previous generation's bytes instead of
                        // copying them. A hard link records the reference in the
                        // filesystem, so an unchanged shard costs no data copy and no
                        // extra disk - which is the "immutable shard reference" the
                        // design discussion asks for, expressed without changing the
                        // on-disk format at all.
                        //
                        // Safe because a shard is never modified in place: it is always
                        // written with File.Create into a fresh temp directory, so the
                        // two generations share an inode but only ever read it. The
                        // generation sweep below deletes one link per shard and the
                        // survivor keeps the data alive.
                        //
                        // Any failure - cross-volume, filesystem without links, a
                        // sharing violation - falls back to a copy, so this can only
                        // ever be slower than before, never incorrect.
                        if (TryLinkOrCopy(previous, destination, out long bytes, out bool linked))
                        {
                            reusedBytes += bytes;
                            if (linked) linkedShards++; else copiedShards++;
                            _shardReuseBytes.AddOrUpdate(id, bytes, (k, v) => v + bytes);
                            _shardLinkCounts.AddOrUpdate(id, linked ? 1 : 0, (k, v) => v + (linked ? 1 : 0));
                            continue;
                        }
                    }
                    if (!buckets.TryGetValue(id, out var bucket))
                        bucket = new Dictionary<string, SearchIndex.IndexEntry>(StringComparer.OrdinalIgnoreCase);
                    using (var fs = File.Create(destination))
                    using (var gz = new GZipStream(fs, CompressionLevel.Fastest))
                    using (var writer = new StreamWriter(gz, new UTF8Encoding(false)))
                    using (var jsonWriter = new Newtonsoft.Json.JsonTextWriter(writer))
                        serializer.Serialize(jsonWriter, bucket);
                    if (dirtySet.Contains(id)) _shardWriteCounts.AddOrUpdate(id, 1, (k, v) => v + 1);
                }

                // Issue #345: reuse the previous generation's manifest hashes for the
                // shards that were reused. Their bytes are identical - that is the
                // premise of the reuse - so re-reading and SHA-256-ing every shard to
                // rediscover a known value was the largest remaining cost, and it grew
                // with total index size on every publication.
                WriteShardManifestAt(tempSlot, snapshot.Objects.Count,
                    sourceDir, dirtySet);
                System.Threading.Volatile.Write(ref _lastPublicationShardsWritten, dirtySet.Count);
                System.Threading.Volatile.Write(ref _lastPublicationShardsReused, linkedShards + copiedShards);
                if (reusedBytes > 0 || linkedShards > 0 || copiedShards > 0)
                {
                    Logger.Info($"[SNAPSHOT] generation {nextGeneration}: wrote {dirtySet.Count}/{ShardCount} shards, "
                        + $"reused {reusedBytes} bytes ({linkedShards} linked, {copiedShards} copied).");
                }
                // The previous sidecar is a conservative lower bound for every new
                // generation: the body contains the mutation, while GetKeys(previousHwm)
                // will replay anything observed after that baseline on the next open.
                // Never discard the last usable delta baseline merely because this flush
                // was triggered by an ordinary watcher/enrichment mutation.
                if (preservePreviousMeta && sourceDir != null)
                {
                    string previousMeta = Path.Combine(sourceDir, "meta.json");
                    if (File.Exists(previousMeta))
                        File.Copy(previousMeta, Path.Combine(tempSlot, "meta.json"));
                }
                Directory.Move(tempSlot, finalSlot);
                string pointerTemp = _snapshotPointerPath + ".tmp-" + Guid.NewGuid().ToString("N");
                try
                {
                    File.WriteAllText(pointerTemp, Newtonsoft.Json.JsonConvert.SerializeObject(new SnapshotPointer { Generation = slotName, Slot = slotName }), new UTF8Encoding(false));
                    if (File.Exists(_snapshotPointerPath)) File.Replace(pointerTemp, _snapshotPointerPath, null);
                    else File.Move(pointerTemp, _snapshotPointerPath);
                }
                finally { try { if (File.Exists(pointerTemp)) File.Delete(pointerTemp); } catch { } }
                _certifiedSlotPath = finalSlot;
                try { if (File.Exists(_indexPathGz)) File.Delete(_indexPathGz); } catch { }
                try { if (File.Exists(_indexPath)) File.Delete(_indexPath); } catch { }
                try
                {
                    foreach (var directory in Directory.GetDirectories(slots))
                        if (!string.Equals(Path.GetFullPath(directory), Path.GetFullPath(finalSlot), StringComparison.OrdinalIgnoreCase))
                            Directory.Delete(directory, true);
                }
                catch (Exception cleanup) { Logger.Warn("Snapshot slot cleanup deferred: " + cleanup.Message); }
                }
                finally { try { if (Directory.Exists(tempSlot)) Directory.Delete(tempSlot, true); } catch { } }
            }
        }

        private sealed class StaleSnapshotPublicationException : IOException
        {
            internal StaleSnapshotPublicationException(string message) : base(message) { }
        }

        /// <summary>
        /// Creates a hard link. Returns false rather than throwing for the ordinary
        /// "this volume/filesystem cannot do that" case, so the caller can copy instead;
        /// genuine faults still surface as exceptions.
        /// </summary>
        [System.Runtime.InteropServices.DllImport("kernel32.dll", CharSet = System.Runtime.InteropServices.CharSet.Unicode, SetLastError = true)]
        private static extern bool CreateHardLinkW(string lpFileName, string lpExistingFileName, IntPtr lpSecurityAttributes);

        private static bool CreateHardLinkNative(string destination, string source)
        {
            // The platform can decline a link for reasons that have nothing to do with
            // whether links are supported here - a momentarily locked source, an indexer
            // or scanner holding a handle - and CreateHardLinkW reports those the same way
            // it reports an unsupported filesystem. One short retry separates "not right
            // now" from "not here at all", so a transient refusal does not silently
            // degrade every publication to a full copy.
            for (int attempt = 0; attempt < 2; attempt++)
            {
                try
                {
                    if (CreateHardLinkW(destination, source, IntPtr.Zero)) return true;
                    // A destination that already exists means a previous attempt landed.
                    if (File.Exists(destination)) return true;
                }
                catch (DllNotFoundException) { return false; }
                catch (EntryPointNotFoundException) { return false; }
                catch { /* transient handle contention; retry once */ }

                if (attempt == 0) System.Threading.Thread.Sleep(15);
            }
            return false;
        }

        /// <summary>
        /// Links <paramref name="source"/> to <paramref name="destination"/>, falling
        /// back to a copy. Returns false only when the destination could not be produced
        /// at all, which is the signal to serialize the shard from the snapshot.
        /// </summary>
        private static bool TryLinkOrCopy(string source, string destination, out long bytes, out bool linked)
        {
            bytes = 0;
            linked = false;
            try { bytes = new FileInfo(source).Length; } catch { bytes = 0; }

            try
            {
                // .NET Framework 4.8 has no File.CreateHardLink (that arrived in .NET 6),
                // so this is the platform call underneath it. It fails cleanly on
                // volumes or filesystems that cannot support links, which is the signal
                // to copy instead.
                if (CreateHardLinkNative(destination, source))
                {
                    linked = true;
                    return true;
                }
            }
            catch (Exception linkFailure)
            {
                Logger.Debug("[SNAPSHOT] hard link unavailable, copying instead: " + linkFailure.Message);
            }

            try
            {
                File.Copy(source, destination);
                return true;
            }
            catch (Exception copyFailure)
            {
                Logger.Warn("[SNAPSHOT] could not reuse shard " + Path.GetFileName(source)
                    + ": " + copyFailure.Message);
                return false;
            }
        }

        /// <summary>
        /// Writes the generation manifest.
        ///
        /// <para>
        /// Issue #345. This used to SHA-256 every shard on every publication. For the
        /// shards that were reused byte-for-byte that value is already known - it is in
        /// the previous generation's manifest - so it is carried forward instead of being
        /// recomputed. The manifest format is unchanged, so older readers and older
        /// generations keep loading; this is not a format migration.
        /// </para>
        /// </summary>
        /// <param name="directory">The generation being published.</param>
        /// <param name="objectCount">Object count for the manifest.</param>
        /// <param name="previousDirectory">
        /// The generation the reused shards came from, or null when there is none.
        /// </param>
        /// <param name="rewrittenShards">Shards whose bytes were produced in this publication.</param>
        private void WriteShardManifestAt(string directory, int objectCount,
            string previousDirectory = null, ISet<int> rewrittenShards = null)
        {
            // Only trust a carried-forward hash when the previous manifest actually
            // recorded one for that shard. A missing or unreadable entry falls back to
            // hashing, because a manifest that claims a hash it cannot substantiate is
            // worse than a slower publication.
            Dictionary<int, string> previousHashes = null;
            if (!string.IsNullOrEmpty(previousDirectory))
            {
                try
                {
                    string previousManifest = Path.Combine(previousDirectory, "manifest.json");
                    if (File.Exists(previousManifest))
                    {
                        var parsed = Newtonsoft.Json.JsonConvert.DeserializeObject<ShardManifest>(
                            File.ReadAllText(previousManifest, Encoding.UTF8));
                        if (parsed?.ShardHashes != null && parsed.ShardHashes.Count > 0)
                            previousHashes = new Dictionary<int, string>(parsed.ShardHashes);
                    }
                }
                catch (Exception ex)
                {
                    Logger.Debug("[SNAPSHOT] previous manifest unreadable; hashing all shards: " + ex.Message);
                }
            }

            var hashes = new Dictionary<int, string>();
            int carriedForward = 0;
            foreach (int id in Enumerable.Range(0, ShardCount))
            {
                if (rewrittenShards != null && !rewrittenShards.Contains(id)
                    && previousHashes != null
                    && previousHashes.TryGetValue(id, out string known)
                    && !string.IsNullOrWhiteSpace(known))
                {
                    hashes[id] = known;
                    carriedForward++;
                    continue;
                }
                hashes[id] = GetFileSha256(Path.Combine(directory, string.Format("shard_{0:00}.json.gz", id)));
            }

            var manifest = new ShardManifest
            {
                ShardCount = ShardCount,
                SchemaVersion = CurrentSchemaVersion,
                ObjectCount = objectCount,
                CapturedAtUtc = DateTime.UtcNow.ToString("o"),
                ShardHashes = hashes
            };
            File.WriteAllText(Path.Combine(directory, "manifest.json"), Newtonsoft.Json.JsonConvert.SerializeObject(manifest), new UTF8Encoding(false));

            if (carriedForward > 0)
                _shardHashCarryForward.AddOrUpdate(carriedForward, 1, (k, v) => v + 1);
        }

        // Returns true only after publishing the captured generation. Failures retain
        // dirty shards for retry and return false; they never certify the old bytes.
        private bool FlushToDisk()
        {
            if (_savingInProgress) return false;

            SearchIndex snapshot = null;
            lock (_lock)
            {
                if (_savingInProgress) return false;
                if (_index == null) return false;

                _savingInProgress = true;
                // ELITE: Snapshot the index to serialize it OUTSIDE the lock.
                // ConcurrentDictionary iteration is thread-safe and provides a consistent snapshot view.
                snapshot = _index;
            }

            // Capture the generation BEFORE enumeration begins: every mutation that
            // happened-before this read is visible to the serializer below, so on
            // success the on-disk body provably contains generation `gen`.
            long gen = System.Threading.Interlocked.Read(ref _dirtyGeneration);

            var idsToWrite = new List<int>();
            foreach (var id in _dirtyShards.Keys.ToArray())
                if (_dirtyShards.TryRemove(id, out _)) idsToWrite.Add(id);

            try
            {
                // Every promotion carries the previous sidecar when one exists. Its
                // high-water mark is an older, conservative lower bound, so the next
                // warm start replays GetKeys(hwm) instead of falling back to a full walk.
                FlushVersionedSlot(snapshot, idsToWrite, gen, preservePreviousMeta: true);
                System.Threading.Interlocked.Exchange(ref _consecutiveFlushFailures, 0);
                _lastFlushSuccessUtc = DateTime.UtcNow;
                _lastFlushErrorMessage = null;
                long published;
                while ((published = System.Threading.Interlocked.Read(ref _flushedGeneration)) < gen
                    && System.Threading.Interlocked.CompareExchange(ref _flushedGeneration, gen, published) != published) { }
                System.Threading.Interlocked.Increment(ref _flushWriteCount);
                return true;
            }
            catch (StaleSnapshotPublicationException ex) {
                // Another Worker published a newer certified slot after this
                // instance loaded its snapshot. Keep the dirty shards for a rebase
                // instead of reporting a disk failure or allowing a stale body to
                // replace the newer generation.
                foreach (var id in idsToWrite) _dirtyShards[id] = 1;
                Logger.Warn("[INDEX-CACHE] publication skipped: " + ex.Message);
                return false;
            }
            catch (Exception ex) {
                // Includes failed certified-pointer publication: the old generation is
                // still current, so every popped shard must be retried with its new bytes.
                foreach (var id in idsToWrite) _dirtyShards[id] = 1;
                int n = System.Threading.Interlocked.Increment(ref _consecutiveFlushFailures);
                _lastFlushErrorMessage = ex.Message;
                Logger.Error($"Flush Error (consecutive={n}): {ex.Message}");
                return false;
            }
            finally {
                _savingInProgress = false;
                _lastFlushTime = DateTime.Now;
            }
        }

        private string GetFileSha256(string path)
        {
            using (var sha = System.Security.Cryptography.SHA256.Create())
            using (var stream = File.OpenRead(path))
                return BitConverter.ToString(sha.ComputeHash(stream)).Replace("-", "");
        }

        // v2.6.8: defensive reads for KBObject SDK accessors that can throw on
        // partially-loaded objects. Callers want a sentinel ("unknown") rather than
        // a crashed indexer.
        private static DateTime SafeReadDate(Func<DateTime> read)
        {
            try { return SdkTimestampNormalizer.NormalizeUtc(read()); } catch { return DateTime.MinValue; }
        }

        // SourceSearchService already paid the SDK read for this complete primary source.
        // Promote it into the existing index snapshot so a later worker process can
        // answer the same literal search without reopening every candidate source.
        // The old fixed 8 MiB aggregate cap made the index snapshot the bottleneck even
        // after the persistent source store had become complete. Keep a conservative cap
        // while backfill is incomplete, then lift it to a bounded large-KB budget once
        // the resumable store certifies coverage (`complete` or `completeWithFailures`:
        // the objects it lists as unreadable fail the same SDK read a search would pay).
        private const int PersistedFullSourceMaxChars = 2 * 1024 * 1024;
        private const long PersistedFullSourceBudgetChars = 8L * 1024 * 1024;
        private const long CertifiedFullSourceBudgetChars = 256L * 1024 * 1024;

        // Issue #364. Running total of promoted FullSource characters.
        //
        // The budget check used to sum `FullSource.Length` over every indexed object on
        // every promotion. Promoting S sources therefore cost O(S x N) character-length
        // reads across the index - quadratic while populating a cold KB, and paid even
        // when far below either budget. This keeps the total so the check is O(1).
        //
        // Reconciled with one pass wherever the index object itself is swapped (load,
        // restore, replace, checkpoint), which is already O(N), and kept in step at every
        // point that adds, replaces or clears a FullSource. A promotion claims its share of
        // the budget with one atomic compare-exchange on the total
        // (TryReserveFullSourceChars). The lock around a promotion belongs to a single
        // entry, so it cannot keep promotions of different entries from reading the same
        // total; a check followed by a separate add let all of them pass the check and
        // overshoot the budget.
        private long _fullSourceChars;
        private long _fullSourceBudgetVisits;

        /// <summary>Promoted FullSource characters currently accounted for.</summary>
        internal long FullSourceChars => Interlocked.Read(ref _fullSourceChars);

        /// <summary>
        /// Index entries walked to compute <see cref="FullSourceChars"/>. An in-process
        /// counter alone cannot catch a full-index sum reintroduced at the budget check,
        /// so this counts the one place such a sum is allowed to happen.
        /// </summary>
        internal long FullSourceBudgetVisits => Interlocked.Read(ref _fullSourceBudgetVisits);

        /// <summary>
        /// Recomputes the running total from the index. Called once per index swap, where
        /// a full pass is already the cost of the operation.
        /// </summary>
        private void ReconcileFullSourceChars(SearchIndex index)
        {
            long total = 0;
            if (index?.Objects != null)
            {
                foreach (var candidate in index.Objects.Values)
                {
                    Interlocked.Increment(ref _fullSourceBudgetVisits);
                    if (candidate?.FullSource != null) total += candidate.FullSource.Length;
                }
            }
            Interlocked.Exchange(ref _fullSourceChars, total);
        }

        /// <summary>Applies a delta to the promoted-character total.</summary>
        private void AddFullSourceChars(long chars) => Interlocked.Add(ref _fullSourceChars, chars);

        /// <summary>
        /// Test seam, null in production: runs after a reservation has been found to fit
        /// and before it is committed, which is exactly where two promotions of different
        /// entries can both be holding the same total.
        /// </summary>
        internal Action BeforeFullSourceCommit { get; set; }

        /// <summary>
        /// Claims <paramref name="chars"/> of <paramref name="budget"/> as one atomic step
        /// on the running total, or returns false when they do not fit. The check and the
        /// add must not be separate steps: the lock a promotion holds is its own entry's,
        /// so promotions of different entries run the check at the same time and, with a
        /// separate add, each of them sees room that another has already taken. Every other
        /// writer of the total is an Interlocked operation too, so a lost compare-exchange
        /// only means the total moved: read it again and decide again.
        /// </summary>
        private bool TryReserveFullSourceChars(long chars, long budget)
        {
            while (true)
            {
                long observed = FullSourceChars;
                if (observed + chars > budget) return false;
                BeforeFullSourceCommit?.Invoke();
                if (Interlocked.CompareExchange(ref _fullSourceChars, observed + chars, observed) == observed) return true;
            }
        }

        // issue #372: the Worker is a 32-bit process, so the character budget alone does not keep it
        // clear of its address space (256 Mi chars is about 512 MiB before indexes and caches). Past
        // this much private memory a source stays in the persistent source store only.
        internal const long PromotionPrivateBytesCeiling = 1400L * 1024 * 1024;

        internal Func<long> PrivateBytesProbe { get; set; } = () =>
        {
            using (var process = System.Diagnostics.Process.GetCurrentProcess()) return process.PrivateMemorySize64;
        };

        /// <param name="readFromSdk">
        /// True only when the caller read <paramref name="source"/> from the SDK in this
        /// operation. Text from the index, the durable store or the part cache carries no
        /// proof that it matches the entry's LastUpdate, so it is promoted in memory but
        /// never written to the durable store stamped with that timestamp (that would
        /// certify possibly stale text as fresh across restarts).
        /// </param>
        internal bool PromoteSourceForSearch(SearchIndex.IndexEntry entry, string source, bool readFromSdk = false)
        {
            if (entry == null || source == null || source.Length > PersistedFullSourceMaxChars) return false;
            var index = TryGetLoadedIndex();
            if (index?.Objects == null) return false;

            string key = GetEntryStorageKeyStatic(entry);
            if (!index.Objects.TryGetValue(key, out var current) || current == null) return false;
            if (!string.IsNullOrEmpty(entry.Guid)
                && !string.Equals(current.Guid, entry.Guid, StringComparison.OrdinalIgnoreCase)) return false;

            if (readFromSdk && !string.IsNullOrEmpty(entry.Guid))
            {
                SourceStoreService.Instance.Put(
                    entry.Guid,
                    ObjectService.ResolveSearchPartName(current.Type),
                    source,
                    current.LastUpdate > DateTime.MinValue ? (DateTime?)current.LastUpdate : null,
                    null);
            }

            // An SDK-read source is already persisted above; only the in-memory copy is skipped.
            if (PrivateBytesProbe() > PromotionPrivateBytesCeiling) return false;

            // Issue #364: the budget reads a running total instead of re-summing every
            // indexed object's FullSource length. See ReconcileFullSourceChars.
            long sourceBudget = PersistedFullSourceBudgetChars;
            try
            {
                var backfill = SourceStoreBackfillService.Instance.GetState();
                if (backfill.IsComplete) sourceBudget = CertifiedFullSourceBudgetChars;
            }
            catch { }
            // This lock is the entry's own, so it only orders promotions of the same entry.
            // Promotions of different entries share nothing but the total, which is why the
            // budget is claimed with an atomic reservation on it rather than checked here
            // and added afterwards.
            lock (current)
            {
                if (current.FullSource != null) return false;
                // Resolved before reserving, so nothing between the reservation and the
                // write it accounts for can throw and leave characters claimed but unused.
                string part = ObjectService.ResolveSearchPartName(current.Type);
                if (!TryReserveFullSourceChars(source.Length, sourceBudget)) return false;
                current.FullSourcePart = part;
                current.FullSource = source;
            }

            // EnsureSourceTokenIndex creates this map before a literal source search;
            // if a caller used a non-literal regex, the next literal search rebuilds it
            // from the now-persisted FullSource field.
            if (index.SourceTokenIndex != null) AddSourceTokens(index.SourceTokenIndex, current);
            MarkSourceDirtyForKey(key);
            if (_initialized) ScheduleThrottledFlush();
            return true;
        }

        public void UpdateEntry(global::Artech.Architecture.Common.Objects.KBObject obj)
        {
            var index = GetIndex();
            // The watcher may observe an external move/rename while the lite walk is
            // running; do not reuse the hierarchy cached by the earlier SDK view.
            _hierarchyCache.TryRemove(obj.Guid, out _);
            var hierarchy = ResolveHierarchy(obj);

            KbEntityIdentity.ReadAll(obj, out string entityKey, out string entityTypeGuid, out int? entityId);
            var entry = new SearchIndex.IndexEntry
            {
                Guid = obj.Guid.ToString(),
                EntityKey = entityKey,
                EntityTypeGuid = entityTypeGuid,
                EntityId = entityId,
                Name = obj.Name,
                // Low-cardinality shared vocabulary (~dozens of types/modules, not
                // per-object uniques): intern at creation so 38k entries share one
                // instance each instead of 38k copies. Name/Guid/Description stay
                // plain — interning uniques would pin them forever with zero sharing.
                Type = SearchIndex.InternShared(obj.TypeDescriptor.Name),
                Description = obj.Description,
                Parent = SearchIndex.InternShared(hierarchy.ParentName),
                ParentPath = SearchIndex.InternShared(hierarchy.ParentPath),
                ParentFolderPath = SearchIndex.InternShared(ComposeParentFolderPath(hierarchy.ParentPath)),
                Path = SearchIndex.InternShared(hierarchy.Path),
                Module = SearchIndex.InternShared(hierarchy.ModuleName),
                LastUpdate = SafeReadDate(() => obj.LastUpdate),
                CreatedAt = SafeReadDate(() => obj.VersionDate),
                LastModifiedBy = SdkReflection.Safe(() => obj.UserName),
                // This entry IS being enriched (type/embedding synchronously here; edges async
                // via EnrichEdges). Mark it so the LIVE index entry reflects enriched state —
                // otherwise AnalyzeService re-reads IsEnriched=false and re-promotes on every
                // call (the enricher only flips the orphaned lite stub, not this replacement).
                IsEnriched = true
            };

            // Fase 1: advance the high-water-mark so incremental updates keep the
            // persisted delta baseline current.
            ObserveLastUpdate(entry.LastUpdate);

            long teStart = System.Diagnostics.Stopwatch.GetTimestamp();
            if (obj is global::Artech.Genexus.Common.Objects.Attribute attr)
            {
                entry.DataType = SearchIndex.InternShared(attr.Type.ToString());
                entry.Length = attr.Length;
                entry.Decimals = attr.Decimals;
                entry.IsFormula = attr.Formula != null;
                if (attr.Formula != null)
                {
                    try { entry.Formula = attr.Formula.ToString(); } catch { }
                }
            }
            else if (obj is global::Artech.Genexus.Common.Objects.Table tbl)
            {
                entry.RootTable = SearchIndex.InternShared(tbl.Name);
                try {
                    var children = new Newtonsoft.Json.Linq.JArray();
                    dynamic dStructure = ((dynamic)tbl).TableStructure;
                    if (dStructure != null && dStructure.Attributes != null) {
                        foreach (dynamic tableAttr in dStructure.Attributes) 
                            children.Add(VisualStructureMapper.MapAttribute(tableAttr));
                    }
                    entry.SourceSnippet = children.ToString(Newtonsoft.Json.Formatting.None);
                } catch { }
            }
            else if (obj is global::Artech.Genexus.Common.Objects.Transaction trn)
            {
                entry.RootTable = SearchIndex.InternShared(trn.Structure.Root.Name);
                try { entry.ParmRule = trn.Rules.Source.Split('\n').FirstOrDefault(l => l.Trim().StartsWith("parm(", StringComparison.OrdinalIgnoreCase)); } catch { }
            }
            else if (obj is global::Artech.Genexus.Common.Objects.SDT sdt)
            {
                try {
                    entry.SourceSnippet = StructureParser.SerializeToText(obj);
                    entry.Complexity = entry.SourceSnippet?.Split('\n').Length ?? 0;
                } catch (Exception ex) {
                    Logger.Error($"SDT index snippet failed for {obj.Name}: {ex.Message}");
                }
            }

            // Keep the primary textual part in the derived source index for every
            // object kind that exposes ISource, not only Procedure/DataProvider.
            // WebPanel/Transaction source searches can therefore avoid an SDK round
            // trip as well; virtual WebForm/layout scopes continue using their normal
            // projection path.
            if (entry.FullSource == null)
            {
                try
                {
                    entry.FullSourcePart = ObjectService.ResolveSearchPartName(entry.Type);
                    entry.FullSource = ObjectService.ReadPartSourceUncached(obj, entry.FullSourcePart.ToLowerInvariant());
                    // Issue #364: keep the promoted-character total in step.
                    if (entry.FullSource != null) AddFullSourceChars(entry.FullSource.Length);
                }
                catch { }
            }

            // Calculate Complexity for Procedures/DataProviders
            if (obj is global::Artech.Genexus.Common.Objects.Procedure || obj is global::Artech.Genexus.Common.Objects.DataProvider)
            {
                try {
                    if (entry.FullSource != null) {
                        string src = entry.FullSource;
                        entry.Complexity = src.Split('\n').Length;
                        // Source is already in hand here — extract code metrics for KB-wide
                        // analytics (genexus_analyze mode=code_metrics) at ~no extra cost.
                        entry.Metrics = GxMcp.Worker.Helpers.CodeMetricsExtractor.Extract(src);
                    }
                } catch { }
            }

            System.Threading.Interlocked.Add(ref _enrichTypeExtractTicks, System.Diagnostics.Stopwatch.GetTimestamp() - teStart);

            string key = GetEntryStorageKey(entry);

            SearchIndex.IndexEntry previousEntry = null;
            try { index.Objects.TryGetValue(key, out previousEntry); } catch { }
            if (previousEntry != null && index.ChildrenByParent != null
                && (!string.Equals(previousEntry.ParentPath, entry.ParentPath, StringComparison.OrdinalIgnoreCase)
                    || !string.Equals(previousEntry.Path, entry.Path, StringComparison.OrdinalIgnoreCase)
                    || !string.Equals(previousEntry.Module, entry.Module, StringComparison.OrdinalIgnoreCase)))
            {
                RemoveEntryFromParentIndex(index, previousEntry);
            }
            if (previousEntry != null)
            {
                // Secondary indexes are set-based, so replacing the primary entry must
                // first remove its old domain/name membership. Parent changes already
                // performed this removal above; repeating it is harmless and keeps the
                // same-key replacement path correct too.
                RemoveEntryFromSecondaryIndexes(index, previousEntry);
                if (index.GuidToKey != null
                    && !string.IsNullOrEmpty(previousEntry.Guid)
                    && !string.Equals(previousEntry.Guid, entry.Guid, StringComparison.OrdinalIgnoreCase)
                    && index.GuidToKey.TryGetValue(previousEntry.Guid, out var mappedKey)
                    && string.Equals(mappedKey, key, StringComparison.OrdinalIgnoreCase))
                {
                    index.GuidToKey.TryRemove(previousEntry.Guid, out _);
                }
                if (!string.IsNullOrWhiteSpace(previousEntry.EntityKey)
                    && !string.Equals(previousEntry.EntityKey.Trim(), entry.EntityKey?.Trim(), StringComparison.OrdinalIgnoreCase))
                {
                    RemoveEntityKeyMapping(index, previousEntry.EntityKey, key);
                }
            }
            if (index.SourceTokenIndex != null)
            {
                RemoveSourceTokens(index.SourceTokenIndex, previousEntry);
                AddSourceTokens(index.SourceTokenIndex, entry);
            }

            // Compute Embedding
            string semanticText = $"{entry.Name} {entry.Type} {entry.Description} {entry.RootTable} {entry.ParmRule}";
            long emStart = System.Diagnostics.Stopwatch.GetTimestamp();
            entry.Embedding = _vectorService.ComputeEmbedding(semanticText);
            System.Threading.Interlocked.Add(ref _enrichEmbeddingTicks, System.Diagnostics.Stopwatch.GetTimestamp() - emStart);

            // Fase 2: rename collapse. The Guid is stable across a rename but the Type:Name
            // storage key changes — without this the old key lingers as a duplicate/stale
            // entry. If this Guid was previously stored under a different key, drop the old one.
            if (index.GuidToKey != null && !string.IsNullOrEmpty(entry.Guid)
                && index.GuidToKey.TryGetValue(entry.Guid, out var oldKey)
                && !string.Equals(oldKey, key, StringComparison.OrdinalIgnoreCase))
            {
                if (index.Objects.TryRemove(oldKey, out var stale))
                {
                    if (_liteWalkActive)
                    {
                        _liteWalkRemovals[oldKey] = 1;
                        _liteWalkMutations.TryRemove(oldKey, out _);
                    }
                    if (index.ChildrenByParent != null) RemoveEntryFromParentIndex(index, stale);
                    else RemoveEntryFromSecondaryIndexes(index, stale);
                    RemoveSourceTokens(index.SourceTokenIndex, stale);
                    RemoveEntityKeyMapping(index, stale?.EntityKey, oldKey);
                    MarkShardDirty(oldKey); // the old key's shard lost an entry too
                }
            }

            // Atomic update using ConcurrentDictionary
            index.Objects.AddOrUpdate(key, entry, (k, existing) => entry);
            if (_liteWalkActive)
            {
                _liteWalkMutations[key] = 1;
                _liteWalkRemovals.TryRemove(key, out _);
            }
            TouchGraph(index);
            if (index.ChildrenByParent != null)
            {
                AddOrUpdateEntryInParentIndex(index, entry);
            }
            if (index.GuidToKey != null && !string.IsNullOrEmpty(entry.Guid))
            {
                index.GuidToKey[entry.Guid] = key;
            }
            SetEntityKeyMapping(index, entry.EntityKey, key);

            // ENRICHMENT: Dependencies (Calls/Tables/CalledBy) via GetReferences + textual scan,
            // fire-and-forget on the background STA dispatcher. NOTE: this populates the target's
            // OUTGOING edges (Calls) and adds the target to its callees' CalledBy lists — it does
            // NOT populate the target's own CalledBy (incoming/callers), which only fill in as the
            // CALLERS get enriched. So in lazy mode impact analysis (callers) correctly relies on
            // the live SDK cross-check rather than the index — see AnalyzeService.
            Guid objGuid = obj.Guid;
            var objKey = obj.Key;
            // Issue #594: one pending edge scan per storage key. A warm-start delta, the KB
            // watcher and an on-demand promote can all UpdateEntry the same object within
            // seconds, and each call used to append another full SDK edge scan
            // (GetReferences + every ISource part, seconds each on a large KB) to the
            // background queue. The job re-resolves the live entry/index when it runs, so
            // the replacement that landed last is the one enriched.
            QueueEdgeEnrichment(key, Program.EnqueueBackground, () => {
                    try {
                        var kb = _buildService.KbService?.GetKB();
                        if (kb == null) return;
                        // Issue #594: SdkGate covers ONLY the SDK reads (Get / GetReferences /
                        // part loads), which the background dispatcher must not interleave
                        // with other apartments. Regex/parse work and the index mutations
                        // run after the gate is released, so a slow scan never holds the
                        // SDK against a foreground command.
                        EdgeSdkSnapshot snapshot;
                        using (SdkGate.Enter())
                        {
                            var bgObj = kb.DesignModel.Objects.Get(objKey);
                            if (bgObj == null) bgObj = kb.DesignModel.Objects.Get(objGuid);
                            if (bgObj == null) return;
                            snapshot = CollectEdgeSdkSnapshot((global::Artech.Architecture.Common.Objects.KBObject)bgObj);
                        }
                        var liveIndex = TryGetLoadedIndex() ?? index;
                        SearchIndex.IndexEntry liveEntry = entry;
                        if (liveIndex.Objects != null && liveIndex.Objects.TryGetValue(key, out var current) && current != null)
                            liveEntry = current;
                        ApplyEdgeSnapshot(snapshot, liveEntry, liveIndex);
                    } catch (Exception ex) { Logger.Error("Background Indexing Error: " + ex.Message); }
                });

            MarkDirtyForKey(key);
            // Fire and forget save to disk (throttled — see ScheduleThrottledFlush)
            ScheduleThrottledFlush();
        }

        internal (string ParentName, string ParentPath, string Path, string ModuleName) ResolveHierarchyForIndex(global::Artech.Architecture.Common.Objects.KBObject obj)
            => ResolveHierarchy(obj);

        // The identity and location of one KB object as an index entry, for an export target the index does
        // not hold. Unlike UpdateEntry it writes nothing to the index and reads no source, so the dependency
        // lists (Calls, Tables) stay empty: an object outside the index is exported without its dependencies.
        internal SearchIndex.IndexEntry BuildLookupEntry(global::Artech.Architecture.Common.Objects.KBObject obj)
        {
            // As UpdateEntry does: a hierarchy cached before a move would place the object under its old folder.
            _hierarchyCache.TryRemove(obj.Guid, out _);
            var hierarchy = ResolveHierarchy(obj);
            KbEntityIdentity.ReadAll(obj, out string entityKey, out string entityTypeGuid, out int? entityId);
            var entry = new SearchIndex.IndexEntry
            {
                Guid = obj.Guid.ToString(),
                EntityKey = entityKey,
                EntityTypeGuid = entityTypeGuid,
                EntityId = entityId,
                Name = obj.Name,
                Type = obj.TypeDescriptor.Name,
                Parent = hierarchy.ParentName,
                ParentPath = hierarchy.ParentPath,
                ParentFolderPath = ComposeParentFolderPath(hierarchy.ParentPath),
                Path = hierarchy.Path,
                Module = hierarchy.ModuleName,
                LastUpdate = SafeReadDate(() => obj.LastUpdate)
            };
            if (obj is global::Artech.Genexus.Common.Objects.Table tbl) entry.RootTable = tbl.Name;
            else if (obj is global::Artech.Genexus.Common.Objects.Transaction trn) entry.RootTable = SdkReflection.Safe(() => trn.Structure.Root.Name);
            return entry;
        }


        // ── Copy-on-write edge lists ────────────────────────────────────────────
        // FlushToDisk serializes LIVE entries on a threadpool thread with no lock.
        // Mutating a published List<string> in place (Calls/Tables/CalledBy) raced
        // that serialization ("Collection was modified" flush failures / torn
        // snapshots). These helpers never mutate a published list: they replace the
        // property with a new list instance, so any reader/serializer holding the
        // old reference sees a stable snapshot. The per-entry lock only serializes
        // concurrent WRITERS against each other.
        internal static bool AddEdgeCow(
            SearchIndex.IndexEntry entry,
            Func<SearchIndex.IndexEntry, List<string>> get,
            Action<SearchIndex.IndexEntry, List<string>> set,
            string value)
        {
            if (entry == null || string.IsNullOrEmpty(value)) return false;
            // Memory weight: the same callee/table name repeats in hundreds of
            // callers' edge lists (one fresh instance per occurrence). The CLR
            // intern pool collapses each distinct name to a single shared instance;
            // the vocabulary is bounded by the KB's object names, so nothing
            // unbounded is pinned. Value-equality semantics below are unaffected.
            value = string.Intern(value);
            lock (entry)
            {
                var current = get(entry);
                // PERFORMANCE (perf-review): hub entries (popular Tables/SDTs referenced
                // by hundreds of procedures) made each duplicate-check a linear
                // List.Contains over a list holding thousands of names — and the check
                // runs once per referencing caller during enrichment, O(k²) per hub.
                // A per-entry companion HashSet (lazily built once the list passes a
                // small threshold; invalidated when the published list instance changes
                // or its count no longer matches) turns the duplicate check into O(1).
                // Issue #594: the companion set only exists for the three shared getter
                // delegates; a getter the table does not know (unit tests, future callers)
                // must fall back to the linear check instead of dereferencing a null table.
                // Before this guard the first edge past the threshold threw
                // NullReferenceException from `cache.Remove`, which surfaced as the
                // "[FR#3] Textual call scan failed" line on every object that touched a
                // hub with more than eight callers/callees on a large KB.
                var cache = SeenFor(get);
                HashSet<string> hashSet = null;
                if (cache != null && cache.TryGetValue(entry, out hashSet)
                    && (hashSet == null || hashSet.Count != (current?.Count ?? 0)))
                {
                    hashSet = null; // replaced/stale — rebuild below
                }
                if (cache != null && hashSet == null && current != null && current.Count > 8)
                {
                    hashSet = new HashSet<string>(current, StringComparer.OrdinalIgnoreCase);
                    cache.Remove(entry);
                    cache.Add(entry, hashSet);
                }
                if (current == null) current = new List<string>();
                if (hashSet != null)
                {
                    if (!hashSet.Add(value)) return false;
                }
                else if (current.Contains(value, StringComparer.OrdinalIgnoreCase)) return false;
                var next = new List<string>(current.Count + 1);
                next.AddRange(current);
                next.Add(value);
                set(entry, next);
                return true;
            }
        }

        // One companion-set table per edge kind (Calls/Tables/CalledBy), keyed by the
        // getter delegate identity so AddEdgeCow can find its cache without touching
        // the entry model. Unknown getters return null → falls back to List.Contains.
        private static readonly System.Runtime.CompilerServices.ConditionalWeakTable<SearchIndex.IndexEntry, HashSet<string>> _callsSeen = new();
        private static readonly System.Runtime.CompilerServices.ConditionalWeakTable<SearchIndex.IndexEntry, HashSet<string>> _tablesSeen = new();
        private static readonly System.Runtime.CompilerServices.ConditionalWeakTable<SearchIndex.IndexEntry, HashSet<string>> _calledBySeen = new();
        private static readonly Func<SearchIndex.IndexEntry, List<string>> GetCallsFn = x => x.Calls;
        private static readonly Func<SearchIndex.IndexEntry, List<string>> GetTablesFn = x => x.Tables;
        private static readonly Func<SearchIndex.IndexEntry, List<string>> GetCalledByFn = x => x.CalledBy;
        private static readonly Action<SearchIndex.IndexEntry, List<string>> SetCallsFn = (x, l) => x.Calls = l;
        private static readonly Action<SearchIndex.IndexEntry, List<string>> SetTablesFn = (x, l) => x.Tables = l;
        private static readonly Action<SearchIndex.IndexEntry, List<string>> SetCalledByFn = (x, l) => x.CalledBy = l;

        private static System.Runtime.CompilerServices.ConditionalWeakTable<SearchIndex.IndexEntry, HashSet<string>> SeenFor(
            Func<SearchIndex.IndexEntry, List<string>> get)
        {
            if (ReferenceEquals(get, GetCallsFn)) return _callsSeen;
            if (ReferenceEquals(get, GetTablesFn)) return _tablesSeen;
            if (ReferenceEquals(get, GetCalledByFn)) return _calledBySeen;
            return null;
        }

        // Issue #594: the wrappers must hand AddEdgeCow the SAME getter instances SeenFor
        // compares against. Each `x => x.Calls` written inline is a distinct cached delegate,
        // so the lookup never matched and the companion-set fast path was both dead and —
        // past the threshold — a guaranteed null dereference.
        internal static bool AddCallCow(SearchIndex.IndexEntry e, string name)
            => AddEdgeCow(e, GetCallsFn, SetCallsFn, name);
        internal static bool AddTableCow(SearchIndex.IndexEntry e, string name)
            => AddEdgeCow(e, GetTablesFn, SetTablesFn, name);
        internal static bool AddCalledByCow(SearchIndex.IndexEntry e, string name)
            => AddEdgeCow(e, GetCalledByFn, SetCalledByFn, name);

        // Issue #594: storage keys with an edge scan already queued on the background
        // dispatcher (see UpdateEntry). Removed when the job starts, so a later change to
        // the same object queues a fresh scan.
        private readonly System.Collections.Concurrent.ConcurrentDictionary<string, byte> _pendingEdgeEnrichment =
            new System.Collections.Concurrent.ConcurrentDictionary<string, byte>(StringComparer.OrdinalIgnoreCase);

        /// <summary>
        /// Queues <paramref name="job"/> through <paramref name="enqueue"/> unless a scan for
        /// <paramref name="key"/> is already pending. The pending mark is cleared when the
        /// job starts, so a later change to the same object queues a fresh scan.
        /// </summary>
        internal bool QueueEdgeEnrichment(string key, Action<Action> enqueue, Action job)
        {
            if (!_pendingEdgeEnrichment.TryAdd(key, 1)) return false;
            enqueue(() =>
            {
                _pendingEdgeEnrichment.TryRemove(key, out _);
                job();
            });
            return true;
        }

        internal int PendingEdgeEnrichmentCount => _pendingEdgeEnrichment.Count;

        // Plain-data copy of everything the edge scan needs from the SDK, so the SDK is
        // only touched inside SdkGate (CollectEdgeSdkSnapshot) and the rest of the work
        // (ApplyEdgeSnapshot) runs outside it.
        internal sealed class EdgeSdkSnapshot
        {
            public readonly List<EdgeReference> References = new List<EdgeReference>();
            public List<string> SourceParts; // null when the textual scan was skipped
        }

        internal struct EdgeReference
        {
            public string TargetName;
            public string TargetType;
            public string TargetGuid;
        }

        // Dependency enrichment (extracted so the call path is readable): read the SDK
        // reference graph and the ISource texts of the object. MUST run inside SdkGate.
        private EdgeSdkSnapshot CollectEdgeSdkSnapshot(global::Artech.Architecture.Common.Objects.KBObject bgObj)
        {
            long rsStart = System.Diagnostics.Stopwatch.GetTimestamp();
            var snapshot = new EdgeSdkSnapshot();
            var references = ((dynamic)bgObj).GetReferences();
            if (references != null)
            {
                foreach (dynamic reference in references)
                {
                    try
                    {
                        dynamic targetKey = reference.To;
                        if (targetKey == null) continue;
                        string targetName = targetKey.Name;
                        if (string.IsNullOrEmpty(targetName)) {
                            string keyStr = targetKey.ToString();
                            int colon = keyStr.IndexOf(':');
                            if (colon >= 0 && colon < keyStr.Length - 1)
                                targetName = keyStr.Substring(colon + 1);
                            else
                                targetName = keyStr;
                        }
                        if (string.IsNullOrEmpty(targetName)) continue;

                        string targetType = targetKey.TypeDescriptor.Name;
                        string targetGuid = null;
                        try { object g = targetKey.Guid; if (g != null) targetGuid = g.ToString(); } catch { /* key shape without Guid */ }
                        snapshot.References.Add(new EdgeReference { TargetName = targetName, TargetType = targetType, TargetGuid = targetGuid });
                    } catch { }
                }
            }
            System.Threading.Interlocked.Add(ref _enrichRefScanTicks, System.Diagnostics.Stopwatch.GetTimestamp() - rsStart);

            // FR#3: the textual scan needs the ISource texts. Skip the SDK part loads
            // entirely once the breaker is tripped (RunTextualCallScan would discard them).
            if (!TextualScanTripped)
            {
                var budget = System.Diagnostics.Stopwatch.StartNew();
                snapshot.SourceParts = ReadTextualSourceParts(bgObj, () => budget.Elapsed > TextualScanBudget);
            }
            return snapshot;
        }

        // Runs OUTSIDE SdkGate: populate this entry's Calls/Tables and the inverted CalledBy
        // edges from the snapshot, then the FR#3 textual call-site scan.
        internal void ApplyEdgeSnapshot(EdgeSdkSnapshot snapshot, SearchIndex.IndexEntry entry, SearchIndex index)
        {
            bool changed = false;
            string entryKey = GetEntryStorageKey(entry);
            foreach (var reference in snapshot.References)
            {
                try
                {
                    string targetName = reference.TargetName;
                    string targetType = reference.TargetType;
                    if (targetType == "Attribute" || targetType == "Table") {
                        if (AddTableCow(entry, targetName))
                        {
                            changed = true;
                            AddReferencedByTarget(index, targetName, entryKey);
                        }
                    } else {
                        if (AddCallCow(entry, targetName))
                        {
                            changed = true;
                            AddReferencedByTarget(index, targetName, entryKey);
                        }
                    }

                    // Inverted Index (CalledBy) - copy-on-write, see AddEdgeCow.
                    // E4: resolve the target's REAL storage key instead of assuming the bare
                    // "Type:Name" shape - GetEntryStorageKey scopes Folder/Module keys with
                    // their path (Type:Path), so a direct lookup silently missed those
                    // targets and their CalledBy edges were dropped.
                    string targetIndexKey = ResolveTargetStorageKey(index, targetType, targetName, reference.TargetGuid);
                    if (!string.IsNullOrEmpty(targetIndexKey)
                        && index.Objects.TryGetValue(targetIndexKey, out var targetEntry)) {
                        if (AddCalledByCow(targetEntry, entry.Name)) { changed = true; MarkShardDirty(targetIndexKey); }
                    }
                } catch (Exception ex) {
                    Logger.Debug("[Index] edge " + entry.Name + " -> " + reference.TargetName + " skipped: " + ex.Message);
                }
            }

            // FR#3 (friction-report 2026-05-14): GetReferences misses call sites in Event Start
            // blocks on some KB shapes. Augment with a textual scan over Source/Events/Rules:
            // any identifier that already exists as a non-Attribute object in the index is
            // treated as a call. The hard "must exist in index" filter eliminates false
            // positives from keywords / language built-ins.
            // Issue #594: the scan runs behind a failure breaker and a time budget
            // (RunTextualCallScan).
            if (snapshot.SourceParts != null)
            {
                long tsStart = System.Diagnostics.Stopwatch.GetTimestamp();
                bool textualChanged = RunTextualCallScan(entry, index, () => snapshot.SourceParts);
                if (textualChanged) changed = true;
                System.Threading.Interlocked.Add(ref _enrichTextualScanTicks, System.Diagnostics.Stopwatch.GetTimestamp() - tsStart);
            }

            // Plan 003: entry's own shard was marked already (or is marked below); target
            // shards touched via CalledBy were marked inline above / in the textual scan.
            // Only bump the generation here — precise per-shard marking already happened.
            if (changed) { TouchGraph(index); System.Threading.Interlocked.Increment(ref _dirtyGeneration); MarkShardDirty(GetEntryStorageKey(entry)); ScheduleThrottledFlush(); }
        }

        // E4: resolve an edge target to its REAL storage key (the shape GetEntryStorageKey
        // produces), so CalledBy no longer silently drops matches when the stored key isn't
        // the bare Type:Name (Folder/Module keys are scoped with their path). Preference:
        // 1) the maintained Guid→storage-key map (authoritative, rename-safe), guarded by a
        //    presence check so a stale guid mapping can never shadow a live direct key;
        // 2) the direct Type:Name key — Objects' comparer is OrdinalIgnoreCase, so original
        //    casing differences are already covered there;
        // 3) the ByNameIndex multimap filtered by type as a deterministic fallback.
        // Read-only: never mutates the stored key format (on-disk cache stays compatible).
        private static string ResolveTargetStorageKey(SearchIndex index, string targetType, string targetName, string targetGuid)
        {
            if (index?.Objects == null || string.IsNullOrEmpty(targetName)) return null;

            if (!string.IsNullOrEmpty(targetGuid)
                && index.GuidToKey != null
                && index.GuidToKey.TryGetValue(targetGuid, out var byGuid)
                && !string.IsNullOrEmpty(byGuid)
                && index.Objects.ContainsKey(byGuid))
            {
                return byGuid;
            }

            string direct = string.Format("{0}:{1}", targetType, targetName);
            if (index.Objects.ContainsKey(direct)) return direct;

            if (index.ByNameIndex != null && index.ByNameIndex.TryGetValue(targetName, out var candidates))
            {
                lock (candidates)
                {
                    foreach (var candidate in candidates)
                    {
                        if (index.Objects.TryGetValue(candidate, out var entry) && entry != null
                            && string.Equals(entry.Type, targetType, StringComparison.OrdinalIgnoreCase))
                        {
                            return candidate;
                        }
                    }
                }
            }

            return null;
        }

        // FR#3 (friction-report 2026-05-14): textual call-site scan that augments the SDK
        // reverse-dep index. Walks every ISource part on the object, harvests identifiers
        // that look like object calls (Name() / Name.Method() / Name(args)), and binds
        // them as Calls / CalledBy if the identifier matches a known object in the index.
        private static readonly System.Text.RegularExpressions.Regex _identifierCall =
            new System.Text.RegularExpressions.Regex(
                @"(?<![A-Za-z0-9_&])([A-Z][A-Za-z0-9_]{2,})(?:\s*\.\s*[A-Za-z0-9_]+)?\s*\(",
                System.Text.RegularExpressions.RegexOptions.Compiled);

        // Issue #594: the textual scan is best-effort enrichment, not part of any tool's
        // answer. Once it fails TextualScanFailureCap times in a row the KB shape (or a
        // helper bug) is not going to change mid-session, so the scan is switched off with
        // ONE warning instead of one Debug line plus one wasted SDK part load per object.
        // The SDK reference scan that precedes it keeps recording Calls/Tables/CalledBy.
        // The breaker is re-armed by the next index rebuild (MarkReindexStarted, ReplaceAll,
        // Clear), which is also the only point where a new SDK/KB view can appear.
        internal const int TextualScanFailureCap = 5;
        // Bound on the text handed to the regex/parser per part; larger parts are skipped
        // (they stay searchable through the source store, this only affects call edges).
        internal const int TextualScanMaxSourceChars = 2 * 1024 * 1024;
        // Issue #594: wall-clock budget per object for the SDK part reads and, separately,
        // for the textual parse. Parts not reached when it runs out are skipped for this
        // pass (the SDK reference graph edges are unaffected); this is not a breaker failure.
        internal TimeSpan TextualScanBudget = TimeSpan.FromSeconds(5);
        private long _textualScanBudgetExceeded;
        internal long TextualScanBudgetExceeded => System.Threading.Interlocked.Read(ref _textualScanBudgetExceeded);
        private int _textualScanConsecutiveFailures;
        private int _textualScanTripped;
        private long _textualScanSkipped;

        internal int TextualScanConsecutiveFailures => System.Threading.Volatile.Read(ref _textualScanConsecutiveFailures);
        internal bool TextualScanTripped => System.Threading.Volatile.Read(ref _textualScanTripped) == 1;
        internal long TextualScanSkipped => System.Threading.Interlocked.Read(ref _textualScanSkipped);

        internal void ResetTextualScanBreaker()
        {
            System.Threading.Interlocked.Exchange(ref _textualScanConsecutiveFailures, 0);
            System.Threading.Interlocked.Exchange(ref _textualScanTripped, 0);
            System.Threading.Interlocked.Exchange(ref _textualScanSkipped, 0);
        }

        /// <summary>
        /// Runs the FR#3 textual call scan for one entry behind the failure breaker.
        /// <paramref name="readSources"/> is the only SDK touch point, so the breaker is
        /// testable with a provider that throws (issue #594). Never throws; returns true
        /// when the scan added at least one edge.
        /// </summary>
        internal bool RunTextualCallScan(SearchIndex.IndexEntry entry, SearchIndex index, Func<IEnumerable<string>> readSources)
        {
            if (entry == null || index?.Objects == null || readSources == null) return false;
            if (TextualScanTripped)
            {
                System.Threading.Interlocked.Increment(ref _textualScanSkipped);
                return false;
            }

            try
            {
                var budget = System.Diagnostics.Stopwatch.StartNew();
                bool changed = EnrichCallsFromTextualSources(readSources(), entry, index, () => budget.Elapsed > TextualScanBudget);
                System.Threading.Interlocked.Exchange(ref _textualScanConsecutiveFailures, 0);
                return changed;
            }
            catch (Exception scanEx)
            {
                int failures = System.Threading.Interlocked.Increment(ref _textualScanConsecutiveFailures);
                if (failures < TextualScanFailureCap)
                {
                    Logger.Debug("[FR#3] Textual call scan failed for '" + entry.Name + "': " + scanEx.Message);
                }
                else if (System.Threading.Interlocked.Exchange(ref _textualScanTripped, 1) == 0)
                {
                    Logger.Warn("[FR#3] Textual call scan disabled after " + failures
                        + " consecutive failures (last: " + scanEx.GetType().Name + ": " + scanEx.Message
                        + "). Call edges now come from the SDK reference graph only until the next index rebuild.");
                }
                return false;
            }
        }

        // Issue #594: collect the ISource texts of an object without letting one failing
        // part (converted WorkPanel/WebPanel parts can throw inside the SDK enumerator)
        // discard the parts already read. Oversized parts are skipped, see
        // TextualScanMaxSourceChars. Runs inside SdkGate on the background dispatcher.
        private static List<string> ReadTextualSourceParts(global::Artech.Architecture.Common.Objects.KBObject obj, Func<bool> budgetExpired)
        {
            var sourceParts = new List<string>();
            if (obj == null) return sourceParts;

            System.Collections.IEnumerator parts = null;
            try { parts = ((System.Collections.IEnumerable)obj.Parts)?.GetEnumerator(); }
            catch (Exception ex)
            {
                Logger.Debug("[FR#3] Parts of '" + obj.Name + "' could not be enumerated for the textual scan: " + ex.Message);
                return sourceParts;
            }
            if (parts == null) return sourceParts;

            while (true)
            {
                if (budgetExpired != null && budgetExpired())
                {
                    Logger.Debug("[FR#3] Textual scan source read budget exhausted for '" + obj.Name + "'; remaining parts skipped.");
                    break;
                }
                bool moved;
                try { moved = parts.MoveNext(); }
                catch (Exception ex)
                {
                    Logger.Debug("[FR#3] Parts enumeration of '" + obj.Name + "' stopped early for the textual scan: " + ex.Message);
                    break;
                }
                if (!moved) break;

                string src = null;
                try { if (parts.Current is ISource sp) src = sp.Source; }
                catch { }
                if (string.IsNullOrEmpty(src) || src.Length > TextualScanMaxSourceChars) continue;
                sourceParts.Add(src);
            }

            return sourceParts;
        }

        internal bool EnrichCallsFromTextualSources(
            IEnumerable<string> sourceParts,
            SearchIndex.IndexEntry entry,
            SearchIndex index,
            Func<bool> budgetExpired = null)
        {
            if (sourceParts == null || entry == null || index?.Objects == null) return false;

            var candidates = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            var parsedCallsByCandidate = new Dictionary<string, List<ParsedCall>>(StringComparer.OrdinalIgnoreCase);
            foreach (var src in sourceParts)
            {
                if (budgetExpired != null && budgetExpired())
                {
                    System.Threading.Interlocked.Increment(ref _textualScanBudgetExceeded);
                    Logger.Debug("[FR#3] Textual scan time budget exhausted for '" + entry.Name + "'; remaining parts skipped.");
                    break;
                }
                if (string.IsNullOrEmpty(src) || src.Length > TextualScanMaxSourceChars) continue;

                foreach (var call in SourceParser.ParseCalls(src, false))
                {
                    string name = CallSiteMatcher.GetCandidateObjectName(call);
                    if (string.IsNullOrEmpty(name) || name.Length < 3) continue;
                    candidates.Add(name);
                    if (!parsedCallsByCandidate.TryGetValue(name, out var calls))
                        parsedCallsByCandidate[name] = calls = new List<ParsedCall>();
                    calls.Add(call);
                }

                foreach (System.Text.RegularExpressions.Match m in _identifierCall.Matches(src))
                {
                    if (!m.Success) continue;
                    string name = m.Groups[1].Value;
                    if (name.Length < 3) continue;
                    candidates.Add(name);
                }
            }

            if (candidates.Count == 0) return false;
            bool changed = false;
            string entryKey = GetEntryStorageKey(entry);

            foreach (var name in candidates)
            {
                if (string.Equals(name, entry.Name, StringComparison.OrdinalIgnoreCase)) continue;

                // Find any matching object in the index across object types we treat as callable.
                // Attributes/Tables don't qualify as "calls" — those go into Tables already.
                foreach (var typePrefix in _callableTypes)
                {
                    string key = typePrefix + ":" + name;
                    if (!index.Objects.TryGetValue(key, out var target) || target == null) continue;

                    string moduleQualifiedName = string.IsNullOrWhiteSpace(target.Module)
                        ? target.Name
                        : target.Module.Trim() + "." + target.Name;
                    if (parsedCallsByCandidate.TryGetValue(name, out var calls)
                        && !calls.Any(call => CallSiteMatcher.Matches(call, target.Name, moduleQualifiedName)))
                        continue;

                    if (AddCallCow(entry, target.Name))
                    {
                        changed = true;
                        AddReferencedByTarget(index, target.Name, entryKey);
                    }
                    if (AddCalledByCow(target, entry.Name)) { changed = true; MarkShardDirty(key); }
                    break; // first matching object type wins
                }
            }

            return changed;
        }

        private static readonly string[] _callableTypes = new[]
        {
            "Procedure", "DataProvider", "WebPanel", "Transaction", "Menubar", "WorkPanel",
            "BusinessProcessDiagram", "SDT", "Domain", "ExternalObject"
        };

        public void RemoveEntry(string type, string name)
        {
            var index = GetIndex();
            bool removed = false;
            var removedKeys = new List<string>();
            lock (_lock)
            {
                // PERFORMANCE (perf-review): resolve candidate keys through the
                // ByNameIndex multimap instead of scanning all ~38k entries while
                // holding _lock. Type filter still applies (a name can exist across
                // types); the old full scan is kept as a fallback for indexes that
                // haven't built the multimap yet.
                List<KeyValuePair<string, SearchIndex.IndexEntry>> keysToRemove = null;
                if (index.ByNameIndex != null && !string.IsNullOrEmpty(name)
                    && index.ByNameIndex.TryGetValue(name, out var candidateKeys) && candidateKeys != null)
                {
                    keysToRemove = new List<KeyValuePair<string, SearchIndex.IndexEntry>>();
                    lock (candidateKeys)
                    {
                        foreach (var key in candidateKeys)
                        {
                            if (!index.Objects.TryGetValue(key, out var entry) || entry == null) continue;
                            if (string.Equals(entry.Type, type, StringComparison.OrdinalIgnoreCase))
                                keysToRemove.Add(new KeyValuePair<string, SearchIndex.IndexEntry>(key, entry));
                        }
                    }
                }
                else
                {
                    keysToRemove = index.Objects
                        .Where(pair =>
                            string.Equals(pair.Value.Type, type, StringComparison.OrdinalIgnoreCase) &&
                            string.Equals(pair.Value.Name, name, StringComparison.OrdinalIgnoreCase))
                        .ToList();
                }

                foreach (var pair in keysToRemove)
                {
                    if (index.Objects.TryRemove(pair.Key, out var removedEntry))
                    {
                        removed = true;
                        TouchGraph(index);
                        removedKeys.Add(pair.Key);
                        // Surgical removal (mirrors RemoveEntryByGuid) — the previous
                        // implementation rebuilt the ENTIRE parent index via UpdateIndex
                        // per deletion, an O(N) rebuild for an O(1) operation.
                        if (index.ChildrenByParent != null && removedEntry != null)
                            RemoveEntryFromParentIndex(index, removedEntry);
                        // PERFORMANCE (W-M5): invalidate hierarchy cache for removed objects.
                        if (!string.IsNullOrEmpty(removedEntry?.Guid) && Guid.TryParse(removedEntry.Guid, out var g))
                        {
                            _hierarchyCache.TryRemove(g, out _);
                        }
                        // Fase 2: keep the Guid→key and EntityKey→key maps in sync.
                        if (index.GuidToKey != null && !string.IsNullOrEmpty(removedEntry?.Guid))
                            index.GuidToKey.TryRemove(removedEntry.Guid, out _);
                        RemoveEntityKeyMapping(index, removedEntry?.EntityKey, pair.Key);
                    }
                }
            }

            if (removed)
            {
                System.Threading.Interlocked.Increment(ref _dirtyGeneration);
                foreach (var k in removedKeys) MarkShardDirty(k);
                ScheduleThrottledFlush();
            }
        }

        private void PrimeHierarchyCacheFromIndex(SearchIndex index)
        {
            if (index?.Objects == null) return;
            foreach (var entry in index.Objects.Values)
            {
                if (entry == null || string.IsNullOrEmpty(entry.Guid)) continue;
                if (!Guid.TryParse(entry.Guid, out var g)) continue;
                _hierarchyCache[g] = (entry.Parent ?? string.Empty, entry.ParentPath ?? string.Empty, entry.Path ?? string.Empty, entry.Module);
            }
        }

        public void Clear()
        {
            ResetTextualScanBreaker(); // #594
            lock (_lock)
            {
                _index = null;
                _initialized = false;
                ResetHighWaterMark();
                _pendingEnrichCache = null;
                _hierarchyCache.Clear(); // PERFORMANCE (W-M5): drop stale hierarchy on KB unload.
            }
            MarkIndexFailed();
        }

        // SP6.T6 — fast-index lite pass uses this to bulk-replace the in-memory index with
        // stub entries (no SourceSnippet/Calls/CalledBy/Embedding). Keys follow the same
        // GetEntryStorageKey scheme so subsequent UpdateEntry calls AddOrUpdate cleanly.
        // Anti-demotion guard: an already-enriched live entry (concurrent UpdateEntry /
        // on-demand PromoteAsync during the walk) is NEVER overwritten by an incoming
        // lite stub — the enriched entry is carried over into the new index.
        public void ReplaceAll(IEnumerable<SearchIndex.IndexEntry> entries)
        {
            ResetTextualScanBreaker(); // #594: a fresh catalogue re-arms the scan
            lock (_lock)
            {
                var previous = _index;
                var idx = new SearchIndex();
                if (entries != null)
                {
                    foreach (var e in entries)
                    {
                        if (e == null || string.IsNullOrEmpty(e.Name)) continue;
                        string key = GetEntryStorageKey(e);
                        if (_liteWalkRemovals.ContainsKey(key)) continue;
                        if (!e.IsEnriched && previous != null
                            && previous.Objects.TryGetValue(key, out var existing)
                            && existing != null && existing.IsEnriched)
                        {
                            idx.Objects[key] = existing; // keep the enriched live entry
                            continue;
                        }
                        idx.Objects[key] = e;
                    }
                }
                // Preserve live mutations that happened during the lite walk. Explicit
                // removals win, preventing a stale walk entry from being resurrected.
                if (previous != null)
                {
                    foreach (var mutation in _liteWalkMutations.Keys)
                    {
                        if (_liteWalkRemovals.ContainsKey(mutation)) continue;
                        if (previous.Objects.TryGetValue(mutation, out var live) && live != null)
                            idx.Objects[mutation] = live;
                    }
                }
                _liteWalkMutations.Clear();
                _liteWalkRemovals.Clear();
                _liteWalkActive = false;
                idx.LastUpdated = DateTime.UtcNow;
                BuildParentIndex(idx);
                _index = idx;
                ReconcileFullSourceChars(idx); // #364
                _initialized = true;
                PrimeHierarchyCacheFromIndex(idx);
            }
            MarkDirty();
        }

        // Streaming companion to ReplaceAll: incrementally AddOrUpdate the given batch
        // into the LIVE index instead of rebuilding a brand-new SearchIndex from the
        // full accumulated list (the lite walk used to do that every 500 objects —
        // O(N²) on a 38.6k KB and it clobbered concurrent UpdateEntry promotions by
        // demoting just-enriched entries back to stubs). Enriched entries are never
        // overwritten by stubs here either.
        public void AddOrUpdateBatch(IEnumerable<SearchIndex.IndexEntry> entries)
        {
            if (entries == null) return;
            SearchIndex idx;
            lock (_lock)
            {
                if (_index == null) _index = new SearchIndex();
                idx = _index;
                if (idx.ChildrenByParent == null || idx.GuidToKey == null || idx.EntityKeyToKey == null || idx.ByNameIndex == null
                    || idx.SourceTokenIndex == null || idx.ReferencedByIndex == null) BuildParentIndex(idx);
                _initialized = true;
            }

            bool any = false;
            foreach (var e in entries)
            {
                if (e == null || string.IsNullOrEmpty(e.Name)) continue;
                string key = GetEntryStorageKey(e);
                if (_liteWalkActive)
                {
                    _liteWalkMutations[key] = 1;
                    _liteWalkRemovals.TryRemove(key, out _);
                }
                if (!e.IsEnriched && idx.Objects.TryGetValue(key, out var existing)
                    && existing != null && existing.IsEnriched)
                {
                    continue; // never demote an enriched entry to a stub
                }
                // Rename collapse: if this Guid was previously stored under a different key,
                // drop the stale entry from Objects and all derived indexes before inserting.
                if (idx.GuidToKey != null && !string.IsNullOrEmpty(e.Guid)
                    && idx.GuidToKey.TryGetValue(e.Guid, out var oldKey)
                    && !string.Equals(oldKey, key, StringComparison.OrdinalIgnoreCase))
                {
                    if (idx.Objects.TryRemove(oldKey, out var stale))
                    {
                        if (_liteWalkActive)
                        {
                            _liteWalkRemovals[oldKey] = 1;
                            _liteWalkMutations.TryRemove(oldKey, out _);
                        }
                        if (idx.ChildrenByParent != null) RemoveEntryFromParentIndex(idx, stale);
                        else RemoveEntryFromSecondaryIndexes(idx, stale);
                        if (idx.SourceTokenIndex != null) RemoveSourceTokens(idx.SourceTokenIndex, stale);
                        RemoveEntityKeyMapping(idx, stale?.EntityKey, oldKey);
                        if (stale?.FullSource != null) AddFullSourceChars(-stale.FullSource.Length);
                        MarkShardDirty(oldKey);
                    }
                }
                SearchIndex.IndexEntry priorEntry = null;
                idx.Objects.TryGetValue(key, out priorEntry);
                if (priorEntry != null)
                {
                    RemoveEntryFromSecondaryIndexes(idx, priorEntry);
                    if (!string.IsNullOrWhiteSpace(priorEntry.EntityKey)
                        && !string.Equals(priorEntry.EntityKey.Trim(), e.EntityKey?.Trim(), StringComparison.OrdinalIgnoreCase))
                    {
                        RemoveEntityKeyMapping(idx, priorEntry.EntityKey, key);
                    }
                }
                idx.Objects[key] = e;
                if (idx.ChildrenByParent != null) AddOrUpdateEntryInParentIndex(idx, e);
                else AddOrUpdateEntryInSecondaryIndexes(idx, e);
                if (idx.GuidToKey != null && !string.IsNullOrEmpty(e.Guid)) idx.GuidToKey[e.Guid] = key;
                SetEntityKeyMapping(idx, e.EntityKey, key);
                if (idx.SourceTokenIndex != null)
                {
                    RemoveSourceTokens(idx.SourceTokenIndex, priorEntry);
                    AddSourceTokens(idx.SourceTokenIndex, e);
                }
                // Issue #364: a replaced entry's promoted body leaves the total and the
                // incoming one joins it, exactly as the source-token postings do above.
                if (priorEntry?.FullSource != null) AddFullSourceChars(-priorEntry.FullSource.Length);
                if (e.FullSource != null) AddFullSourceChars(e.FullSource.Length);
                MarkShardDirty(key);
                any = true;
            }
            if (any)
            {
                idx.LastUpdated = DateTime.UtcNow;
                TouchGraph(idx);
                MarkNonSourceDirty();
            }
        }

        // SP6.T6 — wires the EnrichmentQueue produced by KbService so callers (analyze, etc.)
        // can PromoteAsync individual entries on demand instead of waiting for the background
        // drain to reach them.
        private EnrichmentQueue _enrichmentQueue;

        public void SetEnrichmentQueue(EnrichmentQueue queue) { _enrichmentQueue = queue; }
        public EnrichmentQueue GetEnrichmentQueue() { return _enrichmentQueue; }

        // v2.3.8 (post-self-review) — companion to Clear() for force-reindex.
        // Removes the on-disk snapshot files so the next GetIndex() hydration
        // returns null and triggers a full SDK rebuild instead of re-loading
        // the stale gz/plain blob.
        public void DeleteOnDiskSnapshot()
        {
            using (AcquireSnapshotMutex())
            {
                lock (_lock)
                {
                    try { if (!string.IsNullOrEmpty(_indexPathGz) && File.Exists(_indexPathGz)) File.Delete(_indexPathGz); } catch (Exception ex) { Logger.Warn("Delete gz snapshot failed: " + ex.Message); }
                    try { if (!string.IsNullOrEmpty(_indexPath) && File.Exists(_indexPath)) File.Delete(_indexPath); } catch (Exception ex) { Logger.Warn("Delete plain snapshot failed: " + ex.Message); }
                    // Plan 003: drop the sharded snapshot directory too.
                    try { if (!string.IsNullOrEmpty(_shardDirPath) && Directory.Exists(_shardDirPath)) Directory.Delete(_shardDirPath, true); } catch (Exception ex) { Logger.Warn("Delete shard dir failed: " + ex.Message); }
                    // Versioned slots are append-only until publication; remove both the
                    // certified generation and abandoned rebuild generations on a forced reset.
                    try { if (!string.IsNullOrEmpty(_snapshotSlotsPath) && Directory.Exists(_snapshotSlotsPath)) Directory.Delete(_snapshotSlotsPath, true); } catch (Exception ex) { Logger.Warn("Delete snapshot slots failed: " + ex.Message); }
                    try { if (!string.IsNullOrEmpty(_liteCheckpointSlotsPath) && Directory.Exists(_liteCheckpointSlotsPath)) Directory.Delete(_liteCheckpointSlotsPath, true); } catch (Exception ex) { Logger.Warn("Delete lite-walk checkpoint failed: " + ex.Message); }
                    _certifiedSlotPath = null;
                    // Fase 1: drop the validation sidecar + hwm so a forced rebuild starts clean.
                    try { if (!string.IsNullOrEmpty(_metaPath) && File.Exists(_metaPath)) File.Delete(_metaPath); } catch (Exception ex) { Logger.Warn("Delete meta sidecar failed: " + ex.Message); }
                    ResetHighWaterMark();
                    // Nothing durable on disk anymore — every shard needs (re)writing on the
                    // next flush, same as a fresh IndexCacheService instance.
                    MarkAllShardsDirty();
                }
            }
        }
    }
}
