using System;
using System.Collections;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Threading;
using Artech.Architecture.Common.Helpers;
using Artech.Architecture.Common.Objects;
using Artech.Architecture.Common.Services;
using GxMcp.Worker.Helpers;
using GxMcp.Worker.Models;
using Newtonsoft.Json.Linq;

namespace GxMcp.Worker.Services
{
    /// <summary>
    /// genexus_kb_version — KB model-version management (Create Version / Branch /
    /// Activate / Revert) over the GeneXus SDK's static
    /// <see cref="KBVersionHelper"/>. This is the version-tree surface, distinct
    /// from <c>genexus_versioning</c> (object-level history/undo/time-travel).
    ///
    /// action=list and action=changed_objects are read-only: list enumerates
    /// <see cref="KBVersion.GetAll(KnowledgeBase)"/> against the open KB and
    /// reports which one <see cref="KBVersion.GetActive(KnowledgeBase)"/> says is
    /// active. freeze/branch/set_active/revert mutate the KB's version tree via
    /// the same code path the IDE's Version menu uses.
    /// changed_objects compares the active Design model with a frozen model snapshot
    /// through the SDK's version-model surfaces and IComparerService content checks;
    /// it never queries internal tables.
    ///
    /// See docs/sdk-probe/INDEX.md (KBVersionHelper / KBVersion) for the
    /// reflected surface this was built against.
    /// </summary>
    public class KbVersionService
    {
        internal const int DeltaCacheMaxEntries = 4;
        internal static readonly TimeSpan DeltaCacheTtl = TimeSpan.FromSeconds(30);

        private readonly KbService _kb;
        private readonly ChangedObjectsSnapshotCache _deltaCache;

        public KbVersionService(KbService kb)
            : this(kb, new ChangedObjectsSnapshotCache(DeltaCacheMaxEntries, DeltaCacheTtl))
        {
        }

        internal KbVersionService(KbService kb, ChangedObjectsSnapshotCache deltaCache)
        {
            _kb = kb;
            _deltaCache = deltaCache ?? new ChangedObjectsSnapshotCache(DeltaCacheMaxEntries, DeltaCacheTtl);
        }

        internal ChangedObjectsSnapshotCache DeltaCache => _deltaCache;

        public string Run(JObject args)
        {
            string action = args?["action"]?.ToString();
            if (string.IsNullOrWhiteSpace(action)) action = "list";
            action = action.Trim().ToLowerInvariant();

            KnowledgeBase kbase;
            try
            {
                kbase = _kb?.GetKB() as KnowledgeBase;
            }
            catch (Exception ex)
            {
                return VersionFailure(ex);
            }

            if (kbase == null)
            {
                return McpResponse.Err(
                    code: "NoOpenKb",
                    message: "No KB is currently open.",
                    hint: "Open a KB first (genexus_kb action=open).");
            }

            switch (action)
            {
                case "list":
                    try { return ListVersions(kbase); }
                    finally { ActiveModelSnapshot.Capture(kbase); }
                case "changed_objects": return ChangedObjects(kbase, args);
                case "freeze": return ChangingActiveVersion(kbase, () => Freeze(kbase, args));
                case "branch": return ChangingActiveVersion(kbase, () => Branch(kbase, args));
                case "set_active": return ChangingActiveVersion(kbase, () => SetActive(kbase, args));
                case "revert": return ChangingActiveVersion(kbase, () => Revert(kbase, args));
                default:
                    return McpResponse.Err(
                        code: "BadAction",
                        message: "Unknown action '" + action + "'. Expected one of: list, changed_objects, freeze, branch, set_active, revert.",
                        hint: "Pass action=list to enumerate versions first.");
            }
        }

        /// <summary>
        /// Runs a version-tree operation that may change the active version: the engine's view of the
        /// active Design model and any cached version delta snapshots are cleared first and the active
        /// model snapshot is observed again once the SDK call returns or throws.
        /// </summary>
        internal string ChangingActiveVersion(KnowledgeBase kbase, Func<string> operation)
        {
            _deltaCache.Clear();
            ActiveModelSnapshot.Clear();
            try { return operation(); }
            finally
            {
                _deltaCache.Clear();
                ActiveModelSnapshot.Capture(kbase);
            }
        }

        private string ListVersions(KnowledgeBase kbase)
        {
            try
            {
                KBVersion active = SafeGetActive(kbase);
                var versions = new JArray();
                foreach (KBVersion v in KBVersion.GetAll(kbase))
                {
                    versions.Add(DescribeVersion(v, active));
                }
                return McpResponse.Ok(
                    code: "KbVersionListRetrieved",
                    result: new JObject
                    {
                        ["versions"] = versions,
                        ["activeVersion"] = active?.Name,
                        ["source"] = "sdk:KBVersion"
                    });
            }
            catch (Exception ex)
            {
                return VersionFailure(ex);
            }
        }

        private string ChangedObjects(KnowledgeBase kbase, JObject args)
        {
            string requestedVersion = args?["fromVersion"]?.ToString();
            KBVersion frozen;
            string resolveError = ResolveFrozenVersion(kbase, requestedVersion, out frozen);
            if (resolveError != null) return resolveError;

            int offset = args?["offset"]?.ToObject<int?>() ?? 0;
            int limit = args?["limit"]?.ToObject<int?>() ?? 50;
            if (offset < 0 || limit <= 0)
            {
                return McpResponse.Err(
                    code: "BadArgs",
                    message: "offset must be >= 0 and limit must be > 0.",
                    hint: "Use offset=0 and a limit between 1 and 200.");
            }
            limit = Math.Min(limit, 200);

            try
            {
                KBModel design = kbase.DesignModel;
                if (design == null || design.Objects == null)
                    return ChangedObjectsNotSupported();

                ChangedObjectsCacheKey cacheKey = BuildChangedObjectsCacheKey(kbase, design, frozen);
                IndexStamp indexStamp = CaptureIndexStamp();

                if (!_deltaCache.TryGetPage(cacheKey, indexStamp, offset, out ChangedObjectsSnapshot snapshot))
                {
                    FrozenObjectSnapshot frozenSnapshot = TryGetFrozenObjects(design, frozen);
                    if (frozenSnapshot?.Objects == null)
                        return ChangedObjectsNotSupported();

                    var baselineByIdentity = BuildObjectMap(frozenSnapshot.Objects, out int baselineMetadataExcluded);
                    var changes = new List<ChangedObjectRecord>();
                    int designMetadataExcluded = 0;
                    IComparerService comparer = null;
                    var seenDesign = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                    var parentPathCache = new Dictionary<Guid, string>();
                    foreach (KBObject current in design.Objects.GetAll() ?? Enumerable.Empty<KBObject>())
                    {
                        string identity = StableObjectIdentity(current);
                        if (string.IsNullOrWhiteSpace(identity) || string.IsNullOrWhiteSpace(current?.Name))
                        {
                            designMetadataExcluded++;
                            continue;
                        }
                        if (!seenDesign.Add(identity)) continue;

                        string changeType;
                        if (!baselineByIdentity.TryGetValue(identity, out var previous))
                            changeType = "NEW";
                        else if (!TryCompareContent(ref comparer, previous, current, out bool changed))
                            return ChangedObjectsNotSupported();
                        else if (changed)
                            changeType = "CHANGED";
                        else
                            continue;

                        changes.Add(CaptureChangedObjectRecord(current, changeType, identity, parentPathCache));
                    }

                    snapshot = new ChangedObjectsSnapshot(
                        SortChangedObjects(changes),
                        baselineMetadataExcluded + designMetadataExcluded,
                        frozenSnapshot.Source);
                    _deltaCache.Set(cacheKey, indexStamp, snapshot);
                }

                JObject result = BuildChangedObjectsPageResult(frozen.Name, snapshot, offset, limit);
                return McpResponse.Ok(code: "ChangedObjectsListed", result: result);
            }
            catch (Exception ex)
            {
                GxMcp.Worker.Helpers.Logger.Debug("[KB-VERSION-DELTA] SDK comparison unavailable: " + ex.Message);
                return ChangedObjectsNotSupported();
            }
        }

        private static string ResolveFrozenVersion(KnowledgeBase kbase, string requestedName, out KBVersion frozen)
        {
            frozen = null;
            if (!string.IsNullOrWhiteSpace(requestedName))
            {
                string error = ResolveVersion(kbase, requestedName, out frozen);
                if (error != null) return error;
                if (!IsFrozen(frozen))
                {
                    return McpResponse.Err(
                        code: "VersionNotFrozen",
                        message: "Version '" + requestedName + "' is not frozen; changed_objects requires a frozen version.",
                        hint: "Pass fromVersion with a frozen version returned by action=list.");
                }
                return null;
            }

            try
            {
                frozen = KBVersion.GetAll(kbase)
                    .Where(IsFrozen)
                    .OrderByDescending(v => SdkReflection.Safe(() => v.LastUpdate))
                    .ThenBy(v => v.Name ?? string.Empty, StringComparer.OrdinalIgnoreCase)
                    .FirstOrDefault();
            }
            catch (Exception ex)
            {
                GxMcp.Worker.Helpers.Logger.Debug("[KB-VERSION-DELTA] Could not resolve latest frozen version: " + ex.Message);
            }

            return frozen != null
                ? null
                : McpResponse.Err(
                    code: "NoFrozenVersion",
                    message: "No frozen KB version is available for comparison.",
                    hint: "Create a frozen version with genexus_kb_version action=freeze, then retry changed_objects.");
        }

        private string Freeze(KnowledgeBase kbase, JObject args)
        {
            string name = args?["name"]?.ToString();
            if (string.IsNullOrWhiteSpace(name))
            {
                return McpResponse.Err(code: "BadArgs", message: "name is required for action=freeze.", hint: "Pass name=<new version name>.");
            }
            string description = args?["description"]?.ToString() ?? string.Empty;
            bool backupModel = args?["backupModel"]?.ToObject<bool?>() ?? false;

            KBVersion parent;
            string err = ResolveOrActive(kbase, args?["parentVersion"]?.ToString(), out parent);
            if (err != null) return err;

            try
            {
                KBVersion created = KBVersionHelper.FreezeModel(name, description, parent, backupModel);
                KBVersion active = SafeGetActive(kbase);
                return McpResponse.Ok(code: "KbVersionFrozen", result: DescribeVersion(created, active));
            }
            catch (Exception ex)
            {
                return VersionFailure(ex, NameOrParentHint);
            }
        }

        private string Branch(KnowledgeBase kbase, JObject args)
        {
            string name = args?["name"]?.ToString();
            if (string.IsNullOrWhiteSpace(name))
            {
                return McpResponse.Err(code: "BadArgs", message: "name is required for action=branch.", hint: "Pass name=<new branch name>.");
            }
            string description = args?["description"]?.ToString() ?? string.Empty;
            bool includeEnvironments = args?["includeEnvironments"]?.ToObject<bool?>() ?? false;

            KBVersion parent;
            string err = ResolveOrActive(kbase, args?["parentVersion"]?.ToString(), out parent);
            if (err != null) return err;
            string parentError = BranchParentError(SdkReflection.Safe(() => parent.Name), TryIsFrozen(parent));
            if (parentError != null) return parentError;

            try
            {
                KBVersion created = BranchModelCompatible(name, description, parent, includeEnvironments);
                KBVersion active = SafeGetActive(kbase);
                return McpResponse.Ok(code: "KbVersionBranched", result: DescribeVersion(created, active));
            }
            catch (Exception ex)
            {
                return VersionFailure(ex, NameOrParentHint);
            }
        }

        private string SetActive(KnowledgeBase kbase, JObject args)
        {
            string targetName = args?["targetVersion"]?.ToString();
            if (string.IsNullOrWhiteSpace(targetName))
            {
                return McpResponse.Err(code: "BadArgs", message: "targetVersion is required for action=set_active.", hint: "Call action=list to see existing version names.");
            }

            KBVersion target;
            string err = ResolveVersion(kbase, targetName, out target);
            if (err != null) return err;

            if (!string.IsNullOrWhiteSpace(Environment.GetEnvironmentVariable(WriteDestinationGuard.VersionVariable)) && target.IsFrozen)
                return McpResponse.Err(code: "WriteDestinationVersionNotWritable", message: "The pinned target version is frozen; activation was not performed.", hint: "Choose a writable version explicitly in the profile.");

            try
            {
                if (args?["autoUpdate"] != null)
                {
#if GXMCP_SDK_EV3
                    return Evolution3Unsupported.Refuse("genexus_kb_version", "set_active", "activation with autoUpdate");
#else
                    bool autoUpdate = args["autoUpdate"].ToObject<bool>();
                    KBVersionHelper.SetAsActive(target, autoUpdate);
#endif
                }
                else
                {
                    KBVersionHelper.SetAsActive(target);
                }
                return McpResponse.Ok(code: "KbVersionActivated", result: DescribeVersion(target, target));
            }
            catch (Exception ex)
            {
                return VersionFailure(ex);
            }
        }

        private string Revert(KnowledgeBase kbase, JObject args)
        {
            string toName = args?["targetVersion"]?.ToString();
            if (string.IsNullOrWhiteSpace(toName))
            {
                return McpResponse.Err(
                    code: "BadArgs",
                    message: "targetVersion is required for action=revert (the version to revert TO).",
                    hint: "Call action=list to see existing version names.");
            }

            KBVersion to;
            string errTo = ResolveVersion(kbase, toName, out to);
            if (errTo != null) return errTo;

            KBVersion from;
            string errFrom = ResolveOrActive(kbase, args?["fromVersion"]?.ToString(), out from);
            if (errFrom != null) return errFrom;

            try
            {
                KBVersionHelper.Revert(from, to);
                KBVersion active = SafeGetActive(kbase);
                return McpResponse.Ok(
                    code: "KbVersionReverted",
                    result: new JObject
                    {
                        ["from"] = from?.Name,
                        ["to"] = to?.Name,
                        ["activeVersion"] = active?.Name
                    });
            }
            catch (Exception ex)
            {
                return VersionFailure(ex);
            }
        }

        private sealed class FrozenObjectSnapshot
        {
            public IEnumerable<KBObject> Objects { get; set; }
            public string Source { get; set; }
        }

        private static FrozenObjectSnapshot TryGetFrozenObjects(KBModel design, KBVersion version)
        {
            try
            {
                object versionModel = VersionModelOf(version);
                if (versionModel is KBModel typedVersionModel && typedVersionModel.Objects != null)
                    return new FrozenObjectSnapshot
                    {
                        Objects = typedVersionModel.Objects.GetAll(),
                        Source = "sdk:KBVersion.Model"
                    };
                // GeneXus 16 exposes KBVersion.Model through a different
                // framework base type. Keep the same SDK authority without a
                // compile-time cast that only exists in newer majors.
                object versionObjects = versionModel?.GetType().GetProperty("Objects", BindingFlags.Public | BindingFlags.Instance)?.GetValue(versionModel, null);
                MethodInfo versionGetAll = versionObjects?.GetType().GetMethod("GetAll", BindingFlags.Public | BindingFlags.Instance);
                object all = versionGetAll?.Invoke(versionObjects, null);
                if (all is IEnumerable<KBObject> typedObjects)
                    return new FrozenObjectSnapshot
                    {
                        Objects = typedObjects,
                        Source = "sdk:KBVersion.Model(reflection)"
                    };
                if (all is IEnumerable enumerableObjects)
                {
                    var fallbackObjects = enumerableObjects.Cast<object>().OfType<KBObject>().ToList();
                    if (fallbackObjects.Count > 0)
                        return new FrozenObjectSnapshot
                        {
                            Objects = fallbackObjects,
                            Source = "sdk:KBVersion.Model(reflection-enumerable)"
                        };
                }
            }
            catch (Exception ex)
            {
                GxMcp.Worker.Helpers.Logger.Debug("[KB-VERSION-DELTA] Frozen KBVersion.Model unavailable: " + ex.Message);
            }

            try
            {
                Type type = typeof(KBModel).Assembly.GetType(
                    "Artech.Architecture.Common.Objects.KBModelVersionObjects", false);
                ConstructorInfo ctor = type?.GetConstructor(new[] { typeof(KBModel), typeof(DateTime) });
                MethodInfo getAll = type?.GetMethod("GetAll", BindingFlags.Public | BindingFlags.Instance);
                if (ctor == null || getAll == null) return null;
                object view = ctor.Invoke(new object[] { design, version.LastUpdate });
                return new FrozenObjectSnapshot
                {
                    Objects = (getAll.Invoke(view, null) as IEnumerable)?.Cast<object>().OfType<KBObject>().ToArray(),
                    Source = "sdk:KBModelVersionObjects"
                };
            }
            catch (Exception ex)
            {
                GxMcp.Worker.Helpers.Logger.Debug("[KB-VERSION-DELTA] KBModelVersionObjects unavailable: " + ex.Message);
                return null;
            }
        }

        // GeneXus 16-18 name the frozen version's model KBVersion.Model. GeneXus X Evolution 3 names it
        // KBVersion.ModelVersion, and its KBVersion.Model is the entity's Udm model (ModelNone), so
        // ModelVersion wins whenever the SDK has it.
        internal static object VersionModelOf(object version)
        {
            if (version == null) return null;
            foreach (string name in new[] { "ModelVersion", "Model" })
            {
                object model = version.GetType().GetProperty(name, BindingFlags.Public | BindingFlags.Instance)?.GetValue(version, null);
                if (model != null) return model;
            }
            return null;
        }

        private static Dictionary<string, KBObject> BuildObjectMap(IEnumerable<KBObject> objects, out int metadataExcluded)
        {
            metadataExcluded = 0;
            var result = new Dictionary<string, KBObject>(StringComparer.OrdinalIgnoreCase);
            foreach (KBObject obj in objects ?? Enumerable.Empty<KBObject>())
            {
                string identity = StableObjectIdentity(obj);
                if (string.IsNullOrWhiteSpace(identity) || string.IsNullOrWhiteSpace(obj?.Name))
                {
                    metadataExcluded++;
                    continue;
                }
                if (!result.ContainsKey(identity)) result[identity] = obj;
            }
            return result;
        }

        internal sealed class ChangedObjectRecord
        {
            public ChangedObjectRecord(
                string changeType,
                string name,
                string type,
                string lastUpdate,
                string identity,
                string parentPath)
            {
                ChangeType = changeType ?? string.Empty;
                Name = name ?? string.Empty;
                Type = type;
                LastUpdate = lastUpdate ?? string.Empty;
                Identity = identity ?? string.Empty;
                ParentPath = parentPath;
                IsGuidIdentity = Identity.StartsWith("guid:", StringComparison.OrdinalIgnoreCase);
                if (IsGuidIdentity)
                    IdentityValue = Identity.Substring("guid:".Length);
                else if (Identity.StartsWith("entityKey:", StringComparison.OrdinalIgnoreCase))
                    IdentityValue = Identity.Substring("entityKey:".Length);
                else
                    IdentityValue = Identity;
            }

            public string ChangeType { get; }
            public string Name { get; }
            public string Type { get; }
            public string LastUpdate { get; }
            public string Identity { get; }
            public string ParentPath { get; }
            public bool IsGuidIdentity { get; }
            public string IdentityValue { get; }
        }

        internal sealed class ChangedObjectsSnapshot
        {
            public ChangedObjectsSnapshot(ChangedObjectRecord[] items, int metadataExcluded, string baselineSource)
            {
                Items = items ?? Array.Empty<ChangedObjectRecord>();
                MetadataExcluded = metadataExcluded;
                BaselineSource = baselineSource;
            }

            public ChangedObjectRecord[] Items { get; }
            public int MetadataExcluded { get; }
            public string BaselineSource { get; }
        }

        internal readonly struct IndexStamp : IEquatable<IndexStamp>
        {
            public static readonly IndexStamp None = new IndexStamp(false, DateTime.MinValue, 0);

            public IndexStamp(bool hasIndex, DateTime lastUpdated, long graphRevision)
            {
                HasIndex = hasIndex;
                LastUpdated = lastUpdated;
                GraphRevision = graphRevision;
            }

            public bool HasIndex { get; }
            public DateTime LastUpdated { get; }
            public long GraphRevision { get; }

            public static IndexStamp FromIndex(SearchIndex index)
            {
                if (index == null) return None;
                long revision = Interlocked.Read(ref index.GraphRevision);
                return new IndexStamp(true, index.LastUpdated, revision);
            }

            public bool Equals(IndexStamp other)
            {
                return HasIndex == other.HasIndex
                    && LastUpdated == other.LastUpdated
                    && GraphRevision == other.GraphRevision;
            }

            public override bool Equals(object obj)
            {
                return obj is IndexStamp other && Equals(other);
            }

            public override int GetHashCode()
            {
                unchecked
                {
                    int hash = 17;
                    hash = hash * 31 + HasIndex.GetHashCode();
                    hash = hash * 31 + LastUpdated.GetHashCode();
                    hash = hash * 31 + GraphRevision.GetHashCode();
                    return hash;
                }
            }
        }

        internal sealed class ChangedObjectsCacheKey : IEquatable<ChangedObjectsCacheKey>
        {
            public ChangedObjectsCacheKey(
                string kbLocation,
                int designModelId,
                Guid activeVersionGuid,
                Guid frozenVersionGuid,
                DateTime frozenLastUpdateUtc,
                string frozenVersionName = null)
            {
                KbLocation = NormalizeKbLocation(kbLocation);
                DesignModelId = designModelId;
                ActiveVersionGuid = activeVersionGuid;
                FrozenVersionGuid = frozenVersionGuid;
                FrozenLastUpdateUtc = frozenLastUpdateUtc.Kind == DateTimeKind.Unspecified
                    ? DateTime.SpecifyKind(frozenLastUpdateUtc, DateTimeKind.Utc)
                    : frozenLastUpdateUtc.ToUniversalTime();
                FrozenVersionName = (frozenVersionName ?? string.Empty).Trim();
            }

            public string KbLocation { get; }
            public int DesignModelId { get; }
            public Guid ActiveVersionGuid { get; }
            public Guid FrozenVersionGuid { get; }
            public DateTime FrozenLastUpdateUtc { get; }
            public string FrozenVersionName { get; }

            internal static string NormalizeKbLocation(string kbLocation)
            {
                if (string.IsNullOrWhiteSpace(kbLocation)) return string.Empty;
                string trimmed = kbLocation.Trim();
                try
                {
                    trimmed = Path.GetFullPath(trimmed);
                }
                catch { }
                return trimmed.TrimEnd('\\', '/');
            }

            public bool Equals(ChangedObjectsCacheKey other)
            {
                if (ReferenceEquals(other, null)) return false;
                if (ReferenceEquals(this, other)) return true;
                return string.Equals(KbLocation, other.KbLocation, StringComparison.OrdinalIgnoreCase)
                    && DesignModelId == other.DesignModelId
                    && ActiveVersionGuid == other.ActiveVersionGuid
                    && FrozenVersionGuid == other.FrozenVersionGuid
                    && FrozenLastUpdateUtc == other.FrozenLastUpdateUtc
                    && string.Equals(FrozenVersionName, other.FrozenVersionName, StringComparison.OrdinalIgnoreCase);
            }

            public override bool Equals(object obj)
            {
                return Equals(obj as ChangedObjectsCacheKey);
            }

            public override int GetHashCode()
            {
                unchecked
                {
                    int hash = 17;
                    hash = hash * 31 + StringComparer.OrdinalIgnoreCase.GetHashCode(KbLocation ?? string.Empty);
                    hash = hash * 31 + DesignModelId.GetHashCode();
                    hash = hash * 31 + ActiveVersionGuid.GetHashCode();
                    hash = hash * 31 + FrozenVersionGuid.GetHashCode();
                    hash = hash * 31 + FrozenLastUpdateUtc.GetHashCode();
                    hash = hash * 31 + StringComparer.OrdinalIgnoreCase.GetHashCode(FrozenVersionName ?? string.Empty);
                    return hash;
                }
            }
        }

        internal sealed class ChangedObjectsSnapshotCache
        {
            private sealed class Entry
            {
                public Entry(ChangedObjectsSnapshot snapshot, IndexStamp indexStamp, DateTime createdAtUtc)
                {
                    Snapshot = snapshot;
                    IndexStamp = indexStamp;
                    CreatedAtUtc = createdAtUtc;
                    LastAccessedUtc = createdAtUtc;
                }

                public ChangedObjectsSnapshot Snapshot { get; }
                public IndexStamp IndexStamp { get; }
                public DateTime CreatedAtUtc { get; }
                public DateTime LastAccessedUtc { get; set; }
            }

            private readonly object _gate = new object();
            private readonly Dictionary<ChangedObjectsCacheKey, Entry> _entries = new Dictionary<ChangedObjectsCacheKey, Entry>();
            private readonly int _maxEntries;
            private readonly TimeSpan _ttl;
            private readonly Func<DateTime> _utcNow;

            public ChangedObjectsSnapshotCache(int maxEntries, TimeSpan ttl, Func<DateTime> utcNow = null)
            {
                _maxEntries = Math.Max(1, maxEntries);
                _ttl = ttl > TimeSpan.Zero ? ttl : TimeSpan.Zero;
                _utcNow = utcNow ?? (() => DateTime.UtcNow);
            }

            public int Count
            {
                get
                {
                    lock (_gate)
                    {
                        return _entries.Count;
                    }
                }
            }

            public bool TryGet(ChangedObjectsCacheKey key, IndexStamp currentStamp, out ChangedObjectsSnapshot snapshot)
            {
                snapshot = null;
                if (key == null) return false;

                lock (_gate)
                {
                    if (!_entries.TryGetValue(key, out Entry entry))
                        return false;

                    DateTime nowUtc = _utcNow();
                    if (IsExpired(entry, nowUtc) || !entry.IndexStamp.Equals(currentStamp))
                    {
                        _entries.Remove(key);
                        return false;
                    }

                    entry.LastAccessedUtc = nowUtc;
                    snapshot = entry.Snapshot;
                    return true;
                }
            }

            // Only a later page reuses the scan. The index stamp moves after a write is indexed, or
            // never for some writes, so a first page always reads the model again.
            public bool TryGetPage(ChangedObjectsCacheKey key, IndexStamp currentStamp, int offset, out ChangedObjectsSnapshot snapshot)
            {
                snapshot = null;
                return offset > 0 && TryGet(key, currentStamp, out snapshot);
            }

            public void Set(ChangedObjectsCacheKey key, IndexStamp indexStamp, ChangedObjectsSnapshot snapshot)
            {
                if (key == null || snapshot == null) return;

                lock (_gate)
                {
                    DateTime nowUtc = _utcNow();
                    PurgeExpiredLocked(nowUtc);

                    if (!_entries.ContainsKey(key) && _entries.Count >= _maxEntries)
                    {
                        EvictLeastRecentlyUsedLocked();
                    }

                    _entries[key] = new Entry(snapshot, indexStamp, nowUtc);
                }
            }

            public ChangedObjectsSnapshot GetOrAdd(
                ChangedObjectsCacheKey key,
                IndexStamp currentStamp,
                Func<ChangedObjectsSnapshot> factory)
            {
                if (TryGet(key, currentStamp, out ChangedObjectsSnapshot cached))
                    return cached;

                ChangedObjectsSnapshot computed = factory();
                if (computed != null)
                    Set(key, currentStamp, computed);
                return computed;
            }

            public void Clear()
            {
                lock (_gate)
                {
                    _entries.Clear();
                }
            }

            private bool IsExpired(Entry entry, DateTime nowUtc)
            {
                return nowUtc - entry.CreatedAtUtc >= _ttl;
            }

            private void PurgeExpiredLocked(DateTime nowUtc)
            {
                List<ChangedObjectsCacheKey> expired = null;
                foreach (var kv in _entries)
                {
                    if (IsExpired(kv.Value, nowUtc))
                    {
                        expired = expired ?? new List<ChangedObjectsCacheKey>();
                        expired.Add(kv.Key);
                    }
                }
                if (expired == null) return;
                foreach (var key in expired)
                {
                    _entries.Remove(key);
                }
            }

            private void EvictLeastRecentlyUsedLocked()
            {
                ChangedObjectsCacheKey oldestKey = null;
                DateTime oldestAccess = DateTime.MaxValue;
                foreach (var kv in _entries)
                {
                    if (kv.Value.LastAccessedUtc < oldestAccess)
                    {
                        oldestAccess = kv.Value.LastAccessedUtc;
                        oldestKey = kv.Key;
                    }
                }
                if (oldestKey != null)
                {
                    _entries.Remove(oldestKey);
                }
            }
        }

        private IndexStamp CaptureIndexStamp()
        {
            try
            {
                SearchIndex index = _kb?.GetIndexCache()?.GetIndex();
                return IndexStamp.FromIndex(index);
            }
            catch
            {
                return IndexStamp.None;
            }
        }

        private static ChangedObjectsCacheKey BuildChangedObjectsCacheKey(KnowledgeBase kbase, KBModel design, KBVersion frozen)
        {
            string kbLocation = SdkReflection.Safe(() => kbase.Location);
            int designModelId = SdkReflection.Safe(() => design.Id);
            KBVersion active = SafeGetActive(kbase);
            Guid activeGuid = SdkReflection.Safe(() => active != null ? active.Guid : Guid.Empty);
            Guid frozenGuid = SdkReflection.Safe(() => frozen != null ? frozen.Guid : Guid.Empty);
            DateTime frozenLastUpdate = SdkReflection.Safe(() => frozen != null ? frozen.LastUpdate : DateTime.MinValue).ToUniversalTime();
            string frozenName = SdkReflection.Safe(() => frozen?.Name);
            return new ChangedObjectsCacheKey(kbLocation, designModelId, activeGuid, frozenGuid, frozenLastUpdate, frozenName);
        }

        private static ChangedObjectRecord CaptureChangedObjectRecord(
            KBObject obj,
            string changeType,
            string identity,
            Dictionary<Guid, string> parentPathCache)
        {
            return new ChangedObjectRecord(
                changeType: changeType,
                name: obj.Name,
                type: SdkReflection.Safe(() => obj.TypeDescriptor?.Name),
                lastUpdate: SdkReflection.Safe(() => obj.LastUpdate).ToUniversalTime().ToString("o"),
                identity: identity,
                parentPath: ParentPath(obj, parentPathCache));
        }

        internal static ChangedObjectRecord[] SortChangedObjects(IEnumerable<ChangedObjectRecord> records)
        {
            if (records == null) return Array.Empty<ChangedObjectRecord>();
            return records
                .OrderBy(item => item.Name ?? string.Empty, StringComparer.OrdinalIgnoreCase)
                .ThenBy(item => item.Type ?? string.Empty, StringComparer.OrdinalIgnoreCase)
                .ThenBy(item => item.IdentityValue ?? string.Empty, StringComparer.OrdinalIgnoreCase)
                .ToArray();
        }

        internal static JObject ToChangedObjectJson(ChangedObjectRecord record)
        {
            var result = new JObject
            {
                ["changeType"] = record.ChangeType,
                ["name"] = record.Name,
                ["type"] = record.Type,
                ["lastUpdate"] = record.LastUpdate,
                ["identitySource"] = record.IsGuidIdentity ? "guid" : "entityKey"
            };
            if (record.IsGuidIdentity)
                result["guid"] = record.IdentityValue;
            else
                result["entityKey"] = record.IdentityValue;
            if (!string.IsNullOrWhiteSpace(record.ParentPath))
                result["parentPath"] = record.ParentPath;
            return result;
        }

        internal static JObject BuildChangedObjectsPageResult(
            string fromVersionName,
            ChangedObjectsSnapshot snapshot,
            int offset,
            int limit,
            Action<ChangedObjectRecord> onProject = null)
        {
            ChangedObjectRecord[] items = snapshot?.Items ?? Array.Empty<ChangedObjectRecord>();
            int total = items.Length;
            int start = Math.Min(offset, total);
            int count = Math.Min(limit, total - start);
            var page = new JArray();
            for (int i = 0; i < count; i++)
            {
                ChangedObjectRecord record = items[start + i];
                onProject?.Invoke(record);
                page.Add(ToChangedObjectJson(record));
            }
            int nextOffset = offset + count;
            return new JObject
            {
                ["fromVersion"] = fromVersionName,
                ["fromVersionFrozen"] = true,
                ["activeModel"] = "Design",
                ["changeDetection"] = "sdk:KBObject.LastUpdate(candidate)+IComparerService.AreEqualInContent",
                ["items"] = page,
                ["offset"] = offset,
                ["limit"] = limit,
                ["returned"] = count,
                ["total"] = total,
                ["hasMore"] = nextOffset < total,
                ["nextOffset"] = nextOffset < total ? nextOffset : (JToken)null,
                ["metadataExcluded"] = snapshot?.MetadataExcluded ?? 0,
                ["baselineSource"] = snapshot?.BaselineSource,
                ["source"] = snapshot?.BaselineSource
            };
        }

        private static string StableObjectIdentity(KBObject obj)
        {
            if (obj == null) return null;
            try
            {
                if (obj.Guid != Guid.Empty) return "guid:" + obj.Guid.ToString("D");
            }
            catch { }
            try
            {
                string key = obj.Key?.ToString();
                if (!string.IsNullOrWhiteSpace(key)) return "entityKey:" + key;
            }
            catch { }
            return null;
        }

        internal static bool IsContentCandidate(DateTime baselineLastUpdate, DateTime currentLastUpdate)
        {
            // When either timestamp is unavailable, compare content rather than
            // reintroducing the old token-only false-positive/false-negative split.
            if (baselineLastUpdate == DateTime.MinValue || currentLastUpdate == DateTime.MinValue)
                return true;
            return currentLastUpdate > baselineLastUpdate;
        }

        private static bool TryCompareContent(
            ref IComparerService comparer,
            KBObject baseline,
            KBObject current,
            out bool changed)
        {
            changed = false;
            if (!IsContentCandidate(SdkReflection.Safe(() => baseline.LastUpdate), SdkReflection.Safe(() => current.LastUpdate)))
                return true;

            comparer = comparer ?? GxMcp.Worker.Helpers.SdkServiceResolver.Resolve<IComparerService>();
            if (comparer == null)
                return false;

            try
            {
                changed = !Compatibility.SdkCompat.AreEqualInContent(comparer, baseline, current);
                return true;
            }
            catch (Exception ex)
            {
                GxMcp.Worker.Helpers.Logger.Debug("[KB-VERSION-DELTA] Content comparison unavailable: " + ex.Message);
                return false;
            }
        }

        private static string ParentPath(KBObject obj, Dictionary<Guid, string> parentPathCache = null)
        {
            KBObject startParent;
            try
            {
                startParent = obj?.Parent as KBObject;
            }
            catch
            {
                return string.Empty;
            }

            return ResolveParentPath(
                startParent,
                parent => parent.Guid,
                parent => parent.Name,
                parent => parent.Parent as KBObject,
                parentPathCache);
        }

        internal static string ResolveParentPath<TNode>(
            TNode startParent,
            Func<TNode, Guid> getGuid,
            Func<TNode, string> getName,
            Func<TNode, TNode> getParent,
            Dictionary<Guid, string> parentPathCache)
            where TNode : class
        {
            if (startParent == null) return string.Empty;

            var chain = new List<KeyValuePair<Guid, string>>();
            var seen = new HashSet<Guid>();
            string cachedPrefix = string.Empty;
            bool canCache = parentPathCache != null;

            try
            {
                TNode current = startParent;
                while (current != null)
                {
                    Guid guid = getGuid(current);
                    if (guid != Guid.Empty && parentPathCache != null && parentPathCache.TryGetValue(guid, out string hit))
                    {
                        cachedPrefix = hit ?? string.Empty;
                        break;
                    }
                    if (guid != Guid.Empty && !seen.Add(guid))
                    {
                        canCache = false;
                        break;
                    }
                    string name = getName(current);
                    chain.Add(new KeyValuePair<Guid, string>(guid, name));
                    current = getParent(current);
                }
            }
            catch
            {
                canCache = false;
            }

            string path = cachedPrefix;
            for (int i = chain.Count - 1; i >= 0; i--)
            {
                string segment = chain[i].Value;
                if (!string.IsNullOrWhiteSpace(segment))
                {
                    path = string.IsNullOrEmpty(path) ? segment : path + "/" + segment;
                }
                Guid guid = chain[i].Key;
                if (canCache && guid != Guid.Empty)
                {
                    parentPathCache[guid] = path;
                }
            }
            return path;
        }

        private static string ChangedObjectsNotSupported()
        {
            return McpResponse.Err(
                code: "ChangedObjectsNotSupported",
                message: "This GeneXus SDK worker cannot expose a read-only Design-versus-frozen object inventory.",
                hint: "The inventory requires a frozen SDK model and IComparerService.AreEqualInContent; SQL/internal model tables are not part of the MCP contract.");
        }

        private static bool IsFrozen(KBVersion version)
        {
            try { return version != null && version.IsFrozen; } catch { return false; }
        }

        // ----- shared helpers -----

        /// <summary>
        /// Resolves a version by name when given, otherwise falls back to the
        /// currently active version. Used for freeze/branch's parentVersion and
        /// revert's fromVersion, all of which default to "current state" when
        /// the caller doesn't pin an explicit name.
        /// </summary>
        private static string ResolveOrActive(KnowledgeBase kbase, string name, out KBVersion version)
        {
            version = null;
            if (string.IsNullOrWhiteSpace(name))
            {
                version = SafeGetActive(kbase);
                if (version == null)
                {
                    return McpResponse.Err(
                        code: "KbVersionFailed",
                        message: "Could not resolve the KB's active version.",
                        hint: "Pass parentVersion/fromVersion explicitly, or call action=list first.");
                }
                return null;
            }
            return ResolveVersion(kbase, name, out version);
        }

        private static string ResolveVersion(KnowledgeBase kbase, string name, out KBVersion version)
        {
            version = null;
            try
            {
                version = KBVersion.Get(kbase, name);
            }
            catch (Exception ex)
            {
                return VersionFailure(ex);
            }
            if (version == null)
            {
                return McpResponse.Err(
                    code: "VersionNotFound",
                    message: "Version '" + name + "' not found.",
                    hint: "Call action=list to see existing version names.",
                    nextSteps: new JArray { McpResponse.NextStep("genexus_kb_version", new JObject { ["action"] = "list" }, "List existing versions.") });
            }
            return null;
        }

        private static KBVersion SafeGetActive(KnowledgeBase kbase)
        {
            try { return KBVersion.GetActive(kbase); } catch { return null; }
        }

        private static bool SafeSameVersion(KBVersion a, KBVersion b)
        {
            if (a == null || b == null) return false;
            try { return a.Guid == b.Guid; } catch { return false; }
        }

        private static JObject DescribeVersion(KBVersion v, KBVersion active)
        {
            if (v == null) return null;
            var result = new JObject
            {
                ["name"] = v.Name,
                ["description"] = SdkReflection.Safe(() => v.Description),
                ["isFrozen"] = SdkReflection.Safe(() => v.IsFrozen),
                ["isBranch"] = SdkReflection.Safe(() => v.IsBranch),
                ["isTrunk"] = SdkReflection.Safe(() => v.IsTrunk),
                ["isActive"] = SafeSameVersion(v, active),
                ["parent"] = SdkReflection.Safe(() => v.Parent?.Name),
                ["lastUpdate"] = SdkReflection.Safe(() => v.LastUpdate.ToUniversalTime().ToString("o")),
                ["lastUpdateSource"] = "sdk:KBVersion.LastUpdate",
                ["userName"] = SdkReflection.Safe(() => v.UserName)
            };
            AddCreationTimestampMetadata(result);
            return result;
        }

        internal static void AddCreationTimestampMetadata(JObject result)
        {
            // KBVersion exposes LastUpdate but no creation timestamp. Do not
            // infer creation from it: a later edit can change LastUpdate.
            result["createdAt"] = JValue.CreateNull();
            result["createdAtAvailable"] = false;
            result["createdAtSource"] = "unavailable:sdk-KBVersion";
            result["createdAtNote"] = "The GeneXus SDK does not expose a reliable creation timestamp for KB versions.";
        }

        private const string WorkerLogHint = "Check the worker log for details.";
        private const string NameOrParentHint = "Check the worker log for details. The name may already exist, or the parent version may be invalid.";

        /// <summary>
        /// SDK version calls are partly reflective, so the caught exception is often a
        /// TargetInvocationException whose message hides the cause. Report and log the root.
        /// </summary>
        internal static string VersionFailure(Exception ex, string hint = WorkerLogHint)
        {
            GxMcp.Worker.Helpers.ExceptionRoot.Log("[KB-VERSION] failed", ex);
            Exception root = GxMcp.Worker.Helpers.ExceptionRoot.Unwrap(ex) ?? ex;
            return McpResponse.Err(
                code: "KbVersionFailed",
                message: root.Message,
                hint: hint,
                extra: new JObject
                {
                    ["exceptionType"] = root.GetType().Name,
                    ["failureTrace"] = GxMcp.Worker.Helpers.ExceptionRoot.FailureTrace(ex)
                });
        }

        /// <summary>
        /// The SDK rejects a branch whose parent is a development version
        /// (KBVersion.Save: "development version cannot have a development parent"),
        /// and the default parent is the active development version. Refuse before
        /// calling the SDK; an unreadable frozen state is left for the SDK to decide.
        /// </summary>
        internal static string BranchParentError(string parentName, bool? parentFrozen)
        {
            if (parentFrozen != false) return null;
            return McpResponse.Err(
                code: "KbVersionParentNotFrozen",
                message: "Branch parent '" + parentName + "' is a development version; GeneXus branches only from a frozen version.",
                hint: "Freeze a version first (action=freeze), then branch with parentVersion=<frozen version name>.");
        }

        private static bool? TryIsFrozen(KBVersion version)
        {
            try { return version?.IsFrozen; } catch { return null; }
        }

        private static KBVersion BranchModelCompatible(string name, string description, KBVersion parent, bool includeEnvironments)
        {
            var method = typeof(KBVersionHelper).GetMethod("BranchModel");
            if (method == null) throw new InvalidOperationException("KBVersionHelper.BranchModel method not found");
            var pars = method.GetParameters();
            if (pars.Length >= 4 && pars[3].ParameterType == typeof(bool))
            {
                return (KBVersion)method.Invoke(null, new object[] { name, description, parent, includeEnvironments });
            }
            else
            {
                // GX16: Func<string, Guid> environmentGuidProvider
                Func<string, Guid> provider = includeEnvironments ? (Func<string, Guid>)(_ => Guid.NewGuid()) : null;
                return (KBVersion)method.Invoke(null, new object[] { name, description, parent, provider });
            }
        }
    }
}
