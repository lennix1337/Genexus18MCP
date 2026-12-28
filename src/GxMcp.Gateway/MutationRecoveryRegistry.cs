using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using Newtonsoft.Json.Linq;

namespace GxMcp.Gateway
{
    /// <summary>
    /// Persists post-timeout mutation fences. The journal is deliberately a
    /// recovery fence, not a content snapshot: a restart must block writes
    /// until a caller explicitly re-reads the affected part.
    /// </summary>
    internal sealed class MutationRecoveryRegistry
    {
        private const string JournalSchemaVersion = "genexus-mutation-recovery/1";
        private const int MaxJournalEntries = 1024;
        private const long MaxJournalBytes = 1024 * 1024;

        // How long the write gate waits for a peer Gateway's lease. A write refused
        // because another process was mid-commit would be a false block, and the
        // caller can simply retry.
        internal const int JournalLeaseBudgetMs = 2000;

        // The read path's share of that wait. A read is a cache-freshness check on
        // the hottest path in the product, and paying seconds for it under writer
        // contention is worse than paying for it a moment later. Losing this race
        // does not lose a fence: RefreshIfChanged reports the journal as busy, which
        // is the direction that makes the read path bypass the cache, not trust it.
        internal const int ReadPathLeaseBudgetMs = 100;

        // Backstop for the metadata change signal. Timestamp and length together
        // describe every commit but one - two commits inside a single filesystem
        // timestamp tick, at the same byte length - so the journal content is
        // re-read at least this often. That makes the miss bounded instead of
        // permanent, which is the property the signal has to have.
        internal const int ReadPathRecheckIntervalMs = 250;

        // A manifest can affect an unknown set of objects and parts. Keep its
        // recovery fence explicit and conservative instead of pretending that
        // the manifest path is an object named Source.
        internal const string KbRecoveryTarget = "__KB__";
        internal const string KbRecoveryPart = "KB";

        private volatile ConcurrentDictionary<string, RecoveryRequirement> _pending = new();
        private readonly Dictionary<string, RecoveryRequirement> _undurable = new();
        private bool _journalObserved;
        private volatile bool _journalBusy;
        private readonly string? _journalPath;
        private readonly OperationalStateKey? _defaultOwner;
        private readonly SemaphoreSlim _journalLock = new SemaphoreSlim(1, 1);
        private volatile bool _journalHealthy = true;
        private volatile string _journalError = string.Empty;
        private long _fullReloadCount;
        // Journal metadata as the last trusted load left it, published as a single
        // immutable reference so the read path can read the pair without the lock and
        // cannot observe half of a new stamp. null means "never loaded", which the
        // change signal reports as changed.
        private volatile JournalStamp? _loadedStamp;

        public MutationRecoveryRegistry(string? journalPath = null)
        {
            _journalPath = journalPath;
            LoadJournal();
        }

        internal MutationRecoveryRegistry(string journalPath, OperationalStateKey owner)
        {
            _defaultOwner = owner;
            _journalPath = journalPath;
            LoadJournal();
        }

        internal MutationRecoveryRegistry(StateScope scope, string kbId, long generation)
        {
            _defaultOwner = scope.ForKb(kbId, generation);
            _journalPath = scope.RecoveryPath(kbId, generation);
            LoadJournal();
        }

        internal static bool IsKbLevelRecoveryTarget(string? target, string? part)
            => string.Equals(target?.Trim(), KbRecoveryTarget, StringComparison.OrdinalIgnoreCase)
                && string.Equals(part?.Trim(), KbRecoveryPart, StringComparison.OrdinalIgnoreCase);

        internal static bool IsKbLevelRecovery(RecoveryRequirement? requirement)
            => requirement != null && IsKbLevelRecoveryTarget(requirement.Target, requirement.Part);

        public bool IsHealthy => _journalHealthy && !_journalBusy;
        internal long FullReloadCount => Interlocked.Read(ref _fullReloadCount);
        /// <summary>True when fences are committed to a journal file, not only held in memory.</summary>
        internal bool IsDurable => !string.IsNullOrWhiteSpace(_journalPath);

        /// <summary>
        /// True while exactly the fence that was observed (same arming time and operation)
        /// still holds its part: a cleared fence is gone, and a re-armed one is a different
        /// fence.
        /// </summary>
        internal bool IsStillFenced(RecoveryRequirement observed)
        {
            string key = Key(observed.OwnerKey, observed.KbAlias, observed.Target, observed.Part,
                observed.TargetGuid, observed.TargetEntityKey, observed.TargetType, observed.TargetPath);
            return _pending.TryGetValue(key, out var current)
                && current.RequiredAtUtc == observed.RequiredAtUtc
                && string.Equals(current.OperationId, observed.OperationId, StringComparison.Ordinal);
        }
        public string JournalError => _journalHealthy && _journalBusy ? "Mutation recovery journal busy; retry after the other Gateway finishes." : _journalError;
        public int Count => _pending.Count;
        public IReadOnlyCollection<RecoveryRequirement> Pending => _pending.Values
            .OrderBy(item => item.RequiredAtUtc)
            .ThenBy(item => item.KbAlias, StringComparer.OrdinalIgnoreCase)
            .ThenBy(item => item.Target, StringComparer.OrdinalIgnoreCase)
            .ThenBy(item => item.Part, StringComparer.OrdinalIgnoreCase)
            .ToList();

        internal IReadOnlyList<RecoveryRequirement> FindForRead(
            string? kbAlias, JObject? readArgs, string? requestedPart = null)
        {
            if (_pending.Count == 0 || string.IsNullOrWhiteSpace(kbAlias)) return Array.Empty<RecoveryRequirement>();
            string alias = kbAlias.Trim();
            string ownerKey = _defaultOwner?.Token ?? string.Empty;
            string? name = Normalize(readArgs?["name"]?.ToString() ?? readArgs?["target"]?.ToString());
            string? guid = Normalize(readArgs?["guid"]?.ToString() ?? readArgs?["objectGuid"]?.ToString());
            string? entityKey = Normalize(readArgs?["entityKey"]?.ToString());
            string? type = Normalize(readArgs?["type"]?.ToString() ?? readArgs?["typeFilter"]?.ToString());
            string? path = Normalize(readArgs?["path"]?.ToString());
            string? part = Normalize(requestedPart);
            return _pending.Values
                .Where(item => string.Equals(item.OwnerKey, ownerKey, StringComparison.Ordinal))
                .Where(item => !IsKbLevelRecovery(item))
                .Where(item => string.Equals(item.KbAlias, alias, StringComparison.OrdinalIgnoreCase))
                .Where(item => part == null || string.Equals(item.Part, part, StringComparison.OrdinalIgnoreCase))
                .Where(item =>
                {
                    bool guidMatches = guid != null && !string.IsNullOrWhiteSpace(item.TargetGuid)
                        && string.Equals(item.TargetGuid, guid, StringComparison.OrdinalIgnoreCase);
                    bool entityMatches = entityKey != null && !string.IsNullOrWhiteSpace(item.TargetEntityKey)
                        && string.Equals(item.TargetEntityKey, entityKey, StringComparison.OrdinalIgnoreCase);
                    if (name != null && !string.Equals(item.Target, name, StringComparison.OrdinalIgnoreCase)
                        && !guidMatches && !entityMatches) return false;
                    if (guid != null && !string.IsNullOrWhiteSpace(item.TargetGuid)
                        && !guidMatches) return false;
                    if (entityKey != null && !string.IsNullOrWhiteSpace(item.TargetEntityKey)
                        && !string.Equals(item.TargetEntityKey, entityKey, StringComparison.OrdinalIgnoreCase)) return false;
                    if (type != null && !string.IsNullOrWhiteSpace(item.TargetType)
                        && !string.Equals(item.TargetType, type, StringComparison.OrdinalIgnoreCase)) return false;
                    if (path != null && !string.IsNullOrWhiteSpace(item.TargetPath)
                        && !string.Equals(item.TargetPath, path, StringComparison.OrdinalIgnoreCase)) return false;
                    // A fence that recorded stable identity cannot be cleared by a
                    // name-only read. Otherwise two homonymous objects can satisfy
                    // the same recovery gate by accident.
                    bool strongIdentity = guidMatches || entityMatches;
                    if (!string.IsNullOrWhiteSpace(item.TargetGuid) && guid == null && !entityMatches) return false;
                    if (!string.IsNullOrWhiteSpace(item.TargetEntityKey) && entityKey == null && !guidMatches) return false;
                    if (!strongIdentity && !string.IsNullOrWhiteSpace(item.TargetPath) && path == null) return false;
                    if (!strongIdentity && !string.IsNullOrWhiteSpace(item.TargetType) && type == null) return false;
                    return true;
                })
                .OrderBy(item => item.RequiredAtUtc)
                .ToList();
        }

        private static string? Normalize(string? value)
            => string.IsNullOrWhiteSpace(value) ? null : value.Trim();

        private static bool HasStableIdentity(RecoveryRequirement requirement)
            => requirement != null
                && (!string.IsNullOrWhiteSpace(requirement.TargetGuid)
                    || !string.IsNullOrWhiteSpace(requirement.TargetEntityKey)
                    || !string.IsNullOrWhiteSpace(requirement.TargetPath)
                    || !string.IsNullOrWhiteSpace(requirement.TargetType));

        public void RequireRead(string? kbAlias, string? target, string? part, string? operationId)
        {
            RequireReadCore(_defaultOwner, kbAlias, target, part, operationId,
                null, null, null, null, null);
        }

        public void RequireRead(
            string? kbAlias, string? target, string? part, string? operationId,
            string? targetGuid, string? targetEntityKey, string? targetType,
            string? targetPath, string? expectedVersion, IEnumerable<string>? propertyNames = null)
        {
            RequireReadCore(_defaultOwner, kbAlias, target, part, operationId,
                targetGuid, targetEntityKey, targetType, targetPath, expectedVersion, propertyNames);
        }

        internal void RequireRead(OperationalStateKey owner, string target, string? part, string? operationId)
        {
            RequireReadCore(owner, owner.KbId, target, part, operationId,
                null, null, null, null, null);
        }

        internal void RequireRead(
            OperationalStateKey owner, string target, string? part, string? operationId,
            string? targetGuid, string? targetEntityKey, string? targetType,
            string? targetPath, string? expectedVersion)
        {
            RequireReadCore(owner, owner.KbId, target, part, operationId,
                targetGuid, targetEntityKey, targetType, targetPath, expectedVersion);
        }

        private void RequireReadCore(
            OperationalStateKey? owner, string? kbAlias, string? target, string? part, string? operationId,
            string? targetGuid, string? targetEntityKey, string? targetType,
            string? targetPath, string? expectedVersion, IEnumerable<string>? propertyNames = null)
        {
            if (string.IsNullOrWhiteSpace(kbAlias) || string.IsNullOrWhiteSpace(target)) return;
            var requirement = new RecoveryRequirement
            {
                KbAlias = kbAlias.Trim(),
                OwnerKey = owner.HasValue ? owner.Value.Token : string.Empty,
                Target = target.Trim(),
                Part = string.IsNullOrWhiteSpace(part) ? "Source" : part.Trim(),
                OperationId = operationId?.Trim() ?? string.Empty,
                TargetGuid = Normalize(targetGuid) ?? string.Empty,
                TargetEntityKey = Normalize(targetEntityKey) ?? string.Empty,
                TargetType = Normalize(targetType) ?? string.Empty,
                TargetPath = Normalize(targetPath) ?? string.Empty,
                ExpectedVersion = Normalize(expectedVersion) ?? string.Empty,
                PropertyNames = propertyNames?.Where(name => !string.IsNullOrWhiteSpace(name))
                    .Select(name => name.Trim()).Distinct(StringComparer.OrdinalIgnoreCase).ToArray() ?? Array.Empty<string>(),
                RequiredAtUtc = DateTime.UtcNow
            };
            RequireReadCoreAsync(requirement, CancellationToken.None).GetAwaiter().GetResult();
        }

        private async Task RequireReadCoreAsync(RecoveryRequirement requirement, CancellationToken cancellationToken)
        {
            await _journalLock.WaitAsync(cancellationToken).ConfigureAwait(false);
            try
            {
                string key = Key(requirement.OwnerKey, requirement.KbAlias, requirement.Target, requirement.Part,
                    requirement.TargetGuid, requirement.TargetEntityKey, requirement.TargetType, requirement.TargetPath);
                _undurable[key] = requirement;
                try
                {
                    using var lease = await AcquireJournalLockAsync(JournalLeaseBudgetMs, cancellationToken).ConfigureAwait(false);
                    await ReloadTrustedJournalAsync(cancellationToken).ConfigureAwait(false);
                    _pending[key] = requirement;
                    if (_journalHealthy) await PersistJournalAsync(cancellationToken).ConfigureAwait(false);
                    else await WriteCandidateAsync(ValidateSize(new[] { requirement }), cancellationToken).ConfigureAwait(false);
                }
                catch (Exception ex)
                {
                    _pending[Key(requirement.OwnerKey, requirement.KbAlias, requirement.Target, requirement.Part,
                        requirement.TargetGuid, requirement.TargetEntityKey, requirement.TargetType, requirement.TargetPath)] = requirement;
                    MarkJournalUnhealthy("Mutation recovery journal persistence failed: " + ex.Message);
                    // Preserve newly observed uncertainty even if the existing
                    // journal cannot be trusted or the destination is locked.
                    try { await WriteCandidateAsync(ValidateSize(new[] { requirement }), CancellationToken.None).ConfigureAwait(false); } catch { }
                }
            }
            finally
            {
                _journalLock.Release();
            }
        }

        public bool TryGet(string? kbAlias, string? target, out RecoveryRequirement requirement)
        {
            requirement = null!;
            if (string.IsNullOrWhiteSpace(kbAlias)) return false;
            string alias = kbAlias.Trim();
            string ownerKey = _defaultOwner?.Token ?? string.Empty;
            string? normalizedTarget = Normalize(target);
            var found = _pending.Values
                .Where(item => string.Equals(item.OwnerKey, ownerKey, StringComparison.Ordinal))
                .Where(item => string.Equals(item.KbAlias, alias, StringComparison.OrdinalIgnoreCase))
                .Where(item => IsKbLevelRecovery(item)
                    || (normalizedTarget != null
                        && string.Equals(item.Target, normalizedTarget, StringComparison.OrdinalIgnoreCase)))
                .OrderBy(item => item.RequiredAtUtc)
                .FirstOrDefault();
            if (found == null) return false;
            requirement = found;
            return true;
        }

        public bool TryGet(string? kbAlias, string? target, string? part, out RecoveryRequirement requirement)
        {
            requirement = null!;
            if (string.IsNullOrWhiteSpace(kbAlias)) return false;
            string alias = kbAlias.Trim();
            string ownerKey = _defaultOwner?.Token ?? string.Empty;
            string? normalizedTarget = Normalize(target);
            string normalizedPart = string.IsNullOrWhiteSpace(part) ? "Source" : part.Trim();
            var found = _pending.Values
                .Where(item => string.Equals(item.OwnerKey, ownerKey, StringComparison.Ordinal))
                .Where(item => string.Equals(item.KbAlias, alias, StringComparison.OrdinalIgnoreCase))
                .Where(item => IsKbLevelRecovery(item)
                    || (normalizedTarget != null
                        && string.Equals(item.Target, normalizedTarget, StringComparison.OrdinalIgnoreCase)
                        && string.Equals(item.Part, normalizedPart, StringComparison.OrdinalIgnoreCase)))
                .OrderBy(item => item.RequiredAtUtc)
                .FirstOrDefault();
            if (found == null) return false;
            requirement = found;
            return true;
        }

        internal bool TryGet(OperationalStateKey owner, string target, string? part, out RecoveryRequirement requirement)
        {
            requirement = null!;
            string? normalizedTarget = Normalize(target);
            string normalizedPart = string.IsNullOrWhiteSpace(part) ? "Source" : part.Trim();
            var found = _pending.Values
                .Where(item => string.Equals(item.OwnerKey, owner.Token, StringComparison.Ordinal))
                .Where(item => string.Equals(item.KbAlias, owner.KbId, StringComparison.OrdinalIgnoreCase))
                .Where(item => IsKbLevelRecovery(item)
                    || (normalizedTarget != null
                        && string.Equals(item.Target, normalizedTarget, StringComparison.OrdinalIgnoreCase)
                        && string.Equals(item.Part, normalizedPart, StringComparison.OrdinalIgnoreCase)))
                .OrderBy(item => item.RequiredAtUtc)
                .FirstOrDefault();
            if (found == null) return false;
            requirement = found;
            return true;
        }

        internal bool ConfirmRead(OperationalStateKey owner, string target, string? part)
        {
            string? key = FindKey(owner.Token, owner.KbId, target, part);
            return key != null && ConfirmReadCore(key, null, useCurrent: true);
        }

        public bool ConfirmRead(string? kbAlias, string? target, string? part)
        {
            if (string.IsNullOrWhiteSpace(kbAlias) || string.IsNullOrWhiteSpace(target)) return false;
            string? key = FindKey(_defaultOwner?.Token ?? string.Empty, kbAlias, target, part);
            return key != null && ConfirmReadCore(key, null, useCurrent: true);
        }

        public bool ConfirmRead(string? kbAlias, string? target, string? part, RecoveryRequirement? observedRequirement)
        {
            if (string.IsNullOrWhiteSpace(kbAlias) || string.IsNullOrWhiteSpace(target)) return false;
            if (observedRequirement == null) return false;
            string key = Key(observedRequirement.OwnerKey, observedRequirement.KbAlias, observedRequirement.Target, observedRequirement.Part,
                observedRequirement.TargetGuid, observedRequirement.TargetEntityKey, observedRequirement.TargetType, observedRequirement.TargetPath);
            return ConfirmReadCore(key, observedRequirement, useCurrent: false);
        }

        /// <summary>
        /// Clear a KB-level manifest fence only after the caller has independently
        /// verified the late operation result (terminal + persisted + reread). Normal
        /// object/part reads intentionally cannot use this path.
        /// </summary>
        internal bool ConfirmVerifiedOperationRead(RecoveryRequirement? observedRequirement)
        {
            if (observedRequirement == null || !IsKbLevelRecovery(observedRequirement)) return false;
            string key = Key(observedRequirement.OwnerKey, observedRequirement.KbAlias,
                observedRequirement.Target, observedRequirement.Part,
                observedRequirement.TargetGuid, observedRequirement.TargetEntityKey,
                observedRequirement.TargetType, observedRequirement.TargetPath);
            return ConfirmReadCore(key, observedRequirement, useCurrent: false, allowKbLevel: true);
        }

        private bool ConfirmReadCore(
            string key,
            RecoveryRequirement? observed,
            bool useCurrent,
            bool allowKbLevel = false)
            => ConfirmReadCoreAsync(key, observed, useCurrent, allowKbLevel, CancellationToken.None)
                .GetAwaiter().GetResult();

        private async Task<bool> ConfirmReadCoreAsync(
            string key,
            RecoveryRequirement? observed,
            bool useCurrent,
            bool allowKbLevel,
            CancellationToken cancellationToken)
        {
            await _journalLock.WaitAsync(cancellationToken).ConfigureAwait(false);
            try
            {
                if (!_journalHealthy) return false;
                if (IsKbLevelRecovery(observed) && !allowKbLevel) return false;
                if (useCurrent)
                {
                    _pending.TryGetValue(key, out observed);
                    // A current lookup has no read identity evidence. Do not let
                    // the legacy convenience overload clear an identity-bound
                    // fence; callers must pass the observed requirement selected
                    // through FindForRead.
                    if (observed != null && HasStableIdentity(observed)) return false;
                }
                if (IsKbLevelRecovery(observed) && !allowKbLevel) return false;
                if (observed == null
                    || Key(observed.OwnerKey, observed.KbAlias, observed.Target, observed.Part,
                        observed.TargetGuid, observed.TargetEntityKey, observed.TargetType, observed.TargetPath) != key) return false;
                try
                {
                    // A confirmation rewrites the journal, so it keeps the write
                    // gate's patience even when it was reached from a read.
                    using var lease = await AcquireJournalLockAsync(JournalLeaseBudgetMs, cancellationToken).ConfigureAwait(false);
                    await ReloadTrustedJournalAsync(cancellationToken).ConfigureAwait(false);
                    if (!_pending.TryGetValue(key, out var current)
                        || current.RequiredAtUtc != observed.RequiredAtUtc
                        || current.OperationId != observed.OperationId) return false;
                    _pending.TryRemove(key, out _);
                    _undurable.Remove(key);
                    try { await PersistJournalAsync(cancellationToken).ConfigureAwait(false); }
                    catch
                    {
                        _pending[key] = current;
                        _undurable[key] = current;
                        try { await WriteCandidateAsync(ValidateSize(new[] { current }), CancellationToken.None).ConfigureAwait(false); } catch { }
                        throw;
                    }
                    return true;
                }
                catch (Exception ex)
                {
                    RecordFault("Mutation recovery journal persistence failed: ", ex);
                    return false;
                }
            }
            finally
            {
                _journalLock.Release();
            }
        }

        public static JObject BuildBlockedEnvelope(RecoveryRequirement requirement)
        {
            bool kbLevel = IsKbLevelRecovery(requirement);
            var result = new JObject
            {
                ["status"] = "error",
                ["target"] = requirement.Target,
                ["operationId"] = requirement.OperationId,
                ["requiredAtUtc"] = requirement.RequiredAtUtc.ToString("o"),
                ["durable"] = false,
                // An empty array is intentional for a manifest import: the
                // affected object/part set is unknown, so claiming Source (or
                // any other single part) would be false.
                ["affectedParts"] = kbLevel ? new JArray() : new JArray(requirement.Part),
                ["recoveryScope"] = kbLevel ? "kb" : "object"
            };

            if (!kbLevel)
            {
                result["targetIdentity"] = new JObject
                {
                    ["name"] = requirement.Target,
                    ["guid"] = string.IsNullOrWhiteSpace(requirement.TargetGuid) ? JValue.CreateNull() : requirement.TargetGuid,
                    ["entityKey"] = string.IsNullOrWhiteSpace(requirement.TargetEntityKey) ? JValue.CreateNull() : requirement.TargetEntityKey,
                    ["type"] = string.IsNullOrWhiteSpace(requirement.TargetType) ? JValue.CreateNull() : requirement.TargetType,
                    ["path"] = string.IsNullOrWhiteSpace(requirement.TargetPath) ? JValue.CreateNull() : requirement.TargetPath
                };
            }

            var error = new JObject
            {
                ["code"] = "PostTimeoutReadRequired",
                ["message"] = kbLevel
                    ? "A previous KB-level import timed out or was cancelled; the affected object and part set is unknown."
                    : $"A previous write to '{requirement.Target}'" +
                        (string.IsNullOrWhiteSpace(requirement.TargetGuid) ? "" : $" (guid: {requirement.TargetGuid})") +
                        $", part '{requirement.Part}', timed out or was cancelled, so its persisted state is unknown.",
                ["hint"] = kbLevel
                    ? "Reconcile the manifest/KB state before retrying. No single object/part read can clear this fence."
                    : string.Equals(requirement.Part, "Properties", StringComparison.OrdinalIgnoreCase)
                    ? "Read the persisted property values with genexus_properties action=get, reconcileTimedOutWrite=true, then retry with its versionToken. Older fences without property names require an unfiltered full properties read."
                    : "Call genexus_read for the target and part with refresh=true and limit=0. A complete read with confirmed SDK refresh clears this recovery fence; inspect the persisted content before deciding on another edit from its versionToken. If the part is too large for one response, genexus_connection_recover action=recovery_read_complete certifies the complete SDK read without returning it (dryRun=true only inspects and says whether the part is still at the version the timed-out write expected; clearing the fence does not say the write landed).",
                ["retryable"] = false,
                ["reconciliationRequired"] = true
            };
            error["nextSteps"] = kbLevel
                ? new JArray()
                : new JArray
                {
                    new JObject
                    {
                        ["tool"] = string.Equals(requirement.Part, "Properties", StringComparison.OrdinalIgnoreCase)
                            ? "genexus_properties" : "genexus_read",
                        ["args"] = string.Equals(requirement.Part, "Properties", StringComparison.OrdinalIgnoreCase)
                            ? new JObject
                            {
                                ["action"] = "get",
                                ["name"] = requirement.Target,
                                ["type"] = string.IsNullOrWhiteSpace(requirement.TargetType) ? null : requirement.TargetType,
                                ["propertyNames"] = new JArray(requirement.PropertyNames ?? Array.Empty<string>()),
                                ["reconcileTimedOutWrite"] = true
                            }
                            : new JObject
                        {
                            ["name"] = requirement.Target,
                            ["guid"] = string.IsNullOrWhiteSpace(requirement.TargetGuid) ? null : requirement.TargetGuid,
                            ["entityKey"] = string.IsNullOrWhiteSpace(requirement.TargetEntityKey) ? null : requirement.TargetEntityKey,
                            ["type"] = string.IsNullOrWhiteSpace(requirement.TargetType) ? null : requirement.TargetType,
                            ["path"] = string.IsNullOrWhiteSpace(requirement.TargetPath) ? null : requirement.TargetPath,
                            ["part"] = requirement.Part,
                            ["kb"] = requirement.KbAlias,
                            ["refresh"] = true,
                            ["limit"] = 0
                        },
                        ["why"] = "Confirm whether the timed-out mutation was persisted before retrying."
                    }
                };
            if (!kbLevel && !string.Equals(requirement.Part, "Properties", StringComparison.OrdinalIgnoreCase))
            {
                var recoverArgs = new JObject
                {
                    ["action"] = "recovery_read_complete",
                    ["kb"] = requirement.KbAlias,
                    ["name"] = requirement.Target,
                    ["part"] = requirement.Part,
                    ["operationId"] = requirement.OperationId,
                    // Inspect first: the answer says whether the part is at the version the
                    // timed-out write expected, which is what tells the caller whether that
                    // write landed. Clearing the fence does not.
                    ["dryRun"] = true
                };
                // Only what the fence recorded: an empty identity field is not an argument.
                void CopyIdentity(string argument, string recorded)
                {
                    if (!string.IsNullOrWhiteSpace(recorded)) recoverArgs[argument] = recorded;
                }
                CopyIdentity("guid", requirement.TargetGuid);
                CopyIdentity("entityKey", requirement.TargetEntityKey);
                CopyIdentity("type", requirement.TargetType);
                CopyIdentity("path", requirement.TargetPath);
                ((JArray)error["nextSteps"]!).Add(new JObject
                {
                    ["tool"] = "genexus_connection_recover",
                    ["args"] = recoverArgs,
                    ["why"] = "When the part is too large for genexus_read to return whole: the Worker certifies the complete SDK read (identity, hash, version) without returning it. dryRun=true inspects and reports timedOutWrite (notApplied/changed/unknown); verify the write landed or not, then repeat with dryRun=false to clear only this fence."
                });
                var clearArgs = (JObject)recoverArgs.DeepClone();
                clearArgs["dryRun"] = false;
                ((JArray)error["nextSteps"]!).Add(new JObject
                {
                    ["tool"] = "genexus_connection_recover",
                    ["args"] = clearArgs,
                    ["why"] = "Opt in to a complete certified SDK read and clear this fence in the same call. Clearing does not prove the timed-out write landed; inspect timedOutWrite and the returned version before deciding what to do."
                });
            }
            result["error"] = error;
            return result;
        }

        public static JObject BuildJournalBlockedEnvelope(string? journalError)
        {
            bool busy = journalError?.StartsWith("Mutation recovery journal busy;", StringComparison.Ordinal) == true;
            bool missing = journalError?.Contains("previously observed journal is missing", StringComparison.Ordinal) == true;
            return new JObject
            {
                ["status"] = "error",
                ["error"] = new JObject
                {
                    ["code"] = busy ? "MutationRecoveryJournalBusy" : "MutationRecoveryJournalUnavailable",
                    ["message"] = busy ? "Another Gateway holds the mutation recovery journal lock. Retry this call." : "The mutation recovery journal could not be trusted; writes are blocked until it is repaired.",
                    ["hint"] = busy ? "Retry after the other Gateway finishes. No repair is required solely for lock contention."
                        : missing ? "Stop writers and restore the missing journal from verified retained evidence before journal_repair. Do not restart to bypass this fence or replace it with an empty journal."
                        : "Call genexus_connection_recover with action=journal_status, then action=journal_repair and dryRun=true. Review the pending fences before retrying journal_repair with dryRun=false. Read-only calls remain available.",
                    ["retryable"] = busy,
                    ["reconciliationRequired"] = !busy,
                    ["detail"] = string.IsNullOrWhiteSpace(journalError) ? null : journalError
                }
            };
        }

        private void LoadJournal() => Refresh();

        // The write gate refreshes unconditionally: several Gateways can share this
        // path, so it must see a peer's fence before it admits a write, and an
        // unhealthy instance recovers only via explicit repair. The read path calls
        // RefreshIfChanged() instead, which reaches the same reload through a cheap
        // change signal. The two call sites are deliberately different - do not
        // "simplify" the read path back to this one.
        public void Refresh() => RefreshAsync(JournalLeaseBudgetMs, CancellationToken.None).GetAwaiter().GetResult();

        public Task RefreshAsync(CancellationToken cancellationToken = default)
            => RefreshAsync(JournalLeaseBudgetMs, cancellationToken);

        private async Task RefreshAsync(int leaseBudgetMs, CancellationToken cancellationToken)
        {
            await _journalLock.WaitAsync(cancellationToken).ConfigureAwait(false);
            try
            {
                try
                {
                    using var lease = await AcquireJournalLockAsync(leaseBudgetMs, cancellationToken).ConfigureAwait(false);
                    await ReloadTrustedJournalAsync(cancellationToken).ConfigureAwait(false);
                }
                catch (Exception ex) { RecordFault("Mutation recovery journal rejected: ", ex); }
            }
            finally
            {
                _journalLock.Release();
            }
        }

        /// <summary>
        /// The read path's refresh: reload the journal only when its metadata says
        /// another process moved it.
        /// </summary>
        /// <remarks>
        /// A fence committed by another Gateway is still observed - the signal is
        /// consulted on every call, and a commit moves the journal's metadata. What
        /// is skipped for an unchanged journal is the exclusive cross-process lease,
        /// the full re-parse and the directory glob, on the call that happens most.
        /// When the lease is genuinely contended the read gives up after
        /// <see cref="ReadPathLeaseBudgetMs"/> and reports the journal as busy, which
        /// is what forces the read off the cache.
        /// </remarks>
        public void RefreshIfChanged()
        {
            // _journalBusy is a transient outcome of a lost lease, not a settled state.
            // Skipping while it is latched would keep the journal untrusted until some
            // unrelated commit happened to change its metadata.
            if (_journalBusy || HasJournalChanged())
                RefreshAsync(ReadPathLeaseBudgetMs, CancellationToken.None).GetAwaiter().GetResult();
        }

        /// <summary>
        /// The change signal the read path consults, without taking the lease.
        /// </summary>
        /// <remarks>
        /// Reading file metadata does not acquire the <c>FileShare.None</c> lease, so
        /// it neither waits for a concurrent writer nor blocks one - which is the
        /// entire reason this check exists.
        /// <para>
        /// Timestamp and length are a pair, and neither alone would do.
        /// <c>PersistJournal</c> commits by renaming a candidate over the journal, so
        /// the length is what a fence serialising to the same size would otherwise be
        /// invisible to, and the timestamp is what two journals holding the same
        /// number of entries would otherwise be indistinguishable by. The one commit
        /// the pair can miss is a same-tick, same-length one, and that is what
        /// <see cref="ReadPathRecheckIntervalMs"/> bounds: the content is re-read at
        /// least that often, so a missed commit is picked up by the next interval
        /// rather than staying invisible until the next unrelated write.
        /// </para>
        /// </remarks>
        private bool HasJournalChanged()
        {
            var loaded = _loadedStamp;
            if (loaded == null) return true;
            if (Environment.TickCount64 - loaded.ObservedAtTicks >= ReadPathRecheckIntervalMs)
                return true;
            if (string.IsNullOrWhiteSpace(_journalPath)) return false;
            try
            {
                var info = new FileInfo(_journalPath);
                if (!info.Exists) return loaded.Length >= 0;
                return info.LastWriteTimeUtc != loaded.LastWriteUtc || info.Length != loaded.Length;
            }
            // Unreadable metadata means "assume it moved": an extra reload is the
            // cheap direction, a skipped one could serve a fence we never saw.
            catch (IOException) { return true; }
            catch (UnauthorizedAccessException) { return true; }
        }

        /// <summary>
        /// Records what the journal looks like on disk right now. Called by every
        /// path that has just read or written it; a path that throws first leaves the
        /// previous stamp, so the next conditional refresh retries instead of trusting
        /// a file this instance did not verify.
        /// </summary>
        private void CaptureJournalBaseline()
        {
            if (string.IsNullOrWhiteSpace(_journalPath)) return;
            var info = new FileInfo(_journalPath);
            _loadedStamp = info.Exists
                ? new JournalStamp(info.LastWriteTimeUtc, info.Length, Environment.TickCount64)
                : new JournalStamp(DateTime.MinValue, -1, Environment.TickCount64);
        }

        internal JObject GetJournalStatus()
        {
            Refresh();
            var result = new JObject
            {
                ["status"] = IsHealthy ? "ok" : "error",
                ["healthy"] = IsHealthy,
                ["pendingCount"] = Count,
                ["pending"] = ProjectPending(Pending),
                ["truncated"] = Count > 32
            };
            if (!IsHealthy) result["error"] = BuildJournalBlockedEnvelope(JournalError)["error"];
            return result;
        }

        internal JObject RepairJournal(bool dryRun = true)
            => RepairJournalAsync(dryRun, CancellationToken.None).GetAwaiter().GetResult();

        private async Task<JObject> RepairJournalAsync(bool dryRun, CancellationToken cancellationToken)
        {
            await _journalLock.WaitAsync(cancellationToken).ConfigureAwait(false);
            try
            {
                try
                {
                    using var lease = await AcquireJournalLockAsync(JournalLeaseBudgetMs, cancellationToken).ConfigureAwait(false);
                    if (_journalObserved && !string.IsNullOrWhiteSpace(_journalPath) && !File.Exists(_journalPath))
                        throw new InvalidDataException("previously observed journal is missing");
                    var candidates = new Dictionary<string, RecoveryRequirement>();
                    foreach (var entry in _undurable.Values) Merge(candidates, entry);
                    if (!string.IsNullOrWhiteSpace(_journalPath) && File.Exists(_journalPath))
                        foreach (var entry in await ReadJournalAsync(_journalPath, cancellationToken).ConfigureAwait(false)) Merge(candidates, entry);
                    var temporaries = await TemporaryFilesAsync(cancellationToken).ConfigureAwait(false);
                    foreach (var temporary in temporaries)
                        foreach (var entry in await ReadJournalAsync(temporary, cancellationToken).ConfigureAwait(false)) Merge(candidates, entry);
                    ValidateSize(candidates.Values);
                    if (!dryRun)
                    {
                        if (!string.IsNullOrWhiteSpace(_journalPath) && File.Exists(_journalPath))
                        {
                            string journalPath = _journalPath;
                            await JournalDiskIo.RunAsync(() =>
                            {
                                using var source = new FileStream(journalPath, FileMode.Open, FileAccess.Read, FileShare.Read);
                                using var backup = new FileStream(journalPath + ".backup-" + Guid.NewGuid().ToString("N"),
                                    FileMode.CreateNew, FileAccess.Write, FileShare.None, 4096, FileOptions.WriteThrough);
                                source.CopyTo(backup);
                                backup.Flush(true);
                            }, cancellationToken).ConfigureAwait(false);
                        }
                        _pending = new ConcurrentDictionary<string, RecoveryRequirement>(candidates);
                        await PersistJournalAsync(cancellationToken).ConfigureAwait(false);
                        // Preserve recovery evidence, but remove it from the active
                        // candidate namespace only AFTER verified atomic publication.
                        await JournalDiskIo.RunAsync(() =>
                        {
                            foreach (var temporary in temporaries)
                                File.Move(temporary, temporary + ".reconciled");
                        }, cancellationToken).ConfigureAwait(false);
                        _journalError = string.Empty;
                        _journalHealthy = true;
                    }
                    return new JObject
                    {
                        ["status"] = "ok", ["dryRun"] = dryRun,
                        ["healthy"] = IsHealthy, ["repairable"] = true,
                        ["repaired"] = !dryRun, ["persisted"] = !dryRun && !string.IsNullOrWhiteSpace(_journalPath),
                        ["verified"] = !dryRun, ["pendingCount"] = candidates.Count,
                        ["pending"] = ProjectPending(candidates.Values),
                        ["truncated"] = candidates.Count > 32,
                        ["recoveredTemporaryFiles"] = temporaries.Length
                    };
                }
                catch (Exception ex)
                {
                    RecordFault("Mutation recovery journal repair failed: ", ex);
                    var result = BuildJournalBlockedEnvelope(JournalError);
                    result["dryRun"] = dryRun;
                    result["healthy"] = false;
                    result["repaired"] = false;
                    result["persisted"] = false;
                    result["verified"] = false;
                    result["pendingCount"] = Count;
                    return result;
                }
            }
            finally
            {
                _journalLock.Release();
            }
        }

        private async Task<FileStream?> AcquireJournalLockAsync(int leaseBudgetMs, CancellationToken cancellationToken)
        {
            if (string.IsNullOrWhiteSpace(_journalPath)) return null;
            var directory = Path.GetDirectoryName(Path.GetFullPath(_journalPath));
            Directory.CreateDirectory(directory!);
            var started = Environment.TickCount64;
            while (true)
            {
                cancellationToken.ThrowIfCancellationRequested();
                try
                {
                    var lease = new FileStream(_journalPath + ".lock", FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None);
                    _journalBusy = false;
                    return lease;
                }
                catch (IOException ex) when (JournalDiskIo.IsSharingViolation(ex))
                {
                    if (Environment.TickCount64 - started >= leaseBudgetMs) throw new JournalBusyException();
                    await Task.Delay(20, cancellationToken).ConfigureAwait(false);
                }
            }
        }

        private Task<string[]> TemporaryFilesAsync(CancellationToken cancellationToken)
        {
            if (string.IsNullOrWhiteSpace(_journalPath)) return Task.FromResult(Array.Empty<string>());
            string full = Path.GetFullPath(_journalPath);
            string dir = Path.GetDirectoryName(full)!;
            string pattern = Path.GetFileName(full) + ".tmp-*";
            return JournalDiskIo.RunAsync(
                () => Directory.GetFiles(dir, pattern)
                    .Where(path => !path.EndsWith(".reconciled", StringComparison.OrdinalIgnoreCase))
                    .ToArray(),
                cancellationToken);
        }

        private async Task ReloadTrustedJournalAsync(CancellationToken cancellationToken)
        {
            if (string.IsNullOrWhiteSpace(_journalPath)) return;
            var info = new FileInfo(_journalPath);
            var loaded = _loadedStamp;
            bool metadataUnchanged = _journalHealthy
                && loaded != null
                && _undurable.Count == 0
                && (info.Exists
                    ? loaded.Length >= 0
                        && info.LastWriteTimeUtc == loaded.LastWriteUtc
                        && info.Length == loaded.Length
                    : !_journalObserved && loaded.Length < 0);

            if (metadataUnchanged)
            {
                string[] fastTemporaries = await TemporaryFilesAsync(cancellationToken).ConfigureAwait(false);
                if (fastTemporaries.Length == 0)
                {
                    _loadedStamp = new JournalStamp(loaded!.LastWriteUtc, loaded.Length, Environment.TickCount64);
                    return;
                }
            }

            var merged = new Dictionary<string, RecoveryRequirement>();
            if (info.Exists)
            {
                Interlocked.Increment(ref _fullReloadCount);
                foreach (var entry in await ReadJournalAsync(_journalPath, cancellationToken).ConfigureAwait(false))
                    Merge(merged, entry);
                _journalObserved = true;
            }
            else if (_journalObserved) throw new InvalidDataException("previously observed journal is missing");
            foreach (var entry in _undurable.Values) Merge(merged, entry);
            _pending = new ConcurrentDictionary<string, RecoveryRequirement>(merged);
            if ((await TemporaryFilesAsync(cancellationToken).ConfigureAwait(false)).Length != 0)
                throw new InvalidDataException("uncommitted journal candidates require explicit journal_repair");
            // Only past the last check that can throw: a stamp captured before a
            // fault would make the read path trust a journal this load rejected.
            CaptureJournalBaseline();
        }

        private async Task<IReadOnlyList<RecoveryRequirement>> ReadJournalAsync(string path, CancellationToken cancellationToken)
        {
            var info = new FileInfo(path);
            if (info.Length <= 0 || info.Length > MaxJournalBytes)
                throw new InvalidDataException("journal size is outside the accepted bounds");
            string content = await JournalDiskIo.ReadAllTextAsync(path, cancellationToken).ConfigureAwait(false);
            JToken root = JToken.Parse(content);
            JArray entries = root is JArray legacy ? legacy
                : root is JObject envelope
                    && string.Equals(envelope["schemaVersion"]?.ToString(), JournalSchemaVersion, StringComparison.Ordinal)
                    && envelope["entries"] is JArray versioned ? versioned
                : throw new InvalidDataException("journal schemaVersion is missing or unsupported");
            if (entries.Count > MaxJournalEntries) throw new InvalidDataException("journal contains too many recovery fences");
            var result = new List<RecoveryRequirement>();
            foreach (var item in entries)
            {
                var requirement = item is JObject json ? json.ToObject<RecoveryRequirement>() : null;
                if (!IsValid(requirement)) throw new InvalidDataException("journal contains an invalid recovery fence");
                if (_defaultOwner.HasValue && !string.Equals(requirement!.OwnerKey, _defaultOwner.Value.Token, StringComparison.Ordinal))
                    throw new InvalidDataException("recovery fence belongs to another operational state scope");
                requirement!.RequiredAtUtc = requirement.RequiredAtUtc.ToUniversalTime();
                result.Add(requirement);
            }
            return result;
        }

        private static void Merge(IDictionary<string, RecoveryRequirement> entries, RecoveryRequirement entry)
        {
            string key = Key(entry.OwnerKey, entry.KbAlias, entry.Target, entry.Part,
                entry.TargetGuid, entry.TargetEntityKey, entry.TargetType, entry.TargetPath);
            if (!entries.TryGetValue(key, out var previous) || entry.RequiredAtUtc >= previous.RequiredAtUtc)
                entries[key] = entry;
        }

        private static byte[] ValidateSize(IEnumerable<RecoveryRequirement> entries)
        {
            var array = entries.ToArray();
            if (array.Length > MaxJournalEntries) throw new InvalidDataException("mutation recovery journal reached its entry limit");
            byte[] bytes = Encoding.UTF8.GetBytes(new JObject
            {
                ["schemaVersion"] = JournalSchemaVersion, ["entries"] = JArray.FromObject(array)
            }.ToString());
            if (bytes.LongLength > MaxJournalBytes) throw new InvalidDataException("mutation recovery journal exceeded its byte limit");
            return bytes;
        }

        // Caller owns both locks. Never delete the destination to work around a
        // sharing/ACL error: rename on the same volume is the atomic commit point.
        private async Task PersistJournalAsync(CancellationToken cancellationToken)
        {
            if (string.IsNullOrWhiteSpace(_journalPath)) return;
            var entries = Pending.ToArray();
            byte[] bytes = ValidateSize(entries);
            string temporary = await WriteCandidateAsync(bytes, cancellationToken).ConfigureAwait(false);
            // File.Replace can fail on Windows with "Unable to remove the file
            // to be replaced" even with a writable destination. Overwrite rename
            // avoids its metadata-merging semantics and retains atomicity.
            string destination = _journalPath;
            await JournalDiskIo.RunAsync(
                () => File.Move(temporary, destination, overwrite: true),
                cancellationToken).ConfigureAwait(false);
            var verified = await ReadJournalAsync(_journalPath, cancellationToken).ConfigureAwait(false);
            if (!JToken.DeepEquals(JArray.FromObject(entries), JArray.FromObject(verified)))
                throw new InvalidDataException("journal readback did not match the committed recovery fences");
            _undurable.Clear();
            _journalObserved = true;
            // The file this instance just committed is what the read path's change
            // signal is measured against; without this the next read would see its
            // own write as a peer's and take the lease for nothing.
            CaptureJournalBaseline();
        }

        private async Task<string> WriteCandidateAsync(byte[] bytes, CancellationToken cancellationToken)
        {
            string temporary = _journalPath + ".tmp-" + Guid.NewGuid().ToString("N");
            await JournalDiskIo.WriteAndSyncNewFileAsync(temporary, bytes, cancellationToken).ConfigureAwait(false);
            return temporary;
        }

        private static JArray ProjectPending(IEnumerable<RecoveryRequirement> pending) => new JArray(pending
            .OrderBy(item => item.RequiredAtUtc).ThenBy(item => item.Target, StringComparer.OrdinalIgnoreCase)
            .Take(32).Select(item => new JObject
            {
                ["kbAlias"] = item.KbAlias, ["target"] = item.Target, ["part"] = item.Part,
                ["scope"] = IsKbLevelRecovery(item) ? "kb" : "object",
                ["operationId"] = item.OperationId, ["requiredAtUtc"] = item.RequiredAtUtc,
                ["targetGuid"] = item.TargetGuid, ["targetEntityKey"] = item.TargetEntityKey,
                ["targetType"] = item.TargetType, ["targetPath"] = item.TargetPath,
                ["expectedVersion"] = item.ExpectedVersion
            }));

        private sealed class JournalBusyException : IOException { }

        /// <summary>
        /// The journal's metadata as one immutable value, so the read path can read
        /// timestamp, length and observation time without the lock and without the
        /// risk of pairing one field from a new stamp with another from the old.
        /// </summary>
        private sealed class JournalStamp
        {
            internal JournalStamp(DateTime lastWriteUtc, long length, long observedAtTicks)
            {
                LastWriteUtc = lastWriteUtc;
                Length = length;
                ObservedAtTicks = observedAtTicks;
            }

            internal DateTime LastWriteUtc { get; }
            /// <summary>-1 when the journal was not on disk at observation time.</summary>
            internal long Length { get; }
            internal long ObservedAtTicks { get; }
        }

        private void RecordFault(string prefix, Exception exception)
        {
            if (exception is JournalBusyException) _journalBusy = true;
            else MarkJournalUnhealthy(prefix + exception.Message);
        }

        private void MarkJournalUnhealthy(string message)
        {
            _journalError = message ?? "Mutation recovery journal unavailable.";
            _journalHealthy = false;
        }

        private static bool IsValid(RecoveryRequirement? requirement)
            => requirement != null
                && !string.IsNullOrWhiteSpace(requirement.KbAlias)
                && !string.IsNullOrWhiteSpace(requirement.Target)
                && !string.IsNullOrWhiteSpace(requirement.Part)
                && requirement.RequiredAtUtc != default;

        private string? FindKey(string ownerKey, string kbAlias, string target, string? part)
        {
            string prefix = KeyPrefix(ownerKey, kbAlias, target, part);
            return _pending
                .Where(pair => pair.Key.StartsWith(prefix, StringComparison.Ordinal))
                .OrderBy(pair => pair.Value.RequiredAtUtc)
                .Select(pair => pair.Key)
                .FirstOrDefault();
        }

        private static string Prefix(string kbAlias, string target)
            => kbAlias.Trim().ToLowerInvariant() + "|" + target.Trim().ToLowerInvariant();

        private static string KeyPrefix(string ownerKey, string kbAlias, string target, string? part)
            => (ownerKey ?? string.Empty).Trim().ToLowerInvariant() + "|"
                + Prefix(kbAlias, target) + "|"
                + (string.IsNullOrWhiteSpace(part) ? "source" : part.Trim().ToLowerInvariant()) + "|";

        private static string Key(string kbAlias, string target, string? part)
            => Key(string.Empty, kbAlias, target, part, null, null, null, null);

        private static string Key(string ownerKey, string kbAlias, string target, string? part)
            => Key(ownerKey, kbAlias, target, part, null, null, null, null);

        private static string Key(
            string ownerKey, string kbAlias, string target, string? part,
            string? targetGuid, string? targetEntityKey, string? targetType, string? targetPath)
            => KeyPrefix(ownerKey, kbAlias, target, part)
                + string.Join("|", new[]
                {
                    Normalize(targetGuid)?.ToLowerInvariant() ?? string.Empty,
                    Normalize(targetEntityKey)?.ToLowerInvariant() ?? string.Empty,
                    Normalize(targetType)?.ToLowerInvariant() ?? string.Empty,
                    Normalize(targetPath)?.ToLowerInvariant() ?? string.Empty
                });
    }

    internal sealed class RecoveryRequirement
    {
        public string KbAlias { get; set; } = string.Empty;
        public string OwnerKey { get; set; } = string.Empty;
        public string Target { get; set; } = string.Empty;
        public string Part { get; set; } = string.Empty;
        public string OperationId { get; set; } = string.Empty;
        public string TargetGuid { get; set; } = string.Empty;
        public string TargetEntityKey { get; set; } = string.Empty;
        public string TargetType { get; set; } = string.Empty;
        public string TargetPath { get; set; } = string.Empty;
        public string ExpectedVersion { get; set; } = string.Empty;
        public string[] PropertyNames { get; set; } = Array.Empty<string>();
        public DateTime RequiredAtUtc { get; set; }
    }
}
