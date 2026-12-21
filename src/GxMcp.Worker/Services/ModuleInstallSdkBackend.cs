using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Security.Cryptography;
using System.Threading;
using System.Threading.Tasks;
using Artech.Architecture.Common.Objects;
using Artech.Architecture.Common.Parts;
using Artech.Architecture.Common.Services;
using Newtonsoft.Json.Linq;

namespace GxMcp.Worker.Services
{
    // A pinned, ephemeral server avoids the SDK file overload resolving another OPC
    // from the configured local server. It never registers or publishes a server.
    internal sealed class ModuleInstallSdkBackend : IModuleInstallBackend
    {
        private readonly KbService kbService;
        private readonly KnowledgeBase kb;
        private readonly KBModel model;
        private readonly string version;
        private readonly IModuleManagerService manager;
        private readonly IndexCacheService index;
        private readonly HashSet<Guid> plannedObjects;
        internal JArray CacheDiagnostics { get; } = new JArray();

        internal ModuleInstallSdkBackend(KbService kbService, KnowledgeBase kb,
            IModuleManagerService manager, IndexCacheService index, IReadOnlyList<ModuleInstallPackage> packages)
        {
            this.kbService = kbService;
            this.kb = kb;
            this.model = kb.DesignModel;
            this.manager = manager;
            this.index = index;
            plannedObjects = new HashSet<Guid>(packages.SelectMany(p => p.Objects).Select(o => o.Guid));
            version = KBVersion.GetActive(kb)?.Guid.ToString();
            ValidateDestination();
        }

        public void ValidateDestination()
        {
            if (!ReferenceEquals(kbService.GetKB(), kb) || !ReferenceEquals(kb.DesignModel, model)
                || string.IsNullOrEmpty(version) || KBVersion.GetActive(kb)?.Guid.ToString() != version
                || KBVersion.GetActive(kb).IsFrozen)
                throw new InvalidOperationException("ModuleDestinationChanged");
            if (WriteDestinationGuard.CheckCommand(kbService, "Module", "Run", new JObject { ["action"] = "install" }) != null)
                throw new InvalidOperationException("ModuleDestinationMismatch");
            if (BuildService.GetActiveBuilds(kb.Location).Count != 0)
                throw new InvalidOperationException("ModuleOperationBusy");
        }

        public ModuleInstallSnapshot Read(ModuleInstallPackage package)
        {
            if (package == null) throw new ArgumentNullException(nameof(package));
            return ReadAll(new[] { package })[0];
        }

        public IReadOnlyList<ModuleInstallSnapshot> ReadAll(IReadOnlyList<ModuleInstallPackage> packages)
        {
            if (packages == null) throw new ArgumentNullException(nameof(packages));
            ValidateDestination();
            if (packages.Count == 0) return Array.Empty<ModuleInstallSnapshot>();
            // Query the SDK again, not the search index or the install boolean.
            var all = model.Objects.GetAll().OfType<KBObject>().ToList();
            var targetModuleIds = new HashSet<Guid>();
            var batchPlannedIds = new HashSet<Guid>();
            for (int i = 0; i < packages.Count; i++)
            {
                targetModuleIds.Add(Guid.Parse(packages[i].Metadata.ID));
                foreach (var expected in packages[i].Objects)
                    batchPlannedIds.Add(expected.Guid);
            }
            var preFreshAncestry = new Dictionary<Guid, Guid[]>();
            var chain = new List<KBObject>(8);
            var visiting = new HashSet<Guid>();
            for (int i = 0; i < all.Count; i++)
            {
                KBObject obj = all[i];
                if (batchPlannedIds.Contains(obj.Guid)
                    || ResolveAncestorModules(obj, o => o.Guid, o => o.Parent, targetModuleIds, preFreshAncestry, chain, visiting).Length > 0)
                {
                    all[i] = Helpers.EventsSaveIsolation.Fresh(kb, obj.Guid);
                }
            }
            return BuildSnapshots(
                all,
                packages,
                plannedObjects,
                o => o.Guid,
                o => o.Parent,
                o => o.Name,
                o => o.Key.Type,
                o => o.LastUpdate,
                Describe,
                o => o.QualifiedName?.ToString(),
                o => o is Module,
                o => o is Module m && m.IsInterface,
                o => (o as Module)?.GetPropertyValue<string>("ModuleVersion"),
                o => (o as Module)?.Parts.Get<ModuleContentPart>()?.ExportDependencies);
        }

        internal static ModuleInstallSnapshot[] BuildSnapshots<T>(
            IReadOnlyList<T> all,
            IReadOnlyList<ModuleInstallPackage> packages,
            HashSet<Guid> plannedObjects,
            Func<T, Guid> getGuid,
            Func<T, T> getParent,
            Func<T, string> getName,
            Func<T, Guid> getTypeGuid,
            Func<T, DateTime> getLastUpdate,
            Func<T, JObject> describe,
            Func<T, string> getQualifiedName,
            Func<T, bool> isModule,
            Func<T, bool> isInterface,
            Func<T, string> getInstalledVersion,
            Func<T, IEnumerable<PackagedModuleDependency>> getExportDependencies) where T : class
        {
            int packageCount = packages.Count;
            var packageIds = new Guid[packageCount];
            var targetModuleIds = new HashSet<Guid>();
            var targetRootTypeGuids = new HashSet<Guid>();
            var descendantsByModule = new Dictionary<Guid, List<T>>(packageCount);
            for (int p = 0; p < packageCount; p++)
            {
                Guid id = Guid.Parse(packages[p].Metadata.ID);
                packageIds[p] = id;
                targetModuleIds.Add(id);
                if (!descendantsByModule.ContainsKey(id))
                    descendantsByModule[id] = new List<T>();
                foreach (var expected in packages[p].Objects)
                {
                    if (expected.Guid == id)
                        targetRootTypeGuids.Add(expected.TypeGuid);
                }
            }

            var byGuid = new Dictionary<Guid, T>(all.Count);
            var byNameType = new HashSet<NameTypeKey>();
            var byParentNameType = new HashSet<ParentNameTypeKey>();
            var ancestryCache = new Dictionary<Guid, Guid[]>();
            var chain = new List<T>(8);
            var visiting = new HashSet<Guid>();
            int outsidePlanCount = 0;
            DateTime outsidePlanLatestUpdate = DateTime.MinValue;

            for (int i = 0; i < all.Count; i++)
            {
                T obj = all[i];
                Guid guid = getGuid(obj);
                if (!byGuid.ContainsKey(guid))
                    byGuid[guid] = obj;

                string name = getName(obj);
                Guid typeGuid = getTypeGuid(obj);
                if (targetRootTypeGuids.Contains(typeGuid))
                    byNameType.Add(new NameTypeKey(name, typeGuid));

                T parent = getParent(obj);
                if (parent != null)
                {
                    Guid parentGuid = getGuid(parent);
                    if (targetModuleIds.Contains(parentGuid))
                        byParentNameType.Add(new ParentNameTypeKey(parentGuid, name, typeGuid));
                }

                Guid[] ancestors = ResolveAncestorModules(obj, getGuid, getParent, targetModuleIds, ancestryCache, chain, visiting);
                for (int a = 0; a < ancestors.Length; a++)
                    descendantsByModule[ancestors[a]].Add(obj);

                if (!plannedObjects.Contains(guid))
                {
                    outsidePlanCount++;
                    DateTime lastUpdate = getLastUpdate(obj);
                    if (outsidePlanCount == 1 || lastUpdate > outsidePlanLatestUpdate)
                        outsidePlanLatestUpdate = lastUpdate;
                }
            }

            string outsidePlanLatestUpdateText = outsidePlanCount == 0
                ? null
                : outsidePlanLatestUpdate.ToUniversalTime().ToString("O");

            var snapshots = new ModuleInstallSnapshot[packageCount];
            for (int p = 0; p < packageCount; p++)
            {
                ModuleInstallPackage package = packages[p];
                Guid id = packageIds[p];
                var plannedIds = new HashSet<Guid>(package.Objects.Select(o => o.Guid));
                byGuid.TryGetValue(id, out T moduleObj);
                bool moduleExists = moduleObj != null && isModule(moduleObj);
                var inventory = new JArray();
                var missing = new JArray();
                bool matches = moduleExists && isInterface(moduleObj);
                string conflict = null;

                foreach (var expected in package.Objects)
                {
                    if (!byGuid.TryGetValue(expected.Guid, out T obj))
                    {
                        missing.Add(new JObject { ["guid"] = expected.Guid.ToString(), ["name"] = expected.Name });
                        matches = false;
                        bool nameConflict = expected.Guid == id
                            ? byNameType.Contains(new NameTypeKey(expected.SimpleName, expected.TypeGuid))
                            : byParentNameType.Contains(new ParentNameTypeKey(id, expected.SimpleName, expected.TypeGuid));
                        if (nameConflict) conflict = "ModuleObjectNameConflict";
                        continue;
                    }
                    if (getName(obj) != expected.SimpleName || getTypeGuid(obj) != expected.TypeGuid
                        || (expected.Name != null && expected.Name.Contains(".") && getQualifiedName(obj) != expected.Name)
                        || (expected.Guid != id && !ContainsGuid(ResolveAncestorModules(obj, getGuid, getParent, targetModuleIds, ancestryCache, chain, visiting), id)))
                    { matches = false; conflict = "ModuleObjectIdentityConflict"; }
                    if (!moduleExists) conflict = "ModulePartialInventoryConflict";
                    inventory.Add(describe(obj));
                }

                // Include unexpected descendants so concurrent additions and partial imports
                // cannot disappear from the receipt.
                List<T> moduleDescendants = descendantsByModule[id];
                foreach (var extra in moduleDescendants.Where(o => !plannedIds.Contains(getGuid(o))).OrderBy(getGuid))
                {
                    inventory.Add(describe(extra));
                    matches = false;
                    conflict = "ModuleUnexpectedObjects";
                }

                var dependencies = new JArray();
                if (moduleExists)
                {
                    var observed = (getExportDependencies(moduleObj) ?? Enumerable.Empty<PackagedModuleDependency>()).ToList();
                    foreach (var dep in observed.OrderBy(d => d.Guid))
                        dependencies.Add(new JObject { ["guid"] = dep.Guid.ToString(), ["name"] = dep.Name,
                            ["version"] = dep.Version, ["minimumVersion"] = dep.MinimumVersion, ["maximumVersion"] = dep.MaximumVersion });
                    matches &= observed.Count == package.Metadata.Dependencies.Count()
                        && package.Metadata.Dependencies.All(d => observed.Any(o => o.Guid == d.Guid && o.Name == d.Name
                            && o.Version == d.Version && (o.MinimumVersion ?? "") == (d.MinimumVersion ?? "")
                            && (o.MaximumVersion ?? "") == (d.MaximumVersion ?? "")));
                }

                string installedVersion = moduleExists ? getInstalledVersion(moduleObj) : null;
                matches &= string.Equals(installedVersion, package.Metadata.Version, StringComparison.Ordinal);
                snapshots[p] = new ModuleInstallSnapshot
                {
                    ModuleExists = moduleExists, Version = installedVersion,
                    MatchesPackage = matches, Conflict = conflict,
                    Inventory = new JObject { ["scope"] = "planned objects and module descendants", ["version"] = installedVersion,
                        ["objects"] = inventory, ["missingObjects"] = missing, ["dependencies"] = dependencies,
                        ["outsidePlanObjectCount"] = outsidePlanCount,
                        ["outsidePlanLatestUpdate"] = outsidePlanLatestUpdateText }
                };
            }

            return snapshots;
        }

        private static Guid[] ResolveAncestorModules<T>(
            T obj,
            Func<T, Guid> getGuid,
            Func<T, T> getParent,
            HashSet<Guid> targetModuleIds,
            Dictionary<Guid, Guid[]> cache,
            List<T> chain,
            HashSet<Guid> visiting) where T : class
        {
            T parent = getParent(obj);
            if (parent == null) return Array.Empty<Guid>();
            Guid parentGuid = getGuid(parent);
            if (cache.TryGetValue(parentGuid, out Guid[] cached))
                return cached;

            chain.Clear();
            visiting.Clear();
            Guid[] tail = Array.Empty<Guid>();
            for (T cursor = parent; cursor != null; cursor = getParent(cursor))
            {
                Guid cursorGuid = getGuid(cursor);
                if (cache.TryGetValue(cursorGuid, out Guid[] existing))
                {
                    tail = existing;
                    break;
                }
                if (!visiting.Add(cursorGuid))
                    break;
                chain.Add(cursor);
            }

            Guid[] current = tail;
            for (int k = chain.Count - 1; k >= 0; k--)
            {
                Guid stepGuid = getGuid(chain[k]);
                if (targetModuleIds.Contains(stepGuid) && !ContainsGuid(current, stepGuid))
                {
                    var expanded = new Guid[current.Length + 1];
                    Array.Copy(current, expanded, current.Length);
                    expanded[current.Length] = stepGuid;
                    current = expanded;
                }
                cache[stepGuid] = current;
            }

            return current;
        }

        private static bool ContainsGuid(Guid[] values, Guid target)
        {
            for (int i = 0; i < values.Length; i++)
                if (values[i] == target) return true;
            return false;
        }

        private readonly struct NameTypeKey : IEquatable<NameTypeKey>
        {
            private readonly string name;
            private readonly Guid typeGuid;
            internal NameTypeKey(string name, Guid typeGuid) { this.name = name; this.typeGuid = typeGuid; }
            public bool Equals(NameTypeKey other) => string.Equals(name, other.name, StringComparison.Ordinal) && typeGuid == other.typeGuid;
            public override bool Equals(object obj) => obj is NameTypeKey other && Equals(other);
            public override int GetHashCode() => unchecked(((name != null ? StringComparer.Ordinal.GetHashCode(name) : 0) * 397) ^ typeGuid.GetHashCode());
        }

        private readonly struct ParentNameTypeKey : IEquatable<ParentNameTypeKey>
        {
            private readonly Guid parentGuid;
            private readonly string name;
            private readonly Guid typeGuid;
            internal ParentNameTypeKey(Guid parentGuid, string name, Guid typeGuid) { this.parentGuid = parentGuid; this.name = name; this.typeGuid = typeGuid; }
            public bool Equals(ParentNameTypeKey other) => parentGuid == other.parentGuid && string.Equals(name, other.name, StringComparison.Ordinal) && typeGuid == other.typeGuid;
            public override bool Equals(object obj) => obj is ParentNameTypeKey other && Equals(other);
            public override int GetHashCode() => unchecked((((parentGuid.GetHashCode() * 397) ^ (name != null ? StringComparer.Ordinal.GetHashCode(name) : 0)) * 397) ^ typeGuid.GetHashCode());
        }

        private static JObject Describe(KBObject obj) => new JObject
        {
            ["guid"] = obj.Guid.ToString(), ["name"] = obj.Name, ["qualifiedName"] = obj.QualifiedName?.ToString(),
            ["type"] = obj.Key.Type.ToString(), ["parentGuid"] = obj.Parent?.Guid.ToString(),
            ["timestamp"] = obj.Timestamp.ToUniversalTime().ToString("O")
        };

        public bool Install(ModuleInstallPackage package)
        {
            ValidateDestination();
            // Deny changes to the package until the SDK returns, including its cache upload.
            using (var pinned = File.Open(package.FilePath, FileMode.Open, FileAccess.Read, FileShare.Read))
            {
                if (ModuleInstallPackage.Read(package.FilePath).Sha256 != package.Sha256)
                    throw new InvalidOperationException("ModulePackageChanged");
                using (var cached = PinCachedPackage(TryGetModuleCachePath(manager), package))
                {
                    CacheDiagnostics.Add(new JObject { ["module"] = package.Metadata.Name, ["cachePinned"] = cached != null,
                        ["cacheProbedPath"] = package.Metadata.Name + "_" + package.Metadata.ID + "/" + package.Metadata.Version + "/" + package.Metadata.GetStorageName(),
                        ["scope"] = "existing OPC bytes; SDK owns cache creation and extraction" });
                    try { return manager.Install(model, new PinnedPackageServer(package), package.Metadata); }
                    catch (ArgumentNullException ex) when ((ex.StackTrace ?? "").Contains("ModuleManagerService.InstallOPC"))
                    {
                        throw new ModuleInstallPlanException("ModuleCacheStagingFailed",
                            "SDK InstallOPC received a null cached package path. Inspect cache permissions and extraction diagnostics; no cache deletion or automatic retry was attempted.");
                    }
                    finally
                    {
                        // Refresh objects that exist even if the SDK threw after a partial import.
                        if (index != null)
                        {
                            try
                            {
                                foreach (var expected in package.Objects)
                                {
                                    KBObject obj = model.Objects.Get(expected.Guid);
                                    if (obj != null) index.UpdateEntry(obj);
                                }
                            }
                            catch (Exception ex)
                            {
                                Helpers.Logger.Warn("Module inventory index refresh failed (" + ex.GetType().Name + "); SDK readback remains authoritative.");
                            }
                        }
                    }
                }
            }
        }

        /// <summary>
        /// Resolves the SDK module cache directory. <c>GetSettings</c> only exists
        /// from GeneXus 17, so a direct call would stop the Worker from compiling
        /// against GeneXus 16. Returns null when the directory cannot be read, and
        /// the caller refuses the install: without the cache path the existing
        /// cache identity cannot be verified, which this flow promises.
        /// </summary>
        internal static string TryGetModuleCachePath(IModuleManagerService manager)
        {
            if (manager == null) return null;
            try
            {
                var settings = manager.GetType()
                    .GetMethod("GetSettings", System.Reflection.BindingFlags.Public | System.Reflection.BindingFlags.Instance,
                        null, Type.EmptyTypes, null)
                    ?.Invoke(manager, null);
                if (settings == null) return null;
                return settings.GetType()
                    .GetProperty("CachePath", System.Reflection.BindingFlags.Public | System.Reflection.BindingFlags.Instance)
                    ?.GetValue(settings) as string;
            }
            catch (Exception ex)
            {
                GxMcp.Worker.Helpers.Logger.Warn("Module cache path probe failed: " + ex.Message);
                return null;
            }
        }

        internal static FileStream PinCachedPackage(string cachePath, ModuleInstallPackage package)
        {
            if (string.IsNullOrWhiteSpace(cachePath))
                throw new ModuleInstallPlanException("ModuleCacheUnavailable", "The SDK module manager did not expose its cache directory.");
            string bucket = Path.Combine(cachePath, package.Metadata.Name + "_" + package.Metadata.ID, package.Metadata.Version);
            string path = Path.Combine(bucket, package.Metadata.GetStorageName());
            if (!File.Exists(path)) return null;
            var pinned = File.Open(path, FileMode.Open, FileAccess.Read, FileShare.Read);
            try
            {
                using (var sha = SHA256.Create())
                    if (BitConverter.ToString(sha.ComputeHash(pinned)).Replace("-", "").ToLowerInvariant() != package.Sha256)
                        throw new ModuleInstallPlanException("ModuleCacheConflict", "The SDK cache contains different bytes for this module version. Reconcile it through the GeneXus Module Manager before installation.");
                return pinned;
            }
            catch { pinned.Dispose(); throw; }
        }

        private sealed class PinnedPackageServer : IModuleManagerServer
        {
            private readonly ModuleInstallPackage package;
            internal PinnedPackageServer(ModuleInstallPackage package) { this.package = package; }
            public string Name { get; set; } = "Validated local package";
            public bool NeedsProfile => false;
            public bool CanDelete => false;
            public bool CanUpdate => false;
            public Task<IEnumerable<Profile>> GetProfiles(IDictionary<string, object> context = null, IProgress<int> progress = null, CancellationToken cancellationToken = default(CancellationToken)) => Task.FromResult(Enumerable.Empty<Profile>());
            public IEnumerable<ModulePackage> List() => new[] { package.Metadata };
            public IEnumerable<ModulePackage> List(string filter) => List();
            public Task<string> DownloadModuleAsync(ModulePackage requested, IDictionary<string, object> context = null, IProgress<int> progress = null, CancellationToken cancellationToken = default(CancellationToken))
            {
                cancellationToken.ThrowIfCancellationRequested();
                if (requested?.ID != package.Metadata.ID || requested.Version != package.Metadata.Version)
                    throw new InvalidOperationException("ModulePackageIdentityMismatch");
                return Task.FromResult(package.FilePath);
            }
            public Task<bool> UploadModuleAsync(string opcFile, IDictionary<string, object> context = null, IProgress<int> progress = null, CancellationToken cancellationToken = default(CancellationToken)) => throw new NotSupportedException();
            public Task<bool> UploadModuleAsync(string opcFile, string user, string password, IDictionary<string, object> context = null) => throw new NotSupportedException();
            public bool delete() => throw new NotSupportedException();
        }
    }
}
