using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Management;
using System.Threading;
using System.Threading.Channels;
using System.Threading.Tasks;
using GxMcp.Common.SharedHost;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;

namespace GxMcp.Gateway
{
    /// <summary>Reason a WorkerProcess was intentionally stopped.</summary>
    public enum WorkerStopReason
    {
        None,
        IdleTimeout,
        GatewayShutdown,
        BusyReject,      // exit code 17 — sibling already owns this KB
        ExplicitClose,   // genexus_kb action=close
        PlannedReload,   // genexus_worker_reload (non-force); gateway is orchestrating drain+respawn
        Wedged,          // BUG-03: an in-flight command exceeded WedgedCommandTimeoutMinutes with no response
        HeapRecycle,      // idle worker exceeded WorkerHeapRecycleMB; recycled proactively so a long
                         // session can't drift into an OOM/fragmented state. Eager-respawns.
        SdkCompatibilityRejected, // Worker refused the configured SDK before opening the KB.
        CapacityEviction // shared mode: evicted for Server.MaxOpenKbs; the detach asks the host to stop if last.
    }

    /// <summary>
    /// issue #112 — result of worker-exe resolution: the configured value, every location
    /// probed (in order), and the winner (null when nothing exists). Surfaced by Start()
    /// errors and the genexus-mcp doctor worker_binary check.
    /// </summary>
    public sealed class WorkerExecutableResolution
    {
        public string? ResolvedPath { get; init; }
        public string ConfiguredPath { get; init; } = string.Empty;
        public List<string> TriedPaths { get; init; } = new();
    }

    public class WorkerProcess
    {
        // PERFORMANCE (G-M6): jitter source for exponential-backoff in spawn retry.
        private static readonly Random _jitter = new Random();
        private static readonly object _jitterLock = new object();

        public KbHandle Kb { get; }
        private Process? _process;
        private readonly Configuration _config;
        private SharedWorkerConnection? _sharedConnection;
        private SharedWorkerIdentity? _sharedIdentity;
        private bool IsSharedHostMode => string.Equals(_config.Server?.WorkerSharingMode, "shared-host", StringComparison.OrdinalIgnoreCase);
        // PERFORMANCE (perf-review): queue item carries the id/method the consumer
        // needs, so it doesn't re-parse the command we just serialized (every large
        // genexus_edit / import command used to be JObject.Parse'd a second time on
        // the write path just to read two top-level fields).
        // Issue #369. This was Channel.CreateUnbounded, so a client that out-pushed the Worker's
        // pipe reader retained an arbitrary burst in the Gateway before the Worker ever
        // applied its own admission control. Bounding it here means the Gateway applies
        // backpressure (FullMode.Wait) instead of buffering, and a caller that cannot be
        // served within the timeout gets an actionable, retryable error rather than
        // unbounded memory growth and a silent stall.
        internal const int CommandChannelCapacity = 512;
        internal static readonly TimeSpan CommandQueueEnqueueTimeout = TimeSpan.FromSeconds(5);

        /// <summary>
        /// The enqueue wait this instance applies; <see cref="CommandQueueEnqueueTimeout"/> in
        /// production. Tests of the refusal shorten it rather than wait 5s per refusal.
        /// </summary>
        internal TimeSpan CommandEnqueueTimeout { get; set; } = CommandQueueEnqueueTimeout;

        private readonly Channel<QueuedCommand> _commandChannel =
            Channel.CreateBounded<QueuedCommand>(new BoundedChannelOptions(CommandChannelCapacity)
            {
                FullMode = BoundedChannelFullMode.Wait,
                SingleReader = true,
                SingleWriter = false,
            });

        private sealed record QueuedCommand(string? Json, JObject? Rpc, string? Id, string? Method);
        private readonly CancellationTokenSource _cts = new CancellationTokenSource();
        private readonly object _processLock = new object();
        private readonly TimeSpan _workerIdleTimeout;
        private readonly WorkerStateMachine _stateMachine = new WorkerStateMachine();
        private readonly WorkerSupervisionTracker _supervisionTracker = new WorkerSupervisionTracker();

        public WorkerLifecycleState State => _stateMachine.CurrentState;
        public WorkerStateMachine StateMachine => _stateMachine;
        public WorkerSupervisionTracker SupervisionTracker => _supervisionTracker;

        private Task? _writerTask;
        private Task? _healthCheckTask;
        private DateTime _lastResponse
        {
            get => _supervisionTracker.LastResponseUtc;
            set => _supervisionTracker.LastResponseUtc = value;
        }
        private DateTime _lastActivityUtc
        {
            get => _supervisionTracker.LastActivityUtc;
            set => _supervisionTracker.LastActivityUtc = value;
        }
        private NamedPipeServerStream? _pipeServer;
        private StreamReader? _pipeReader;
        private StreamWriter? _pipeWriter;
        private TaskCompletionSource<bool> _pipeReady = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        // Completes when the worker signals SDK-ready (KB open + SDK init done). The gateway
        // waits on this before starting a tool's timeout clock so worker cold-start (~50s)
        // isn't billed against the operation budget.
        private TaskCompletionSource<bool> _sdkReady = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        public Task SdkReadyTask => _sdkReady.Task;
        public bool IsSdkReady => _sdkReady.Task.IsCompletedSuccessfully;
        internal const int SdkStartupCeilingMs = 180000;
        internal const int ComStartupCeilingMs = 30000;
        internal int? StartupWaitCeilingMsForTest { get; set; }
        internal int StartupWaitCeilingMs => StartupWaitCeilingMsForTest
            ?? (string.Equals(EffectiveDriver ?? Kb.Driver, "com-gxpublic", StringComparison.OrdinalIgnoreCase)
                ? ComStartupCeilingMs : SdkStartupCeilingMs);
        private string _lastOperationInfo = "None";
        private volatile string? _stopDetail;
        private bool _isStarting => _stateMachine.IsStarting;
        private WorkerStopReason _stopReason
        {
            get => _stateMachine.StopReason;
            set => _stateMachine.StopReason = value;
        }
        // Guards OnWorkerExited so it fires exactly once per worker, whether the exit is
        // observed via the async Process.Exited event OR forced synchronously by StopProcess.
        // StopProcess disposes the Process right after Kill, which suppresses the Exited
        // event — so idle-shutdown teardown must signal the exit itself, or the pool never
        // drops the entry and the next command hits a dead worker (WorkerCrashed).
        private int _exitNotified;
        private readonly TaskCompletionSource<bool> _exitNotifiedSignal =
            new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        // Issue #692: set when any stop path begins, before the writer loop is cancelled.
        // A command offered after this point is refused as not delivered instead of being
        // parked in a channel nobody drains.
        private int _stopping;
        // Issue #692: ids accepted by SendCommandAsync whose bytes have not started to be
        // written to the Worker. An exit that finds an id here knows the command was never
        // executed; any other unanswered command is uncertain and must be reconciled.
        private readonly System.Collections.Concurrent.ConcurrentDictionary<string, byte> _undeliveredCommandIds =
            new System.Collections.Concurrent.ConcurrentDictionary<string, byte>(StringComparer.Ordinal);
        private int _exitConfirmed;
        private bool? _processAliveForTest;
        private bool? _exitConfirmedForTest;
        internal Func<WorkerStopReason, Exception?>? StopFailureForTest { get; set; }
        private int _inFlightCommands;
        private int _queuedCommands;
        private ManualResetEventSlim? _commandWriterGateForTest;
        // Test seam: answers each queued command in place of a real Worker process. Returns the
        // JSON-RPC response to deliver, or null for a Worker that stays silent.
        internal Func<JObject, JObject?>? FakeWorkerForTest { get; set; }
        private readonly TimeSpan _wedgedCommandTimeout;
        // A worker with an old in-flight command is only "wedged" if it has ALSO gone silent
        // (no stdout/stderr) this long. Below it, an old-but-chatty command is treated as
        // progressing (long update/build), not reaped.
        private const int WedgedSilenceSeconds = 120;
        // issue #113 — a background build is NOT an in-flight RPC, so idle-reap decisions
        // can't rely on _inFlightCommands alone. The worker emits notifications/worker/
        // build_active every 20s while a build runs (BuildService.buildHeartbeat); each
        // notification refreshes _lastBuildActiveUtcTicks, and both reap guards refuse to
        // act while that signal is fresher than this window (2× heartbeat interval + margin).
        private static readonly TimeSpan BuildActiveGraceWindow = TimeSpan.FromSeconds(90);
        // Proactive idle heap-recycle ceiling (bytes; 0 = disabled) and a grace so we only
        // recycle a worker that has been genuinely idle, not one momentarily between commands.
        private readonly long _heapRecycleBytes;
        private static readonly TimeSpan HeapRecycleIdleGrace = TimeSpan.FromSeconds(30);
        private long _spawnMs = -1;
        private long _sdkInitMs = -1;
        private System.Diagnostics.Stopwatch? _spawnWatch;
        private System.Diagnostics.Stopwatch? _sdkInitWatch;
        // Crash-ledger inputs, captured while the process is still alive so they survive
        // the Kill/Dispose that zeroes WorkingSet64 and hides the exit code. The health
        // check refreshes _lastWorkingSetBytes on each tick; the Exited handler and
        // StopProcess capture the exit code before the Process is disposed.
        private int _lastExitCode = int.MinValue;
        private long _lastWorkingSetBytes = -1;

        // Issue #335: the same figures, when the child belongs to a broker rather than to
        // this Gateway. Kept beside _lastWorkingSetBytes rather than merged into it so a
        // diagnostic can still say which side of the fence the number came from.
        private int _lastSharedQueueDepth;
        private int _lastSharedPid;
        private string _lastSharedSdkState = "unknown";

        /// <summary>Child PID last reported by the broker. Diagnostics only.</summary>
        internal int LastSharedChildPid => Volatile.Read(ref _lastSharedPid);

        /// <summary>SDK state last reported by the broker. Diagnostics only.</summary>
        internal string LastSharedSdkState => Volatile.Read(ref _lastSharedSdkState) ?? "unknown";

        /// <summary>Queue depth last reported by the broker. Diagnostics only.</summary>
        internal int LastSharedQueueDepth => Volatile.Read(ref _lastSharedQueueDepth);
        private int _lastPid;
        private string? _startupDiagnostic;
        private string? _lastFailureDiagnostic;
        private WorkerOwnershipLease? _ownershipLease;
        private DateTime _lastOwnershipReconcileUtc = DateTime.MinValue;

        public long? SpawnMs { get { var v = System.Threading.Interlocked.Read(ref _spawnMs); return v < 0 ? (long?)null : v; } }
        public long? SdkInitMs { get { var v = System.Threading.Interlocked.Read(ref _sdkInitMs); return v < 0 ? (long?)null : v; } }
        public int? LastExitCode => _lastExitCode == int.MinValue ? (int?)null : _lastExitCode;
        public string? StartupDiagnostic => _startupDiagnostic;
        public string? LastFailureDiagnostic => _lastFailureDiagnostic;

        // PERFORMANCE (perf-review): carries the raw string (needed for stdio/http
        // forwarding) together with the already-parsed JObject (WorkerProcess parses
        // every line to route it), so downstream handlers don't re-parse the response.
        public event Action<string, JObject>? OnRpcResponse;
        // Context-preserving companion used by the Gateway's notification path. The
        // original event remains unchanged for existing consumers and tests; this
        // event carries the worker's KB identity so unsolicited resource updates can
        // never be mistaken for the same-named object from another open KB.
        public event Action<string, JObject, string?>? OnRpcResponseWithContext;
        public event Action<WorkerStopReason>? OnWorkerExited;

        private void RaiseRpcResponse(string json, JObject payload)
        {
            OnRpcResponse?.Invoke(json, payload);
            OnRpcResponseWithContext?.Invoke(json, payload, Kb?.NormalizedAlias);
        }

        public int? Pid
        {
            get
            {
                if (IsSharedHostMode)
                    return _sharedConnection?.WorkerPid;
                try { return _process?.HasExited == false ? _process.Id : (int?)null; }
                catch { return null; }
            }
        }

        public int? HostPid => IsSharedHostMode ? _sharedConnection?.HostPid : null;
        public string? AttachmentId => IsSharedHostMode ? _sharedConnection?.AttachId : null;
        public long? WorkerGeneration => IsSharedHostMode ? _sharedConnection?.Generation : null;
        public bool IsSharedWorker => IsSharedHostMode;

        /// <summary>
        /// RFC #854: a shared-mode Worker or broker response with its Concurrency_Error_Table error normalized
        /// (<see cref="ConcurrencyErrorNormalizer"/>). An isolated Worker returns <paramref name="response"/> itself.
        /// </summary>
        internal JObject NormalizeConcurrencyError(JObject response, JObject? request)
            => IsSharedHostMode
                ? ConcurrencyErrorNormalizer.Normalize(response, request, _config, () => DateTime.UtcNow)
                : response;

        /// <summary>
        /// RFC #854 diagnostics: the host's status_ack through the "status" control frame of the attachment, never
        /// through the command queue. Null when this is not a connected shared Worker or no answer arrives in time.
        /// </summary>
        internal Task<JObject?> RequestSharedStatusAsync(int timeoutMs, CancellationToken cancellationToken)
        {
            var connection = IsSharedHostMode ? _sharedConnection : null;
            return connection == null
                ? Task.FromResult<JObject?>(null)
                : connection.RequestStatusAsync(timeoutMs, cancellationToken);
        }

        public bool SharedConnectionIsConnected => IsSharedHostMode && _sharedConnection?.IsConnected == true;
        public string? SharedIdentityKey => IsSharedHostMode ? _sharedIdentity?.Key : null;
        public string? SharedPipeName => IsSharedHostMode && _sharedIdentity != null
            ? SharedWorkerRegistry.PipeNameV2(_sharedIdentity)
            : null;
        public string? SharedConnectionError => IsSharedHostMode ? _sharedConnection?.LastError : null;
        public string? SharedWorkerExecutable => IsSharedHostMode ? _sharedIdentity?.WorkerExecutable : null;
        public string? SharedKbPath => IsSharedHostMode ? _sharedIdentity?.KbPath : null;
        public string? SharedInstallationPath => IsSharedHostMode ? _sharedIdentity?.InstallationPath : null;
        public string? SharedDriver => IsSharedHostMode ? _sharedIdentity?.Driver : null;
        public string? SharedMajor => IsSharedHostMode ? _sharedIdentity?.Major : null;
        internal string? EffectiveDriver { get; private set; }

        internal bool ExitConfirmed => _exitConfirmedForTest ?? Volatile.Read(ref _exitConfirmed) != 0;
        internal bool IsProcessAliveForPool => _processAliveForTest ?? (IsSharedHostMode ? _sharedConnection?.IsConnected == true : (_process == null || IsProcessRunning(_process)));

        // Friction 2026-05-22: surface the exe path the worker was actually
        // spawned from so whoami can show it. Worker can come from publish/worker/
        // (config.json default), dev bin/Debug (fallback), or the gateway-relative
        // worker/ dir — telling them apart used to require ps + filesystem inspection.
        public string? SpawnedExePath { get; private set; }
        public DateTime? SpawnedExeBuiltAtUtc { get; private set; }
        // Item 52: uptime tracking — set when the worker process is successfully started.
        public DateTime? SpawnedAtUtc { get; private set; }

        public long? WorkingSetBytes
        {
            get
            {
                try { return _process?.HasExited == false ? _process.WorkingSet64 : (long?)null; }
                catch { return null; }
            }
        }

        // issue #112 — single source of truth for locating GxMcp.Worker.exe: the configured
        // GeneXus.WorkerExecutable (absolute, or relative to the gateway's base dir), then
        // the dev bin/Debug fallbacks, then the gateway-relative worker\ dir. Logs a warning
        // when the configured path is dead so it's never "silently ignored" again.
        internal static WorkerExecutableResolution ResolveWorkerExecutable(Configuration config, string? baseDir = null)
        {
            baseDir ??= AppDomain.CurrentDomain.BaseDirectory;
            string configured = config.GeneXus?.WorkerExecutable ?? string.Empty;
            string workerPath = configured;
            if (!string.IsNullOrWhiteSpace(workerPath) && !Path.IsPathRooted(workerPath))
            {
                workerPath = Path.Combine(baseDir, workerPath);
            }

            var tried = new List<string>();
            if (!string.IsNullOrWhiteSpace(workerPath))
            {
                tried.Add(workerPath);
            }

            if (string.IsNullOrWhiteSpace(workerPath) || !File.Exists(workerPath))
            {
                if (!string.IsNullOrWhiteSpace(configured))
                {
                    Program.Log($"[Gateway] WARNING: GeneXus.WorkerExecutable '{workerPath}' (from config.json) does not exist — trying fallback locations.");
                }

                string[] devPaths = new[]
                {
                    Path.GetFullPath(Path.Combine(baseDir, @"..\..\..\..\..\src\GxMcp.Worker\bin\Debug\GxMcp.Worker.exe")),
                    Path.GetFullPath(Path.Combine(baseDir, @"..\..\..\src\GxMcp.Worker\bin\Debug\GxMcp.Worker.exe")),
                    Path.Combine(baseDir, @"worker\GxMcp.Worker.exe")
                };

                foreach (var path in devPaths)
                {
                    tried.Add(path);
                    if (File.Exists(path))
                    {
                        return new WorkerExecutableResolution { ResolvedPath = path, ConfiguredPath = configured, TriedPaths = tried };
                    }
                }
            }

            return new WorkerExecutableResolution
            {
                ResolvedPath = !string.IsNullOrWhiteSpace(workerPath) && File.Exists(workerPath) ? workerPath : null,
                ConfiguredPath = configured,
                TriedPaths = tried
            };
        }

        internal const string Evolution3WorkerDirectory = "worker-ev3";

        /// <summary>
        /// GeneXus X Evolution 3 ships SDK assemblies 10.1.0.0, which the GeneXus 16-18 Worker
        /// cannot bind to, so Evolution 3 KBs run a Worker compiled against that SDK
        /// (GxMcpSdkProfile=evolution3) published in the sibling worker-ev3 folder. Returns null
        /// with a diagnostic when that Worker is missing, rather than starting one that cannot
        /// load the SDK.
        /// </summary>
        internal static string? SelectSdkProfileWorker(string workerPath, string? major, out string? diagnostic)
        {
            diagnostic = null;
            if (!string.Equals(major?.Trim(), "10.3", StringComparison.Ordinal))
                return workerPath;

            string workerDir = Path.GetDirectoryName(workerPath) ?? string.Empty;
            string publishDir = Path.GetDirectoryName(workerDir) ?? workerDir;
            string candidate = Path.Combine(publishDir, Evolution3WorkerDirectory, Path.GetFileName(workerPath));
            if (File.Exists(candidate))
                return candidate;

            diagnostic = "GXMCP_EV3_WORKER_MISSING major=10.3 expected=" + candidate
                + ". GeneXus X Evolution 3 needs the Worker built with -p:GxMcpSdkProfile=evolution3.";
            return null;
        }

        public WorkerProcess(Configuration config, KbHandle kb)
        {
            _config = config;
            Kb = kb;
            // A configured value <= 0 means "never idle-reap" — honor it (ShouldStopForIdle
            // short-circuits on TimeSpan.Zero). The previous Math.Max(1, …) floor forced 0 up
            // to 1 minute, making the documented disable path dead code AND turning the most
            // aggressive setting into the worst 90s-tax generator.
            int idleMin = _config.Server?.WorkerIdleTimeoutMinutes ?? new ServerConfig().WorkerIdleTimeoutMinutes;
            _workerIdleTimeout = idleMin <= 0 ? TimeSpan.Zero : TimeSpan.FromMinutes(idleMin);
            _heapRecycleBytes = (long)Math.Max(0, _config.Server?.WorkerHeapRecycleMB ?? 1500) * 1024 * 1024;
            _wedgedCommandTimeout = TimeSpan.FromMinutes(Math.Max(1, _config.Server?.WedgedCommandTimeoutMinutes ?? 15));
            _writerTask = Task.Run(ProcessQueueAsync);
        }

        /// <summary>
        /// The broker's most recent report about the shared child, or null before the
        /// first heartbeat acknowledgement. Issue #335.
        /// </summary>
        private JObject? _sharedSupervision;

        /// <summary>Broker generation last seen, so a change is detectable without polling.</summary>
        internal long SharedBrokerGeneration { get; private set; }

        /// <summary>
        /// Records the supervision block from a heartbeat acknowledgement.
        ///
        /// <para>
        /// Issue #335. This is where a shared Worker becomes observable at all: the
        /// Gateway cannot ask the OS about a process it does not own, so every metric and
        /// every SDK-state answer arrives here.
        /// </para>
        /// </summary>
        internal void ObserveSharedSupervision(JObject? supervision)
        {
            if (supervision == null) return;
            _sharedSupervision = supervision;
            SharedBrokerGeneration = supervision["brokerGeneration"]?.ToObject<long?>()
                ?? SharedBrokerGeneration;
        }

        /// <summary>
        /// Feeds the broker's reported figures into the same vitals fields the isolated
        /// path snapshots, so the idle and heap decisions below are made from one set of
        /// numbers rather than two code paths that can disagree.
        /// </summary>
        private void SnapshotSharedVitals()
        {
            var s = _sharedSupervision;
            if (s == null) return;
            // Fed into the same field the isolated path fills, so the heap-recycle
            // decision below is made from one number regardless of who owns the child.
            _lastWorkingSetBytes = s["workingSetBytes"]?.ToObject<long?>() ?? -1;
            _lastSharedQueueDepth = s["queueTotal"]?.ToObject<int?>() ?? 0;
            _lastSharedPid = s["childPid"]?.ToObject<int?>() ?? 0;
            _lastSharedSdkState = s["sdkState"]?.ToString() ?? "unknown";
        }

        /// <summary>
        /// Whether this Gateway may act on a recovery decision for a shared Worker.
        ///
        /// <para>
        /// Issue #335. Two Gateways can watch the same shared Worker, and the reported
        /// expectation is that one must never unilaterally recycle another client's active
        /// child. The broker owns the child, so it owns the decision: an attachment may act
        /// only once the broker reports an election, and the broker clears that flag when
        /// the new child starts. Between those two points exactly one attachment sees it
        /// true.
        /// </para>
        ///
        /// <para>
        /// A lane that is busy but progressing, or that has queued work, blocks recovery
        /// outright - not just for this attachment, but for every attachment, because the
        /// broker elects on the child's state and not on one client's view of it.
        /// </para>
        /// </summary>
        private bool SupervisionCanRecycle()
        {
            var s = _sharedSupervision;
            if (s == null)
            {
                // Nothing reported yet. Allowing a decision here would be deciding on no
                // evidence at all, which is the failure this whole path exists to remove.
                return false;
            }

            if (s["childAlive"]?.ToObject<bool?>() == false) return true;

            string sdkState = s["sdkState"]?.ToString() ?? "unknown";
            if (string.Equals(sdkState, "busy-progressing", StringComparison.Ordinal)) return false;
            if (string.Equals(sdkState, "busy-unproven", StringComparison.Ordinal)) return false;
            if ((s["queueTotal"]?.ToObject<int?>() ?? 0) > 0) return false;

            return s["recycleElected"]?.ToObject<bool?>() == true;
        }

        /// <summary>
        /// Starts the supervision loop, at most once.
        ///
        /// <para>
        /// Issue #335. Shared startup returned before reaching the isolated path's
        /// installation site, so this loop - which owns idle reaping, heap-pressure
        /// recycling and wedged-command detection - never ran for a shared Worker. Both
        /// startup paths now come through here.
        /// </para>
        ///
        /// <para>
        /// The guard is the task's own liveness rather than a boolean, so a loop that
        /// exited on cancellation cannot be restarted against a dead token.
        /// </para>
        /// </summary>
        private void EnsureHealthCheckTask()
        {
            if (_healthCheckTask != null && !_healthCheckTask.IsCompleted) return;
            _healthCheckTask = Task.Run(() => RunHealthCheckAsync(_cts.Token));
        }

        private async Task RunHealthCheckAsync(CancellationToken ct)
        {
            await Task.Delay(5000, ct);
            while (!ct.IsCancellationRequested)
            {
                try
                {
                    // Issue #335: this gate used to be `_process != null && !_process.HasExited`,
                    // which a shared Gateway never satisfies - it does not own the child
                    // Process, so `_process` is always null there. The effect was that every
                    // check below was unreachable for a shared Worker.
                    //
                    // Liveness is now asked of whichever side actually owns the child: the
                    // local Process when there is one, otherwise the broker's reported
                    // supervision record. A shared connection that is connected is alive;
                    // if the broker has not reported yet, the first pass waits rather than
                    // concluding "dead", because concluding that would reap a Worker that
                    // was never supervised.
                    bool hasVitals = _process != null && !_process.HasExited;
                    bool sharedAlive = !hasVitals && IsSharedHostMode && _sharedConnection?.IsConnected == true;
                    bool sharedReported = sharedAlive && _sharedSupervision != null;

                    if (hasVitals || sharedAlive)
                    {
                        // A shared Worker reaps on the broker's evidence, never on its own.
                        // `SupervisionCanRecycle` is what keeps two Gateways watching one
                        // Worker from each deciding to kill it.
                        bool mayRecycle = !IsSharedHostMode || SupervisionCanRecycle();

                        // Ownership is this process's own, not the shared child's, so the
                        // reconcile belongs to the isolated path only.
                        if (hasVitals && DateTime.UtcNow - _lastOwnershipReconcileUtc >= TimeSpan.FromMinutes(1))
                        {
                            _lastOwnershipReconcileUtc = DateTime.UtcNow;
                            WorkerOwnershipRegistry.Reconcile(SpawnedExePath ?? string.Empty, Kb.Path);
                        }

                        // A shared Worker has no local vitals to snapshot; the broker's
                        // reported working set and queue depths are recorded instead, so the
                        // same heap and idle decisions can be made about it.
                        if (hasVitals) SnapshotVitals();
                        else if (sharedReported) SnapshotSharedVitals();

                        string workerLabel = hasVitals
                            ? _process!.Id.ToString()
                            : (_sharedSupervision?["childPid"]?.ToString() ?? "shared");

                        // Progressing SDK work is never a recovery target, whoever owns the
                        // child. Recycling here destroys the operation, not just the Worker.
                        string? sdkState = _sharedSupervision?["sdkState"]?.ToString();
                        bool sdkProgressing = string.Equals(sdkState, "busy-progressing", StringComparison.Ordinal);

                        if (mayRecycle && ShouldStopForIdle() && !sdkProgressing)
                        {
                            string idleInputs = _supervisionTracker.DescribeIdle(_workerIdleTimeout, Volatile.Read(ref _queuedCommands), Volatile.Read(ref _inFlightCommands), BuildActiveGraceWindow);
                            _stopDetail = idleInputs;
                            Program.Log($"[Gateway] worker_idle_shutdown id={workerLabel} idleTimeoutMinutes={_workerIdleTimeout.TotalMinutes} " + idleInputs);
                            StopProcess(WorkerStopReason.IdleTimeout);
                            continue;
                        }

                        if (mayRecycle && ShouldRecycleForHeap(out long wsBytes) && !sdkProgressing)
                        {
                            Program.Log($"[Gateway] worker_heap_recycle id={workerLabel} workingSetMB={wsBytes / (1024 * 1024)} thresholdMB={_heapRecycleBytes / (1024 * 1024)} — recycling idle bloated worker (eager respawn).");
                            StopProcess(WorkerStopReason.HeapRecycle);
                            continue;
                        }

                        if (Volatile.Read(ref _inFlightCommands) <= 0)
                        {
                            await Task.Delay(15000, ct);
                            continue;
                        }

                        // BUG-03: a worker that's alive but never responds to an in-flight
                        // command used to sit forever — ShouldStopForIdle refuses to reap
                        // while _inFlightCommands > 0, and the gateway op timeout only marks
                        // the operation as timed out without touching the worker itself.
                        // HasWedgedCommand only trips once a command has been unanswered past
                        // _wedgedCommandTimeout (default 15 min — far above the 45s warning
                        // below and generous enough that legitimate multi-minute builds never
                        // trigger it). Workers with no in-flight command are unaffected — this
                        // branch is only reached when _inFlightCommands > 0.
                        if (HasWedgedCommand(out var oldestAge))
                        {
                            // Progress-aware guard: a worker still EMITTING OUTPUT (applying a
                            // huge GXserver update, a long build) is slow, not wedged — only a
                            // truly hung STA call goes silent. `_lastResponse` advances on every
                            // worker stdout/stderr line, so reap only when the old in-flight
                            // command is paired with silence past WedgedSilenceSeconds. Without
                            // this, a 15-min-but-actively-progressing update was falsely killed
                            // (worker_wedged_shutdown at 15.1min while still applying an object
                            // every second).
                            double silentSec = (DateTime.UtcNow - _lastResponse).TotalSeconds;
                            if (silentSec >= WedgedSilenceSeconds)
                            {
                                // Issue #335's rule is that a shared Gateway may act only
                                // once the broker reports an election, and `mayRecycle`
                                // carries exactly that. The idle and heap branches above
                                // have carried it since #335; this branch never did, and
                                // only by accident. The log line here used to interpolate
                                // `pid={_process.Id}`, which throws for a shared Worker -
                                // a shared Gateway owns no child Process, so `_process`
                                // is null - the loop's own catch swallowed the exception,
                                // and the StopProcess below never ran. Commit 59ccc02d
                                // replaced that dereference with the shared-safe
                                // `workerLabel`, which removed the accident and made an
                                // ungated shared reap reachable: two Gateways attached to
                                // one Worker, each free to decide to kill it. The gate is
                                // not removable. Reaping a shared Worker stays with the
                                // broker's elected Gateway.
                                if (mayRecycle)
                                {
                                    Program.Log($"[Gateway] worker_wedged_shutdown id={workerLabel} oldestInFlightAgeMinutes={oldestAge.TotalMinutes:F1} silentSec={silentSec:F0} ceilingMinutes={_wedgedCommandTimeout.TotalMinutes}");
                                    StopProcess(WorkerStopReason.Wedged);
                                    continue;
                                }

                                // Observed, not elected. Deliberately NOT named
                                // `worker_wedged_shutdown`: that token is what an operator
                                // greps for to establish that a reap happened, and nothing
                                // was reaped here. Reusing it would let a second watcher's
                                // line stand in as the elected Gateway's confirmation.
                                Program.Log($"[Gateway] worker_wedged_observed id={workerLabel} oldestInFlightAgeMinutes={oldestAge.TotalMinutes:F1} silentSec={silentSec:F0} ceilingMinutes={_wedgedCommandTimeout.TotalMinutes} — silent past the ceiling, but the broker has not elected this gateway to recycle; observing only, re-checked each pass.");
                            }
                            else
                            {
                                // The `else` is load-bearing, not tidiness: before the gate
                                // the `continue` above made this line unreachable once
                                // silentSec crossed the ceiling. Without it a non-elected
                                // Gateway falls through and reports a Worker that has been
                                // silent past the ceiling as "still emitting output".
                                Program.Log($"[Gateway] worker in-flight command old ({oldestAge.TotalMinutes:F1}min) but still emitting output ({silentSec:F0}s ago) — progressing, not wedged.");
                            }
                        }

                        if ((DateTime.UtcNow - _lastResponse).TotalSeconds > 45)
                        {
                            Program.Log($"[Gateway] Warning: Worker unresponsive for 45s. Last activity: {_lastOperationInfo}. It may be processing a heavy load or a long KB operation.");
                        }
                        else
                        {
                            Program.Log("[Health] Sending Ping to Worker...");
                            try
                            {
                                var ping = new JObject
                                {
                                    ["jsonrpc"] = "2.0",
                                    ["id"] = "heartbeat",
                                    ["method"] = "ping"
                                };
                                await SendCommandAsync(ping);
                            }
                            catch (Exception exPing)
                            {
                                Program.Log($"[Health] Error sending ping: {exPing.Message}");
                            }
                        }
                    }
                }
                catch (OperationCanceledException) when (ct.IsCancellationRequested)
                {
                    break;
                }
                catch (Exception ex)
                {
                    Program.Log($"[Health] Error during health check loop: {ex.Message}");
                }

                if (ct.IsCancellationRequested) break;
                try
                {
                    await Task.Delay(15000, ct);
                }
                catch (OperationCanceledException) when (ct.IsCancellationRequested)
                {
                    break;
                }
            }
        }

        private async Task ProcessQueueAsync()
        {
            while (!_cts.Token.IsCancellationRequested)
            {
                try
                {
                    if (await _commandChannel.Reader.WaitToReadAsync(_cts.Token))
                    {
                        _commandWriterGateForTest?.Wait();
                        while (_commandChannel.Reader.TryRead(out var cmd))
                        {
                            Interlocked.Decrement(ref _queuedCommands);
                            if (cmd.Rpc == null && string.IsNullOrEmpty(cmd.Json))
                            {
                                continue;
                            }

                            // Fix 3: removed lazy Start() — on unexpected exit the pool drops this
                            // entry and a fresh WorkerProcess is created by AcquireAsync. Calling
                            // Start() from inside the queue loop caused double-spawning (tracked +
                            // orphaned worker) and bypassed the respawn-suppression path in Program.cs.
                            // If the process is not running, fail this command with a typed error
                            // so the gateway returns a clean JSON-RPC error instead of silently dropping it.
                            var fakeWorker = FakeWorkerForTest;
                            if (fakeWorker != null && cmd.Rpc != null)
                            {
                                MarkDeliveryStarted(cmd.Id ?? string.Empty);
                                JObject? fakeResponse = fakeWorker(cmd.Rpc);
                                if (fakeResponse != null)
                                    RaiseRpcResponse(fakeResponse.ToString(Formatting.None), fakeResponse);
                                continue;
                            }

                            if (!IsTransportRunning())
                            {
                                string failId = cmd.Id ?? (cmd.Rpc?["id"]?.ToString()) ?? "unknown";
                                // PERF: id rides on the queue item (JObject overload); fall
                                // back to parsing only for the legacy string shim.
                                if (failId == "unknown" && !string.IsNullOrEmpty(cmd.Json))
                                {
                                    try
                                    {
                                        var failJson = JObject.Parse(cmd.Json);
                                        failId = failJson["id"]?.ToString() ?? "unknown";
                                    }
                                    catch { }
                                }
                                Program.Log($"[Gateway] Worker not running; failing command {failId} with WorkerCrashed error.");
                                var failError = new JObject { ["code"] = -32000, ["message"] = $"Worker for KB '{Kb.Alias}' crashed/exited. Reconnect or try again." };
                                AnnotateUndeliveredFailure(failId, failError);
                                var errResponse = new JObject
                                {
                                    ["jsonrpc"] = "2.0",
                                    ["id"] = failId == "unknown" ? (JToken)JValue.CreateNull() : new JValue(failId),
                                    ["error"] = failError
                                };
                                RaiseRpcResponse(errResponse.ToString(Formatting.None), errResponse);
                                continue;
                            }

                            // PERFORMANCE: id/method ride on the queue item (JObject
                            // overload) — no re-parse of the serialized command. The
                            // legacy string shim (Id/Method null) lazily parses once.
                            string id = cmd.Id ?? (cmd.Rpc?["id"]?.ToString()) ?? "unknown";
                            string method = cmd.Method ?? (cmd.Rpc?["method"]?.ToString()) ?? "unknown";
                            if ((id == "unknown" || method == "unknown") && !string.IsNullOrEmpty(cmd.Json))
                            {
                                try
                                {
                                    var json = JObject.Parse(cmd.Json);
                                    if (id == "unknown" && json["id"] != null) id = json["id"]?.ToString() ?? "unknown";
                                    if (method == "unknown") method = json["method"]?.ToString() ?? "unknown";
                                }
                                catch { }
                            }
                            _lastOperationInfo = $"{method} (ID: {id})";
                            var countsAsActivity = !string.Equals(id, "heartbeat", StringComparison.OrdinalIgnoreCase) &&
                                                  !string.Equals(method, "ping", StringComparison.OrdinalIgnoreCase);

                            try
                            {
                                if (countsAsActivity)
                                {
                                    MarkActivity();
                                    Interlocked.Increment(ref _inFlightCommands);
                                    _supervisionTracker.TrackInFlightStart(id);
                                    if (_stateMachine.CurrentState == WorkerLifecycleState.Ready)
                                    {
                                        _stateMachine.TransitionTo(WorkerLifecycleState.Busy);
                                    }
                                }

                                await WaitForPipeReadyAsync(id, _cts.Token);

                                // Fix 7: snapshot writer under lock, write outside. Holding
                                // _processLock during the blocking WriteLine/Flush was causing
                                // deadlock risk: StopProcess() also takes _processLock and the
                                // write could block on a full pipe buffer.
                                StreamWriter? writer;
                                lock (_processLock)
                                {
                                    writer = _pipeWriter;
                                }

                                if (_sharedConnection != null)
                                {
                                    JObject sharedRpc = cmd.Rpc ?? JObject.Parse(cmd.Json ?? string.Empty);
                                    MarkDeliveryStarted(id);
                                    await _sharedConnection.SendAsync(sharedRpc, _cts.Token).ConfigureAwait(false);
                                    Program.Log($"[Gateway] Shared Worker command written to attachment: {id}");
                                }
                                else if (writer != null)
                                {
                                    MarkDeliveryStarted(id);
                                    if (cmd.Rpc != null)
                                    {
                                        using (var jsonWriter = new JsonTextWriter(writer) { CloseOutput = false })
                                        {
                                            cmd.Rpc.WriteTo(jsonWriter);
                                        }
                                        await writer.WriteLineAsync().ConfigureAwait(false);
                                    }
                                    else if (!string.IsNullOrEmpty(cmd.Json))
                                    {
                                        await writer.WriteLineAsync(cmd.Json).ConfigureAwait(false);
                                    }
                                    await writer.FlushAsync().ConfigureAwait(false);
                                    Program.Log($"[Gateway] Command written to pipe: {id}");
                                }
                                else
                                {
                                    if (countsAsActivity)
                                    {
                                        CompleteInFlight(id);
                                    }

                                    Program.Log($"[Gateway] ERROR: Cannot send command {id}, pipe not available after wait.");
                                    EmitSendFailure(id, $"Worker for KB '{Kb.Alias}' pipe unavailable after 30s wait. Try again or reconnect the worker.");
                                }
                            }
                            catch (Exception ex)
                            {
                                if (countsAsActivity)
                                {
                                    CompleteInFlight(id);
                                }

                                Program.Log($"[Gateway] IPC Send Error ({id}): {ex.Message}");
                                EmitSendFailure(id, $"Worker for KB '{Kb.Alias}' command send failed: {ex.Message}");
                            }
                        }
                    }
                }
                catch (OperationCanceledException)
                {
                    break;
                }
                catch (Exception ex)
                {
                    Program.Log($"[Gateway] Critical Error in ProcessQueueAsync: {ex.Message}");
                    try
                    {
                        await Task.Delay(1000, _cts.Token);
                    }
                    catch
                    {
                        break;
                    }
                }
            }
        }

        // Capture the process vitals that Kill/Dispose destroys (WorkingSet64 → 0, Id →
        // throws) so the crash ledger can report memory-at-death and pid even for an exit
        // observed only after teardown. Best-effort; called while the process is alive.
        private void SnapshotVitals()
        {
            try
            {
                var p = _process;
                if (p != null && !p.HasExited)
                {
                    _lastWorkingSetBytes = p.WorkingSet64;
                    _lastPid = p.Id;
                }
            }
            catch { /* process may have exited between the check and the read */ }
        }

        private static bool IsProcessRunning(Process? process)
        {
            if (process == null)
            {
                return false;
            }

            try
            {
                return !process.HasExited;
            }
            catch
            {
                return false;
            }
        }

        private bool IsTransportRunning()
        {
            if (IsSharedHostMode) return _sharedConnection?.IsConnected == true;
            return IsProcessRunning(_process);
        }

        // C5 fix: a send failure (pipe never became ready within the wait window — including
        // the TimeoutException from WaitForPipeReadyAsync — or any IPC exception while
        // writing) must surface as a JSON-RPC error response; otherwise the pending MCP
        // request hangs until its overall timeout fires. Mirrors the WorkerCrashed envelope.
        internal void EmitSendFailure(string id, string message)
        {
            var error = new JObject { ["code"] = -32000, ["message"] = message };
            AnnotateUndeliveredFailure(id, error);
            var errResponse = new JObject
            {
                ["jsonrpc"] = "2.0",
                ["id"] = id == "unknown" ? (JToken)JValue.CreateNull() : new JValue(id),
                ["error"] = error
            };
            RaiseRpcResponse(errResponse.ToString(Formatting.None), errResponse);
        }

        private async Task WaitForPipeReadyAsync(string id, CancellationToken cancellationToken)
        {
            if (IsSharedHostMode)
            {
                if (_sharedConnection?.IsConnected == true) return;
                throw new IOException($"Shared Worker attachment is not connected for command {id}.");
            }
            Task pipeReadyTask;
            lock (_processLock)
            {
                if (_pipeWriter != null)
                {
                    return;
                }

                pipeReadyTask = _pipeReady.Task;
            }

            using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
            timeoutCts.CancelAfter(TimeSpan.FromSeconds(30));
            var cancellationTask = Task.Delay(Timeout.Infinite, timeoutCts.Token);
            var completed = await Task.WhenAny(pipeReadyTask, cancellationTask);
            if (completed != pipeReadyTask)
            {
                throw new TimeoutException($"Worker pipe was not ready in time for command {id}.");
            }
        }

        public static void KillOrphanGateways(string? kbPath = null)
        {
            try
            {
                int currentPid = Environment.ProcessId;
                string[] targets = { "GxMcp.Gateway", "GxMcp.Worker" };

                foreach (var name in targets)
                {
                    foreach (var proc in Process.GetProcessesByName(name))
                    {
                        if (proc.Id == currentPid)
                        {
                            continue;
                        }

                        try
                        {
                            Program.Log($"[Gateway] Killing orphan {name} (PID {proc.Id})...");
                            proc.Kill(true);
                            proc.WaitForExit(3000);
                            Thread.Sleep(200);
                        }
                        catch
                        {
                        }
                    }
                }

                foreach (var proc in Process.GetProcessesByName("dotnet"))
                {
                    if (proc.Id == currentPid)
                    {
                        continue;
                    }

                    try
                    {
                        string cmdLine = GetCommandLine(proc);
                        if (string.IsNullOrEmpty(cmdLine))
                        {
                            continue;
                        }

                        bool isOurs =
                            cmdLine.Contains("GxMcp.Gateway.dll", StringComparison.OrdinalIgnoreCase) ||
                            cmdLine.Contains("GxMcp.Worker.dll", StringComparison.OrdinalIgnoreCase);

                        if (isOurs)
                        {
                            Program.Log($"[Gateway] Killing orphan dotnet-mcp (PID {proc.Id}, Cmd: {cmdLine})...");
                            proc.Kill(true);
                            proc.WaitForExit(3000);
                            Thread.Sleep(200);
                        }
                    }
                    catch
                    {
                    }
                }
            }
            catch
            {
            }
        }

        /// <summary>
        /// FR#19: locate an existing GxMcp.Worker process bound to the given KB by
        /// scanning the Win32_Process command-line for "--kb &lt;kbPath&gt;". Used when
        /// our own spawn lost the single-instance race (exit code 17) so we can
        /// surface the live worker's PID to operators rather than thrashing on the
        /// lock. Returns null when no match is found.
        /// </summary>
        public static int? FindExistingWorkerPidForKb(string kbPath)
        {
            if (string.IsNullOrWhiteSpace(kbPath)) return null;
            string norm = kbPath.Trim().TrimEnd('\\', '/').ToLowerInvariant();
            try
            {
                foreach (var proc in Process.GetProcessesByName("GxMcp.Worker"))
                {
                    try
                    {
                        string cmd = GetCommandLine(proc);
                        if (string.IsNullOrEmpty(cmd)) continue;
                        if (CommandLineTargetsKb(cmd, norm)) return proc.Id;
                    }
                    catch (Exception ex)
                    {
                        Program.Log($"[Gateway] FindExistingWorkerPidForKb: probe pid={proc.Id} failed: {ex.Message}");
                    }
                }
            }
            catch (Exception ex)
            {
                Program.Log($"[Gateway] FindExistingWorkerPidForKb: enumeration failed: {ex.Message}");
            }
            return null;
        }

        // BUG-fix: a bare Contains(norm) match falsely matches when one KB path is a
        // prefix of another (C:\KBs\Foo vs C:\KBs\FooBar), so starting Foo's worker
        // would reap FooBar's live worker. Workers are spawned with --kb "<path>"
        // (see Start()), so extract that argument's value and compare it, normalized
        // the same way (trim, strip trailing separators, lowercase), by whole path.
        internal static bool CommandLineTargetsKb(string commandLine, string normalizedKbPath)
        {
            if (string.IsNullOrEmpty(commandLine) || string.IsNullOrEmpty(normalizedKbPath)) return false;
            string cmd = commandLine.ToLowerInvariant();

            int idx = cmd.IndexOf("--kb", StringComparison.Ordinal);
            while (idx >= 0)
            {
                int p = idx + 4;
                while (p < cmd.Length && (cmd[p] == ' ' || cmd[p] == '\t' || cmd[p] == '=')) p++;
                string value;
                if (p < cmd.Length && cmd[p] == '"')
                {
                    int end = cmd.IndexOf('"', p + 1);
                    value = end > p ? cmd.Substring(p + 1, end - p - 1) : cmd.Substring(p + 1);
                }
                else
                {
                    int end = p;
                    while (end < cmd.Length && cmd[end] != ' ' && cmd[end] != '\t') end++;
                    value = cmd.Substring(p, end - p);
                }
                value = value.Trim().TrimEnd('\\', '/');
                if (value == normalizedKbPath) return true;
                idx = cmd.IndexOf("--kb", idx + 4, StringComparison.Ordinal);
            }
            return false;
        }

        private static string GetCommandLine(Process process)
        {
            try
            {
                using var searcher = new ManagementObjectSearcher("SELECT CommandLine FROM Win32_Process WHERE ProcessId = " + process.Id);
                using var objects = searcher.Get();
                foreach (var obj in objects)
                {
                    return obj["CommandLine"]?.ToString() ?? string.Empty;
                }
            }
            catch
            {
            }

            return string.Empty;
        }

        private void WireSharedConnectionEvents(SharedWorkerConnection connection)
        {
            connection.LineReceived += line =>
            {
                _lastResponse = DateTime.UtcNow;
                try
                {
                    HandleWorkerRpcResponse(line, out JObject? parsed);
                    if (parsed != null) RaiseRpcResponse(line, parsed);
                }
                catch (Exception ex) { Program.Log("[Gateway] shared Worker response handling failed: " + ex.Message); }
            };
            connection.SupervisionReceived += supervision =>
            {
                try { ObserveSharedSupervision(supervision); }
                catch (Exception ex) { Program.Log("[Gateway] shared supervision report handling failed: " + ex.Message); }
            };
            connection.Disconnected += failure =>
            {
                if (_cts.IsCancellationRequested) return;
                ObserveFailureDiagnostic(failure?.ToString());
                ObserveStartupDiagnostic(failure?.Message);
                Volatile.Write(ref _exitConfirmed, 1);
                FireWorkerExitedOnce(WorkerStopReason.None);
            };
            connection.WorkerRestarted += diagnostic => ObserveFailureDiagnostic("shared Worker child restarted: " + (string.IsNullOrWhiteSpace(diagnostic) ? "no failure detail" : diagnostic));
        }

        private void StartShared(string workerPath, string workerInstallationPath, string workerDriver, string workerMajor, string? legacyProvider)
        {
            var watch = System.Diagnostics.Stopwatch.StartNew();
            _stateMachine.TransitionTo(WorkerLifecycleState.PipeConnecting);
            SpawnedExePath = workerPath;
            try { SpawnedExeBuiltAtUtc = File.GetLastWriteTimeUtc(workerPath); } catch { SpawnedExeBuiltAtUtc = null; }
            SharedWorkerConnection? connection = null;
            try
            {
                connection = SharedWorkerHostLauncher.Connect(_config, Kb, workerPath,
                    workerInstallationPath ?? string.Empty, workerDriver, workerMajor, legacyProvider);
                _sharedIdentity = SharedWorkerIdentity.Create(workerPath, Kb.Path, workerInstallationPath, workerDriver, workerMajor, Configuration.CurrentConfigPath);
                _sharedConnection = connection;
                _stateMachine.TransitionTo(WorkerLifecycleState.SdkInitializing);
                WireSharedConnectionEvents(connection);
                // The v2 Connect sequence returns only after the readiness wait, and readiness can be observed
                // through the registry record rather than the attach acknowledgement.
                if (connection.IsSdkReady && _sdkReady.TrySetResult(true))
                    _stateMachine.TransitionTo(WorkerLifecycleState.Ready);
                _lastPid = connection.WorkerPid ?? 0;
                SpawnedAtUtc = DateTime.UtcNow;
                watch.Stop();
                Interlocked.Exchange(ref _spawnMs, watch.ElapsedMilliseconds);
                _pipeReady.TrySetResult(true);
                Program.Log($"[Gateway] shared_worker_attached hostPid={connection.HostPid} workerPid={connection.WorkerPid} attachId={connection.AttachId} generation={connection.Generation} attachMs={watch.ElapsedMilliseconds}");
            }
            catch (Exception ex)
            {
                ObserveFailureDiagnostic(ex.ToString());
                try { connection?.Dispose(); } catch { }
                _sharedConnection = null;
                _sharedIdentity = null;
                _pipeReady.TrySetException(new IOException("Shared Worker attachment failed."));
                throw;
            }
        }

        public void Start()
        {
            lock (_processLock)
            {
                if (_isStarting || IsProcessRunning(_process) || (_sharedConnection?.IsConnected == true))
                {
                    return;
                }

                _stateMachine.TransitionTo(WorkerLifecycleState.Starting);
            }

            try
            {
                _stopReason = WorkerStopReason.None;
                _stopDetail = null;
                _startupDiagnostic = null;
                _lastFailureDiagnostic = null;
                Volatile.Write(ref _exitConfirmed, 0);
                MarkActivity();
                // Publish the readiness sources under the lock: StopProcess /
                // WaitForPipeReadyAsync read these same fields under _processLock, and
                // a concurrent stop (idle-timeout / health-check thread) must never
                // observe a half-updated field set.
                lock (_processLock)
                {
                    _pipeReady = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
                    _sdkReady = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
                }

                string baseDir = AppDomain.CurrentDomain.BaseDirectory;
                WorkerExecutableResolution res = ResolveWorkerExecutable(_config, baseDir);

                if (res.ResolvedPath == null)
                {
                    // issue #112: enumerate every candidate so the operator can see exactly
                    // what was checked — and that a broken npm/npx extraction (empty
                    // publish/worker/) or a stale config value is the cause.
                    throw new FileNotFoundException(
                        "Worker NOT FOUND. Configured GeneXus.WorkerExecutable: '"
                        + (string.IsNullOrWhiteSpace(res.ConfiguredPath) ? "(not set)" : res.ConfiguredPath)
                        + "'. Locations checked: " + string.Join("; ", res.TriedPaths)
                        + ". If this install came from npm/npx, the package extraction may be incomplete — fix with: "
                        + "npm cache clean --force && npm uninstall -g genexus-mcp && npm install -g genexus-mcp@latest (or npx genexus-mcp@latest init).");
                }

                string workerPath = res.ResolvedPath;

                // Fail before creating a process for a major that the explicit
                // compatibility catalog rejects. The Worker still performs the
                // authoritative manifest/fingerprint validation; this preflight
                // only prevents a deterministic unsupported-major respawn loop.
                string? workerInstallationPath = string.IsNullOrWhiteSpace(Kb.InstallationPath)
                    ? _config.GeneXus?.InstallationPath
                    : Kb.InstallationPath;
                var sdkProbe = WorkerSdkCompatibilityProbe.Check(workerInstallationPath);
                if (sdkProbe.IsRejected)
                {
                    ObserveStartupDiagnostic(sdkProbe.Diagnostic);
                    throw new InvalidOperationException(sdkProbe.Diagnostic);
                }

                string workerDriver = string.IsNullOrWhiteSpace(Kb.Driver)
                    ? (sdkProbe.Driver ?? "native-sdk")
                    : Kb.Driver!;
                EffectiveDriver = workerDriver;
                string workerMajor = string.IsNullOrWhiteSpace(Kb.Major)
                    ? (sdkProbe.Major ?? string.Empty)
                    : Kb.Major!;
                if (!string.IsNullOrWhiteSpace(Kb.Driver)
                    && !string.IsNullOrWhiteSpace(sdkProbe.Driver)
                    && !string.Equals(Kb.Driver, sdkProbe.Driver, StringComparison.OrdinalIgnoreCase))
                {
                    string mismatch = $"GXMCP_KB_DRIVER_MISMATCH kb={Kb.Alias} requested={Kb.Driver} detected={sdkProbe.Driver} major={sdkProbe.Major}";
                    ObserveStartupDiagnostic(mismatch);
                    throw new InvalidOperationException(mismatch);
                }

                string? profileWorker = SelectSdkProfileWorker(workerPath, workerMajor, out string? profileDiagnostic);
                if (profileWorker == null)
                {
                    ObserveStartupDiagnostic(profileDiagnostic!);
                    throw new InvalidOperationException(profileDiagnostic);
                }
                workerPath = profileWorker;

                string? legacyProvider = null;
                if (string.Equals(workerDriver, "com-gxpublic", StringComparison.OrdinalIgnoreCase)
                    && (string.IsNullOrWhiteSpace(workerInstallationPath) || !Directory.Exists(workerInstallationPath)))
                {
                    string diagnostic = $"GXMCP_LEGACY_INSTALLATION_NOT_FOUND kb={Kb.Alias} major={workerMajor} path="
                        + (string.IsNullOrWhiteSpace(workerInstallationPath) ? "<missing>" : workerInstallationPath);
                    ObserveStartupDiagnostic(diagnostic);
                    throw new InvalidOperationException(diagnostic);
                }
                if (string.Equals(workerDriver, "com-gxpublic", StringComparison.OrdinalIgnoreCase)
                    && !WorkerSdkCompatibilityProbeResult.TryFindLegacyProvider(workerMajor, out legacyProvider))
                {
                    string diagnostic = $"GXMCP_GXPUBLIC_PROVIDER_NOT_REGISTERED kb={Kb.Alias} major={workerMajor}. Register a matching 32-bit GXPublic provider before opening this legacy KB.";
                    ObserveStartupDiagnostic(diagnostic);
                    throw new InvalidOperationException(diagnostic);
                }

                if (IsSharedHostMode)
                {
                    StartShared(workerPath, workerInstallationPath ?? string.Empty, workerDriver, workerMajor, legacyProvider);

                    // Issue #335: shared startup used to return here, before the health
                    // task was installed at the end of the isolated path. So a shared
                    // Worker had no supervision at all - no vitals, no idle reap, no heap
                    // recycle, no stall detection - which is precisely the Worker the
                    // isolation and heap-pressure settings were written for. Installed
                    // here as well; the loop below is now able to run without a local
                    // Process, because in shared mode the broker reports the child's
                    // state and a shared Gateway owns neither the process nor the SDK lane.
                    EnsureHealthCheckTask();
                    return;
                }

                _ownershipLease = WorkerOwnershipRegistry.Acquire(workerPath, Kb.Path);

                SpawnedExePath = workerPath;
                try { SpawnedExeBuiltAtUtc = File.GetLastWriteTimeUtc(workerPath); } catch { SpawnedExeBuiltAtUtc = null; }

                var startInfo = new ProcessStartInfo
                {
                    FileName = workerPath,
                    WorkingDirectory = Path.GetDirectoryName(workerPath) ?? string.Empty,
                    RedirectStandardInput = true,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                    StandardInputEncoding = System.Text.Encoding.UTF8,
                    StandardOutputEncoding = System.Text.Encoding.UTF8,
                    StandardErrorEncoding = System.Text.Encoding.UTF8,
                    UseShellExecute = false,
                    CreateNoWindow = true
                };

                string kbPath = Kb.Path;
                startInfo.Arguments = $"--kb \"{kbPath}\"";
                startInfo.EnvironmentVariables["GX_PROGRAM_DIR"] = workerInstallationPath ?? string.Empty;
                startInfo.EnvironmentVariables["GXMCP_DRIVER"] = workerDriver;
                startInfo.EnvironmentVariables["GXMCP_TARGET_MAJOR"] = workerMajor;
                if (!string.IsNullOrWhiteSpace(legacyProvider))
                    startInfo.EnvironmentVariables["GXMCP_GXPUBLIC_PROVIDER"] = legacyProvider;
                // GX_KB_PATH is always derived from the gateway-owned handle.
                startInfo.EnvironmentVariables["GX_KB_PATH"] = kbPath;
                startInfo.EnvironmentVariables["GXMCP_STATE_SCOPE_ID"] = StateScope.ProcessScopeId.ToString();
                startInfo.EnvironmentVariables["GXMCP_KB_ID"] = Kb.KbId;
                startInfo.EnvironmentVariables["GXMCP_KB_GENERATION"] = Kb.ContextGeneration.ToString(System.Globalization.CultureInfo.InvariantCulture);
                startInfo.EnvironmentVariables["GXMCP_OPERATIONAL_STATE_KEY"] =
                    new OperationalStateKey(StateScope.ProcessScopeId, Kb.KbId, Kb.ContextGeneration).Token;
                string scopedOperationalDir = Path.GetDirectoryName(CrashLedger.ResolveScopedPath(StateScope.ProcessScopeId, Kb.KbId, Kb.ContextGeneration))!;
                startInfo.EnvironmentVariables["GXMCP_LOG_DIR"] = scopedOperationalDir;
                // The Worker must read/write the same durable jobs file as the
                // Gateway during soft reload; the operational key alone hashes to
                // a different legacy state root.
                string scopedJobsDir = Path.GetDirectoryName(StateScope.Create(id: StateScope.ProcessScopeId)
                    .JobsPath(Kb.KbId, Kb.ContextGeneration))!;
                startInfo.EnvironmentVariables["GXMCP_JOBS_DIR"] = scopedJobsDir;
                startInfo.EnvironmentVariables["GXMCP_CRASH_LEDGER_PATH"] = Path.Combine(scopedOperationalDir, "crash-ledger.jsonl");
                if (!string.IsNullOrWhiteSpace(_config.Server?.ArtifactOutputDirectory))
                {
                    // The Worker adds its KB identity below this root. Do not pass a
                    // KB-specific path here: the same configured root is safe for every
                    // worker because the Worker resolves the per-KB scope.
                    startInfo.EnvironmentVariables["GXMCP_ARTIFACT_OUTPUT_DIR"] = _config.Server.ArtifactOutputDirectory;
                }
                if (_config.Server != null)
                {
                    if (_config.Server.SourceStoreMaxMB > 0)
                        startInfo.EnvironmentVariables["GXMCP_SOURCE_STORE_MAX_MB"] = _config.Server.SourceStoreMaxMB.ToString(System.Globalization.CultureInfo.InvariantCulture);
                    if (!string.IsNullOrWhiteSpace(_config.Server.SourceStoreBackfill))
                        startInfo.EnvironmentVariables["GXMCP_SOURCE_STORE_BACKFILL"] = _config.Server.SourceStoreBackfill;
                }
                // v2.8.5: hand the worker the authoritative server version so
                // genexus_doctor reports the same number as whoami (the worker
                // assembly version can lag the package version between releases).
                startInfo.EnvironmentVariables["GXMCP_SERVER_VERSION"] = McpRouter.ServerVersion;
                // Preview CLI resolution needs the MCP profile as a source of
                // configuration, but the Worker otherwise only receives --kb.
                // Forward the already-resolved absolute profile path so relative
                // axiCli values are resolved against the profile file, not CWD.
                if (!string.IsNullOrWhiteSpace(Configuration.CurrentConfigPath))
                    startInfo.EnvironmentVariables["GXMCP_PROFILE_CONFIG_PATH"] = Configuration.CurrentConfigPath;
                startInfo.EnvironmentVariables["GX_SHADOW_PATH"] = _config.Environment?.GX_SHADOW_PATH ?? Path.Combine(kbPath, ".gx_mirror");
                startInfo.EnvironmentVariables["PATH"] = (workerInstallationPath ?? string.Empty) + ";" + Environment.GetEnvironmentVariable("PATH");

                // Forward any GXMCP_* env vars from the gateway process to the worker.
                // Lets benchmarks / opt-outs (GXMCP_BUILD_COMPILE_ONLY, GXMCP_INPROCESS_BUILD_FASTPATH,
                // GXMCP_BUILD_PROFILE, GXMCP_REAP_ORPHAN_MSBUILD, ...) be set on the gateway and
                // automatically reach the worker without editing config files.
                try
                {
                    foreach (System.Collections.DictionaryEntry entry in Environment.GetEnvironmentVariables())
                    {
                        string? key = entry.Key?.ToString();
                        if (!string.IsNullOrEmpty(key)
                            && key.StartsWith("GXMCP_", StringComparison.OrdinalIgnoreCase)
                            && !startInfo.EnvironmentVariables.ContainsKey(key))
                        {
                            startInfo.EnvironmentVariables[key] = entry.Value?.ToString() ?? string.Empty;
                        }
                    }
                }
                catch { /* env forwarding is best-effort */ }

                // Swap the process handle under the lock so a concurrent StopProcess
                // can't dispose/null _process mid-assignment.
                lock (_processLock)
                {
                if (_process != null)
                {
                    try
                    {
                        _process.Dispose();
                    }
                    catch
                    {
                    }
                }

                _process = new Process { StartInfo = startInfo };
                _process.EnableRaisingEvents = true;
                _process.Exited += (s, e) =>
                {
                    var exitedProcess = s as Process;
                    int exitCode = -1;
                    try
                    {
                        exitCode = exitedProcess?.ExitCode ?? -1;
                    }
                    catch
                    {
                    }
                    _lastExitCode = exitCode;
                    Volatile.Write(ref _exitConfirmed, 1);

                    // FR#19: exit code 17 means a sibling worker already serves this KB
                    // (single-instance reject). Don't respawn — the live worker is authoritative.
                    bool busyReject = exitCode == 17;

                    // Capture the stop reason set before Kill; upgrade to BusyReject if the
                    // exit code says so (can override an earlier "none").
                    WorkerStopReason reason = _stopReason;
                    if (busyReject) reason = WorkerStopReason.BusyReject;
                    else if (IsSdkCompatibilityFailure(_startupDiagnostic)) reason = WorkerStopReason.SdkCompatibilityRejected;

                    Program.Log($"[Gateway] Worker process EXITED with code {exitCode}. reason={reason}");

                    // SINGLE RESPAWN AUTHORITY. The WorkerPool owns the worker lifecycle:
                    // firing OnWorkerExited lets the pool drop this KB's entry and spawn
                    // exactly ONE replacement (Program's eager-respawn handler, or the lazy
                    // AcquireAsync path on the next call). The WorkerProcess deliberately does
                    // NOT also restart itself in place. Having both paths active spawned two
                    // live processes per exit — one tracked by the pool, one orphaned-but-alive
                    // — which compounded into a runaway worker-process explosion (a real memory
                    // leak: hundreds of GxMcp.Worker for a single KB). Ownership is now released
                    // before the pool is notified, so a replacement can reserve the same scope.
                    FireWorkerExitedOnce(reason);
                };
                }

                _spawnWatch = System.Diagnostics.Stopwatch.StartNew();
                _sdkInitWatch = System.Diagnostics.Stopwatch.StartNew();

                for (int attempt = 1; attempt <= 10; attempt++)
                {
                    try
                    {
                        _process.Start();
                        _lastPid = _process.Id;
                        _ownershipLease.SetWorker(_process);
                        SpawnedAtUtc = DateTime.UtcNow;
                        _spawnWatch.Stop();
                        System.Threading.Interlocked.Exchange(ref _spawnMs, _spawnWatch.ElapsedMilliseconds);
                        Program.Log($"[Gateway] worker_spawned pid={_process.Id} spawnMs={_spawnWatch.ElapsedMilliseconds} attempt={attempt} idleTimeoutMinutes={_workerIdleTimeout.TotalMinutes}");
                        break;
                    }
                    catch (System.ComponentModel.Win32Exception ex) when (ex.NativeErrorCode == 5)
                    {
                        if (attempt == 10)
                        {
                            Program.Log($"[Gateway] Access denied (5) when starting worker. Attempt {attempt}/10. Giving up.");
                            throw;
                        }

                        // PERFORMANCE (G-M6): exponential backoff (100, 200, 400, 800, 1000…ms)
                        // with up-to-50% jitter. Total worst-case wait drops from 9s of flat
                        // 1-second sleeps to ~4.6s, and the FIRST retry fires 10× sooner.
                        int baseMs = Math.Min(1000, 100 << Math.Min(attempt - 1, 4));
                        int jitterMs;
                        lock (_jitterLock) { jitterMs = _jitter.Next(0, baseMs / 2 + 1); }
                        int sleepMs = baseMs + jitterMs;
                        Program.Log($"[Gateway] Access denied (5) when starting worker. Attempt {attempt}/10. File might be locked. Retrying in {sleepMs}ms...");
                        // Fix 7: replaced Thread.Sleep (blocks worker thread) with async delay.
                        Task.Delay(sleepMs).GetAwaiter().GetResult();
                    }
                }

                _process.OutputDataReceived += (sender, e) =>
                {
                    if (!string.IsNullOrEmpty(e.Data))
                    {
                        _lastResponse = DateTime.UtcNow;
                        ObserveStartupDiagnostic(e.Data);
                        if (_sdkInitWatch != null && _sdkInitWatch.IsRunning &&
                            e.Data.Contains("Full SDK Initialization SUCCESS"))
                        {
                            _sdkInitWatch.Stop();
                            System.Threading.Interlocked.Exchange(ref _sdkInitMs, _sdkInitWatch.ElapsedMilliseconds);
                            Program.Log($"[Gateway] worker_sdk_init pid={_process?.Id} sdkInitMs={_sdkInitWatch.ElapsedMilliseconds}");
                        }
                        if (e.Data.TrimStart().StartsWith("{") && e.Data.Contains("\"jsonrpc\""))
                        {
                            // PERF (perf-review): HandleWorkerRpcResponse already parsed the
                            // line to route it — pass the parsed JObject down with the raw
                            // string instead of making the gateway handlers parse it again
                            // (was 3 full JObject.Parse per response, now 1).
                            HandleWorkerRpcResponse(e.Data, out var parsed);
                            // parsed is null only when the line failed to parse; the
                            // handler is null-tolerant (falls back to its own parse).
                            RaiseRpcResponse(e.Data, parsed!);
                        }
                        else
                        {
                            Program.Log($"[Worker] {e.Data}");
                        }
                    }
                };

                _process.ErrorDataReceived += (sender, e) =>
                {
                    if (!string.IsNullOrEmpty(e.Data))
                    {
                        _lastResponse = DateTime.UtcNow;
                        ObserveStartupDiagnostic(e.Data);
                        Program.Log($"[Worker-Err] {e.Data}");
                    }
                };

                _process.BeginOutputReadLine();
                _process.BeginErrorReadLine();
                lock (_processLock)
                {
                    _pipeWriter = _process.StandardInput;
                    _pipeWriter.AutoFlush = true;
                }
                Program.Log("[Gateway] Worker stdio command channel initialized.");
                _stateMachine.TransitionTo(WorkerLifecycleState.SdkInitializing);
                _pipeReady.TrySetResult(true);

                if (_healthCheckTask == null || _healthCheckTask.IsCompleted)
                {
                    EnsureHealthCheckTask();
                }
            }
            catch (Exception ex)
            {
                ObserveFailureDiagnostic(ex.ToString());
                ObserveStartupDiagnostic(ex.Message);
                try
                {
                    if (IsProcessRunning(_process)) _process!.Kill(true);
                }
                catch { }
                _ownershipLease?.Dispose();
                _ownershipLease = null;
                throw;
            }
            finally
            {
                lock (_processLock)
                {
                    if (_stateMachine.CurrentState == WorkerLifecycleState.Starting)
                    {
                        _stateMachine.TransitionTo(WorkerLifecycleState.Crashed);
                    }
                }
            }
        }

        // PERFORMANCE (perf-review): JObject overload reads id/method off the tree we
        // already have and enqueues the serialized payload once — the old path
        // serialized then JObject.Parse'd the string back on the write side just to
        // recover those two fields. Large payloads (genexus_edit with many targets)
        // paid that second full-tree parse on every call.
        public async Task SendCommandAsync(JObject rpc)
        {
            string? id = rpc["id"]?.ToString();
            string? method = rpc["method"]?.ToString();
            // Track before the stopping check: either this call observes the stop and
            // refuses, or the exit notification observes the id and reports it undelivered.
            if (id != null) _undeliveredCommandIds[id] = 0;
            Interlocked.Increment(ref _queuedCommands);
            if (Volatile.Read(ref _stopping) != 0)
            {
                Interlocked.Decrement(ref _queuedCommands);
                if (id != null) _undeliveredCommandIds.TryRemove(id, out _);
                throw new WorkerCommandNotDeliveredException(Kb.Alias, id);
            }
            try
            {
                await EnqueueCommandAsync(new QueuedCommand(null, rpc, id, method), id, method);
            }
            catch (WorkerCommandQueueFullException)
            {
                if (id != null) _undeliveredCommandIds.TryRemove(id, out _);
                throw;
            }
        }

        /// <summary>True when the stop of this Worker has begun; it accepts no more commands.</summary>
        public bool IsStopping => Volatile.Read(ref _stopping) != 0;

        /// <summary>
        /// Issue #692: true when <paramref name="id"/> was accepted but no byte of it was
        /// written to the Worker, so the Worker cannot have executed it.
        /// </summary>
        internal bool IsCommandUndelivered(string id) => _undeliveredCommandIds.ContainsKey(id);

        /// <summary>
        /// RFC #854: the Gateway-side wait for a pending request. Isolated_Mode returns
        /// <paramref name="baseTimeoutMs"/> unchanged. In Shared_Host_Mode the broker may
        /// hold an SDK_Operation in its Request_Queue for up to the effective queue wait
        /// before it starts it, and it guarantees a terminal outcome within that wait, so
        /// the timeout of an SDK_Operation is extended by
        /// <see cref="Configuration.EffectiveSharedHost"/>'s queue wait, saturating at
        /// <see cref="int.MaxValue"/>. A non-SDK command and a base timeout of zero or
        /// less (no timeout) are unchanged.
        /// </summary>
        internal int ResolvePendingTimeoutMs(int baseTimeoutMs, bool isSdkOperation)
        {
            if (!IsSharedHostMode || !isSdkOperation || baseTimeoutMs <= 0) return baseTimeoutMs;
            long queueWaitMs = Math.Max(0, _config.EffectiveSharedHost?.QueueWaitMs ?? 0);
            long extended = baseTimeoutMs + queueWaitMs;
            return extended >= int.MaxValue ? int.MaxValue : (int)extended;
        }

        /// <summary>
        /// RFC #854, Requirement 12 criterion 4: the JSON-RPC error for a request written to
        /// the shared-host pipe and unanswered when the host disconnected. The Gateway cannot
        /// know whether the broker had released the request to the child, so every request
        /// written to the pipe counts as delivered. <c>data</c> is the catalog row for
        /// <c>SHARED_WORKER_RESTARTED</c>, so <c>retryable</c> follows the command's
        /// Operation_Class (unknown commands are Write, never retryable), plus
        /// <c>reconcileRequired</c> for a command that may have changed the KB. The message
        /// keeps the "crashed/exited" marker that the retry-safe read path recognises.
        /// </summary>
        internal static JObject BuildSharedHostDisconnectError(string kbAlias, string? method, string? action, int queueWaitMs)
        {
            JObject data = ConcurrencyErrorCatalog.Build(
                ConcurrencyErrorCatalog.SharedWorkerRestarted,
                null,
                new ConcurrencyErrorFields
                {
                    DispatchState = ConcurrencyDispatchState.DeliveredUnanswered,
                    OperationClass = WorkerCommandCatalog.Classify(method, action),
                    QueueWaitMs = queueWaitMs
                });
            bool retryable = data.Value<bool?>("retryable") == true;
            data["reconcileRequired"] = !retryable;
            string message = retryable
                ? $"Shared Worker host for KB '{kbAlias}' crashed/exited after the command was written to it and before it answered. The command is a read and may be retried."
                : $"Shared Worker host for KB '{kbAlias}' crashed/exited after the command was written to it and before it answered; it may have executed. Read the target back before retrying.";
            return new JObject
            {
                ["code"] = -32603,
                ["message"] = message,
                ["data"] = data
            };
        }

        /// <summary>Completes once this Worker's exit has been reported to subscribers.</summary>
        internal Task ExitNotifiedTask => _exitNotifiedSignal.Task;

        private void MarkDeliveryStarted(string id) => _undeliveredCommandIds.TryRemove(id, out _);

        // A Gateway-generated failure for a command that never started to be written is
        // marked not-delivered, so the dispatcher may send it to a replacement Worker.
        private void AnnotateUndeliveredFailure(string id, JObject error)
        {
            if (!_undeliveredCommandIds.TryRemove(id, out _)) return;
            error["data"] = new JObject { ["dispatchState"] = WorkerDispatchState.NotDelivered };
        }

        // Compatibility shim (no production caller after the JObject overload was
        // introduced). The consumer lazily parses only when Id/Method are null.
        public async Task SendCommandAsync(string jsonRpc)
        {
            Interlocked.Increment(ref _queuedCommands);
            await EnqueueCommandAsync(new QueuedCommand(jsonRpc, null, null, null), null, null);
        }

        /// <summary>
        /// Writes to the bounded command channel, waiting up to
        /// <see cref="CommandQueueEnqueueTimeout"/> for room.
        ///
        /// <para>
        /// Issue #369. On expiry the command is refused with
        /// <see cref="WorkerCommandQueueFullException"/> instead of being buffered
        /// indefinitely. The queued-command counter is decremented on the refusal, because
        /// the increment above has already happened: refusing without the decrement would
        /// leak queue depth for a command that was never enqueued.
        /// </para>
        ///
        /// <para>
        /// Only the timeout is caught. The channel is never completed, so there is no
        /// closed-channel case to handle - and if one is ever introduced it must not be
        /// reported as "queue full", because a completed channel means the Worker is gone,
        /// which is a different failure with a different remedy.
        /// </para>
        /// </summary>
        private async Task EnqueueCommandAsync(QueuedCommand cmd, string? id, string? method)
        {
            var enqueueTimeout = CommandEnqueueTimeout;
            using var timeout = new CancellationTokenSource(enqueueTimeout);
            try
            {
                await _commandChannel.Writer.WriteAsync(cmd, timeout.Token).ConfigureAwait(false);
            }
            catch (OperationCanceledException)
            {
                Interlocked.Decrement(ref _queuedCommands);
                throw new WorkerCommandQueueFullException(Kb.Alias, id, method,
                    CommandChannelCapacity, enqueueTimeout.TotalMilliseconds);
            }
        }

        public void Stop() => StopWithReason(WorkerStopReason.GatewayShutdown);

        /// <summary>
        /// Waits asynchronously for the underlying OS process to exit.
        /// Completes immediately if the process is already exited or was never started.
        /// Throws <see cref="OperationCanceledException"/> if <paramref name="ct"/> fires.
        /// </summary>
        public Task WaitForExitAsync(CancellationToken ct = default)
        {
            Process? p;
            lock (_processLock) { p = _process; }
            if (p == null) return Task.CompletedTask;
            try { if (p.HasExited) return Task.CompletedTask; } catch { return Task.CompletedTask; }

            var tcs = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
            p.Exited += (_, __) => tcs.TrySetResult(true);
            // Double-check after wiring the event — process may have exited between the
            // HasExited check above and Exited subscription.
            try { if (p.HasExited) tcs.TrySetResult(true); } catch { tcs.TrySetResult(true); }

            if (ct == CancellationToken.None) return tcs.Task;
            var reg = ct.Register(() => tcs.TrySetCanceled());
            return tcs.Task.ContinueWith(_ => { try { reg.Dispose(); } catch { } return _; },
                TaskContinuationOptions.ExecuteSynchronously).Unwrap();
        }

        public void StopWithReason(WorkerStopReason reason)
        {
            var failure = StopFailureForTest?.Invoke(reason);
            if (failure != null)
            {
                try { _cts.Cancel(); } catch (ObjectDisposedException) { }
                throw failure;
            }
            StopProcess(reason);
        }

        private void ObserveStartupDiagnostic(string? line)
        {
            if (string.IsNullOrWhiteSpace(line)) return;
            bool fatal = line.IndexOf("Main FATAL:", StringComparison.OrdinalIgnoreCase) >= 0;
            if (fatal || line.IndexOf("GXMCP_SDK_", StringComparison.OrdinalIgnoreCase) >= 0)
            {
                string candidate = line.Trim();
                if (string.IsNullOrWhiteSpace(_startupDiagnostic)) _startupDiagnostic = candidate;
                else if (_startupDiagnostic.IndexOf(candidate, StringComparison.OrdinalIgnoreCase) < 0)
                    _startupDiagnostic += Environment.NewLine + candidate;
                if (fatal || SdkDiagnosticClassifier.IsFatalDiagnostic(candidate))
                {
                    ObserveFailureDiagnostic(candidate);
                    FailPendingStartup(candidate);
                }
            }
        }

        internal void ObserveWorkerOutputForTest(string line) => ObserveStartupDiagnostic(line);

        private void FailPendingStartup(string diagnostic)
        {
            if (_sdkReady.TrySetException(new InvalidOperationException(diagnostic)))
                _ = _sdkReady.Task.Exception; // A Worker can exit without a caller awaiting startup.
        }

        private void ObserveFailureDiagnostic(string? line)
        {
            if (string.IsNullOrWhiteSpace(line)) return;
            string candidate = line.Trim();
            if (candidate.Length > 4096)
                candidate = candidate.Substring(0, 4096) + "…";
            if (string.IsNullOrWhiteSpace(_lastFailureDiagnostic))
            {
                _lastFailureDiagnostic = candidate;
                return;
            }
            if (_lastFailureDiagnostic.IndexOf(candidate, StringComparison.OrdinalIgnoreCase) >= 0) return;
            string combined = _lastFailureDiagnostic + Environment.NewLine + candidate;
            _lastFailureDiagnostic = combined.Length <= 8192
                ? combined
                : combined.Substring(0, 8192) + "…";
        }

        private static bool IsSdkCompatibilityFailure(string? diagnostic)
            => SdkDiagnosticClassifier.IsFatalDiagnostic(diagnostic);

        // Invokes OnWorkerExited at most once per WorkerProcess lifetime. Both the async
        // Process.Exited event and StopProcess route through here; whichever runs first
        // wins and the other becomes a no-op.
        private void FireWorkerExitedOnce(WorkerStopReason reason)
        {
            if (Interlocked.Exchange(ref _exitNotified, 1) != 0) return;
            string startupFailure = LastFailureDiagnostic
                ?? (SdkDiagnosticClassifier.IsInformationalDiagnostic(StartupDiagnostic) ? null : StartupDiagnostic)
                ?? $"Worker for KB '{Kb.Alias}' exited before readiness (reason={reason}, exitCode={LastExitCode?.ToString() ?? "unknown"}).";
            FailPendingStartup(startupFailure);
            _stateMachine.TransitionTo(
                reason == WorkerStopReason.SdkCompatibilityRejected || (_lastExitCode != 0 && _lastExitCode != int.MinValue)
                    ? WorkerLifecycleState.Crashed
                    : WorkerLifecycleState.Exited,
                reason);
            Volatile.Write(ref _stopping, 1);
            _ownershipLease?.Dispose();
            _ownershipLease = null;
            try
            {
                int? exitCode = _lastExitCode == int.MinValue ? (int?)null : _lastExitCode;
                double? uptimeSec = SpawnedAtUtc.HasValue
                    ? (DateTime.UtcNow - SpawnedAtUtc.Value).TotalSeconds : (double?)null;
                long? lastWs = _lastWorkingSetBytes >= 0 ? _lastWorkingSetBytes : (long?)null;
                CrashLedger.Record(
                    kbAlias: Kb?.Alias ?? "",
                    reason: reason,
                    exitCode: exitCode,
                    pid: _lastPid > 0 ? _lastPid : (int?)null,
                    uptimeSec: uptimeSec,
                    lastWorkingSetBytes: lastWs,
                    lastOperation: _lastOperationInfo,
                    spawnMs: SpawnMs,
                    sdkInitMs: SdkInitMs,
                    sdkReady: IsSdkReady,
                    ledgerPath: Kb == null ? null : ScopedCrashLedgerPath(),
                    detail: _stopDetail);
            }
            catch (Exception ex) { Program.Log($"[Gateway] CrashLedger.Record threw: {ex.Message}"); }
            try { OnWorkerExited?.Invoke(reason); }
            catch (Exception ex) { Program.Log($"[Gateway] OnWorkerExited handler threw: {ex.Message}"); }
            _exitNotifiedSignal.TrySetResult(true);
        }

        private void StopProcess(WorkerStopReason reason)
        {
            _stateMachine.TransitionTo(WorkerLifecycleState.Stopping, reason);
            Volatile.Write(ref _stopping, 1);
            if (IsSharedHostMode && _sharedConnection != null)
            {
                StopSharedConnection(reason);
                return;
            }
            // Every stop path (idle/heap/wedged reap from the health loop, and
            // StopWithReason for gateway shutdown / pool teardown) funnels here.
            // Cancel _cts so the writer loop (ProcessQueueAsync) and health loop
            // (RunHealthCheckAsync) actually exit instead of leaking for the life of
            // the gateway. Idempotent — safe when StopWithReason already cancelled.
            try { _cts.Cancel(); } catch (ObjectDisposedException) { }

            bool hadProcess = _process != null;
            lock (_processLock)
            {
                _stopReason = reason;
                if (_pipeWriter != null)
                {
                    try { _pipeWriter.Dispose(); } catch { }
                    _pipeWriter = null;
                }

                if (_pipeReader != null)
                {
                    try { _pipeReader.Dispose(); } catch { }
                    _pipeReader = null;
                }

                if (_pipeServer != null)
                {
                    try { _pipeServer.Dispose(); } catch { }
                    _pipeServer = null;
                }

                _pipeReady.TrySetCanceled();
                Interlocked.Exchange(ref _queuedCommands, 0);
                Interlocked.Exchange(ref _inFlightCommands, 0);
                _supervisionTracker.ClearInFlight();

                if (_process != null)
                {
                    try
                    {
                        // Capture vitals before Kill zeroes WorkingSet64 / invalidates the
                        // handle, so the ledger can attribute memory-at-death for reaped
                        // (idle / wedged) workers too.
                        SnapshotVitals();
                        if (!_process.HasExited)
                        {
                            _process.Kill(true);
                            _process.WaitForExit(5000);
                        }
                        else
                        {
                            try { _lastExitCode = _process.ExitCode; } catch { }
                        }

                        if (_process.HasExited)
                            Volatile.Write(ref _exitConfirmed, 1);
                        _process.Dispose();
                    }
                    catch (Exception ex)
                    {
                        Program.Log($"[Gateway] Error during process cleanup: {ex.Message}");
                    }

                    _process = null;
                }
            }

            // Signal the exit deterministically. Disposing the Process above suppresses its
            // async Exited event, so without this the pool would never drop the entry on an
            // idle/planned teardown and the next AcquireAsync would hand back this dead
            // worker. Fired outside _processLock; idempotent with the Exited handler.
            if (!hadProcess && _exitConfirmedForTest == null)
                Volatile.Write(ref _exitConfirmed, 1);
            if (ExitConfirmed)
                FireWorkerExitedOnce(reason);
        }

        private void StopSharedConnection(WorkerStopReason reason)
        {
            _stateMachine.TransitionTo(WorkerLifecycleState.Stopping, reason);
            Volatile.Write(ref _stopping, 1);
            try { _cts.Cancel(); } catch (ObjectDisposedException) { }
            SharedWorkerConnection? connection;
            lock (_processLock)
            {
                _stopReason = reason;
                connection = _sharedConnection;
                _sharedConnection = null;
                _sharedIdentity = null;
                _pipeReady.TrySetCanceled();
                Interlocked.Exchange(ref _queuedCommands, 0);
                Interlocked.Exchange(ref _inFlightCommands, 0);
                _supervisionTracker.ClearInFlight();
            }
            try { connection?.Dispose(stopIfLast: StopIfLastFor(reason)); } catch { }
            Volatile.Write(ref _exitConfirmed, 1);
            FireWorkerExitedOnce(reason);
        }

        /// <summary>
        /// Whether a shared-mode stop for <paramref name="reason"/> asks the host to stop its Worker when this
        /// was the last Attachment. Only a Server.MaxOpenKbs eviction does: every other stop leaves the host to
        /// the other Gateways and to idle reaping.
        /// </summary>
        internal static bool StopIfLastFor(WorkerStopReason reason) => reason == WorkerStopReason.CapacityEviction;

        /// <summary>
        /// The Physical_KB_Identity key <see cref="StartShared"/> attaches to for <paramref name="kb"/>, built from
        /// the same Worker path, installation, driver, major and profile config path that Start resolves. Empty
        /// when the Worker executable cannot be resolved or the identity cannot be built; Start then reports the
        /// failure itself.
        /// </summary>
        internal static string ComputeSharedIdentityKey(Configuration config, KbHandle kb)
        {
            if (config == null || kb == null) return string.Empty;
            try
            {
                WorkerExecutableResolution res = ResolveWorkerExecutable(config, AppDomain.CurrentDomain.BaseDirectory);
                if (res.ResolvedPath == null) return string.Empty;
                string? installationPath = string.IsNullOrWhiteSpace(kb.InstallationPath)
                    ? config.GeneXus?.InstallationPath
                    : kb.InstallationPath;
                var sdkProbe = WorkerSdkCompatibilityProbe.Check(installationPath);
                string driver = string.IsNullOrWhiteSpace(kb.Driver) ? (sdkProbe.Driver ?? "native-sdk") : kb.Driver!;
                string major = string.IsNullOrWhiteSpace(kb.Major) ? (sdkProbe.Major ?? string.Empty) : kb.Major!;
                return SharedWorkerIdentity.Create(res.ResolvedPath, kb.Path, installationPath ?? string.Empty,
                    driver, major, Configuration.CurrentConfigPath).Key;
            }
            catch (Exception ex)
            {
                Program.Log($"[WorkerPool] shared identity key unavailable for '{kb.Alias}': {ex.Message}");
                return string.Empty;
            }
        }

        private void MarkActivity()
        {
            _supervisionTracker.MarkActivity();
        }

        // True when the worker should be proactively recycled for heap: recycling is enabled,
        // NOTHING is in flight or queued (never interrupt real work), it has been idle past the
        // grace window, and its working set is over the ceiling. The gateway eager-respawns a
        // fresh warm worker so the next burst of work starts clean rather than on a bloated,
        // fragmentation-prone heap heading for the x86 ceiling. `wsBytes` returns the last
        // snapshotted working set for the log line.
        internal bool ShouldRecycleForHeap(out long wsBytes)
        {
            wsBytes = _lastWorkingSetBytes;
            if (_heapRecycleBytes <= 0) return false;
            if (_isStarting) return false;
            if (Volatile.Read(ref _queuedCommands) > 0 || Volatile.Read(ref _inFlightCommands) > 0) return false;
            if (IsBuildActive() || IsIndexActive()) return false;
            if (DateTime.UtcNow - _lastActivityUtc < HeapRecycleIdleGrace) return false;
            return wsBytes > 0 && wsBytes > _heapRecycleBytes;
        }

        // issue #113 — true while a background build recently announced itself via
        // notifications/worker/build_active (heartbeat every 20s during a build).
        private bool IsBuildActive() => _supervisionTracker.IsBuildActive(BuildActiveGraceWindow);

        private bool IsIndexActive() => _supervisionTracker.IsIndexActive(BuildActiveGraceWindow);

        private bool ShouldStopForIdle()
        {
            return _supervisionTracker.ShouldStopForIdle(
                _workerIdleTimeout,
                Volatile.Read(ref _queuedCommands),
                Volatile.Read(ref _inFlightCommands),
                _isStarting,
                BuildActiveGraceWindow);
        }

        private void HandleWorkerNotification(string? method, JObject payload)
        {
            if (string.Equals(method, "notifications/worker/sdk_ready", StringComparison.Ordinal))
            {
                if (_sdkReady.TrySetResult(true))
                {
                    _stateMachine.TransitionTo(WorkerLifecycleState.Ready);
                    Program.Log($"[Gateway] worker SDK ready (KB '{Kb?.Alias}').");
                }
            }
            else if (string.Equals(method, "notifications/worker/build_active", StringComparison.Ordinal))
            {
                _supervisionTracker.MarkBuildActive();
            }
            else if (string.Equals(method, "notifications/worker/index_active", StringComparison.Ordinal))
            {
                _supervisionTracker.MarkIndexActive();
            }
            else if (string.Equals(method, "notifications/worker/persist_jobs_request", StringComparison.Ordinal))
            {
                TryPersistJobsForSoftReload(payload["params"] as JObject);
            }
            else if (string.Equals(method, "notifications/worker/jobs_restored", StringComparison.Ordinal))
            {
                TryReloadJobsAfterSoftReload(payload["params"] as JObject);
            }
        }

        private void HandleWorkerRpcResponse(string json, out JObject? payload)
        {
            payload = null;
            try
            {
                payload = JObject.Parse(json);
                var id = payload["id"]?.ToString();
                if (string.IsNullOrWhiteSpace(id))
                {
                    HandleWorkerNotification(payload["method"]?.ToString(), payload);
                    return;
                }

                if (!string.Equals(id, "heartbeat", StringComparison.OrdinalIgnoreCase))
                {
                    MarkActivity();
                    CompleteInFlight(id);
                    if (!string.Equals(EffectiveDriver ?? Kb.Driver, "com-gxpublic", StringComparison.OrdinalIgnoreCase)
                        && payload["error"] == null && payload.TryGetValue("result", out _) && _sdkReady.TrySetResult(true))
                        _stateMachine.TransitionTo(WorkerLifecycleState.Ready);
                }
            }
            catch (Exception ex)
            {
                payload = null;
                Program.Log($"[Gateway] HandleWorkerRpcResponse error: {ex.Message}");
            }
        }

        internal void HandleWorkerRpcResponseForTest(string json)
        {
            HandleWorkerRpcResponse(json, out _);
        }

        private string ScopedCrashLedgerPath()
        {
            if (Kb == null) throw new InvalidOperationException("Cannot resolve crash ledger without an owned KB.");
            return CrashLedger.ResolveScopedPath(StateScope.ProcessScopeId, Kb.KbId, Kb.ContextGeneration);
        }

        private string ScopedJobsPath()
        {
            if (Kb == null) throw new InvalidOperationException("Cannot resolve jobs without an owned KB.");
            var scope = StateScope.Create(id: StateScope.ProcessScopeId);
            return scope.JobsPath(Kb.KbId, Kb.ContextGeneration);
        }

        private void TryReloadJobsAfterSoftReload(JObject? p)
        {
            try
            {
                // The worker-provided path is untrusted. Rehydrate only from the
                // gateway-derived owner directory for this worker.
                string path = ScopedJobsPath();
                if (!File.Exists(path)) return;
                int count = Program.JobRegistry.LoadFrom(path, deleteAfterRead: true);
                Program.Log($"[Gateway] soft_reload rehydrated {count} jobs from {path}");
            }
            catch (Exception ex)
            {
                Program.Log($"[Gateway] soft_reload rehydrate failed: {ex.Message}");
            }
        }

        private void TryPersistJobsForSoftReload(JObject? p)
        {
            try
            {
                string path = ScopedJobsPath();
                Program.JobRegistry.SaveTo(path);
                int count = Program.JobRegistry.Count;
                Program.Log($"[Gateway] soft_reload persisted {count} jobs to {path}");
            }
            catch (Exception ex)
            {
                Program.Log($"[Gateway] soft_reload persist failed: {ex.Message}");
            }
        }

        private void CompleteInFlight(string? id = null)
        {
            if (!string.IsNullOrEmpty(id))
            {
                _supervisionTracker.CompleteInFlight(id);
            }

            while (true)
            {
                var current = Volatile.Read(ref _inFlightCommands);
                if (current <= 0)
                {
                    UpdateOperationalState();
                    return;
                }

                if (Interlocked.CompareExchange(ref _inFlightCommands, current - 1, current) == current)
                {
                    UpdateOperationalState();
                    return;
                }
            }
        }

        private void UpdateOperationalState()
        {
            if (Volatile.Read(ref _inFlightCommands) == 0 && _stateMachine.CurrentState == WorkerLifecycleState.Busy)
            {
                _stateMachine.TransitionTo(WorkerLifecycleState.Ready);
            }
        }

        // BUG-03: true when the oldest in-flight command has been unanswered for
        // longer than _wedgedCommandTimeout. This is the hard ceiling used by the
        // health check to force-stop a worker that's alive but will never respond —
        // distinct from ShouldStopForIdle (which only fires when NOTHING is in flight)
        // and from the 45s "unresponsive" log warning (informational only, no action).
        internal bool HasWedgedCommand(out TimeSpan oldestAge)
        {
            return _supervisionTracker.HasWedgedCommand(_wedgedCommandTimeout, out oldestAge);
        }

        // --- Test seams (BUG-03) -------------------------------------------------
        // RunHealthCheckAsync itself is timer-driven (5s/15s Task.Delay) and gated
        // behind a live pipe/process, so it isn't practical to exercise end-to-end in
        // a fast unit test. These seams let tests drive the extracted decision logic
        // (HasWedgedCommand) and the bookkeeping (CompleteInFlight cleanup) directly,
        // the same way RegisterForTest/SetDrainingForTest do for WorkerPool.
        internal void SeedInFlightForTest(string id, DateTime startUtc)
        {
            _supervisionTracker.TrackInFlightStart(id, startUtc);
            Interlocked.Increment(ref _inFlightCommands);
        }

        internal void CompleteInFlightForTest(string id) => CompleteInFlight(id);

        internal int InFlightStartTimesCountForTest => _supervisionTracker.InFlightCount;

        /// <summary>
        /// Commands currently retained in the Gateway-side command channel, including
        /// commands the writer loop has taken but not yet written to the Worker. Issue
        /// #369 bounds this channel; the test seam exists so a bounded-channel test can
        /// assert that a refused command does not leak the count.
        /// </summary>
        internal int QueuedCommandsForTest => Volatile.Read(ref _queuedCommands);

        /// <summary>
        /// Stands in for the writer loop consuming one command. Only the depth accounting
        /// and the resulting room in the bounded channel are modelled, which is what a
        /// drain test needs; no Worker process is involved.
        /// </summary>
        internal bool ReleaseOneQueuedCommandForTest()
        {
            if (!_commandChannel.Reader.TryRead(out _)) return false;
            Interlocked.Decrement(ref _queuedCommands);
            return true;
        }

        /// <summary>
        /// Blocks the command writer loop at its next iteration, modelling a Worker whose
        /// pipe has stalled. Issue #369: with the loop running, the bounded channel drains
        /// as fast as it is filled and the full-channel refusal is unreachable; a stalled
        /// pipe is exactly the production condition under which it has to engage.
        /// </summary>
        internal ManualResetEventSlim StallCommandWriterForTest()
        {
            var gate = new ManualResetEventSlim(false);
            _commandWriterGateForTest = gate;
            return gate;
        }

        /// <summary>Releases a writer loop stalled by <see cref="StallCommandWriterForTest"/>.</summary>
        internal void ResumeCommandWriterForTest()
        {
            var gate = _commandWriterGateForTest;
            _commandWriterGateForTest = null;
            gate?.Set();
        }

        // Test seam: lets a reap-path test assert the background loops were told to stop.
        internal bool CancellationRequestedForTest => _cts.IsCancellationRequested;

        // Test seam: invoke the private teardown sink directly (no real process needed).
        internal void StopProcessForTest(WorkerStopReason reason) => StopProcess(reason);

        internal void SetProcessStateForTest(bool alive, bool exitConfirmed)
        {
            _processAliveForTest = alive;
            _exitConfirmedForTest = exitConfirmed;
        }

        // Test seam: model the OS process exiting without starting or killing one.
        internal void SimulateUnexpectedExitForTest() => FireWorkerExitedOnce(WorkerStopReason.None);

        // Idle-reap window resolved from config in the ctor. TimeSpan.Zero == disabled.
        internal TimeSpan IdleTimeoutForTest => _workerIdleTimeout;

        // Drives the heap-recycle decision without a live OS process: seed the last-known
        // working set and last-activity time, then call ShouldRecycleForHeap.
        internal void SetHeapProbeForTest(long workingSetBytes, DateTime lastActivityUtc)
        {
            _lastWorkingSetBytes = workingSetBytes;
            _lastActivityUtc = lastActivityUtc;
        }

        // issue #113 — seed the build-active signal and drive ShouldStopForIdle without
        // a live process/pipe, mirroring the SetHeapProbeForTest pattern.
        internal void MarkBuildActiveForTest(DateTime utcUtc) => _supervisionTracker.MarkBuildActive(utcUtc);

        internal bool ShouldStopForIdleForTest() => ShouldStopForIdle();
    }
}
