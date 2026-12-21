using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Linq;
using System.Reflection;
using Artech.Architecture.Common.Parts;
using Artech.Architecture.Common.Services;
using GxMcp.TestSupport;
using GxMcp.Worker.Services;
using Newtonsoft.Json.Linq;
using Xunit;

namespace GxMcp.Worker.Tests
{
    public sealed class ModuleInstallFlowTests
    {
        [Fact]
        public void Dry_run_returns_dependency_first_plan_without_installing()
        {
            var backend = new FakeBackend();
            JObject result = Run(backend, true, "Dependency", "Target");
            Assert.Equal("ModuleInstallDryRun", (string)result["code"]);
            Assert.False((bool)result["persisted"]);
            Assert.Empty(backend.Installs);
            Assert.Equal(new[] { "Dependency", "Target" }, result["plan"].Select(p => (string)p["module"]));
            Assert.NotEmpty(result["plan"][0]["objects"]);
        }

        [Fact]
        public void Installs_each_package_once_and_repetition_is_verified_noop()
        {
            var backend = new FakeBackend();
            JObject first = Run(backend, false, "Dependency", "Target");
            Assert.Equal("ModuleInstalled", (string)first["code"]);
            Assert.True((bool)first["persisted"]);
            Assert.True((bool)first["verifiedByReadback"]);
            JObject second = Run(backend, false, "Dependency", "Target");
            Assert.Equal("ModuleInstalled", (string)second["code"]);
            Assert.True((bool)second["noMutation"]);
            Assert.Equal(new[] { "Dependency", "Target" }, backend.Installs);
            Assert.Empty(second["implicitLifecycleOperations"]);
        }

        [Theory]
        [InlineData("2.0", true, null)]
        [InlineData("1.0", false, null)]
        [InlineData(null, false, "ObjectIdentityCollision")]
        public void Conflicting_version_partial_module_and_object_collision_reject_before_write(string version, bool complete, string conflict)
        {
            var backend = new FakeBackend();
            backend.States["Target"] = Snapshot(version, complete, conflict);
            JObject result = Run(backend, false, "Target");
            Assert.Equal("ModuleInstallConflict", (string)result["code"]);
            Assert.False((bool)result["verifiedByReadback"]);
            Assert.Empty(backend.Installs);
        }

        [Fact]
        public void Destination_is_revalidated_before_install()
        {
            var backend = new FakeBackend { OnValidate = count => { if (count == 2) throw new InvalidOperationException("secret destination"); } };
            JObject result = Run(backend, false, "Target");
            Assert.Equal("recheck", (string)result["stage"]);
            Assert.Empty(backend.Installs);
            Assert.DoesNotContain("secret", result.ToString());
        }

        [Fact]
        public void Concurrent_change_rejects_without_overwriting_it()
        {
            var backend = new FakeBackend();
            backend.OnValidate = count => { if (count == 2) backend.States["Target"] = Snapshot("2.0", false); };
            JObject result = Run(backend, false, "Target");
            Assert.Equal("ModuleInstallConcurrentChange", (string)result["code"]);
            Assert.Equal("2.0", (string)result["inventory"][0]["after"]["version"]);
            Assert.Empty(backend.Installs);
        }

        [Theory]
        [InlineData(false)]
        [InlineData(true)]
        public void False_or_exception_after_partial_write_reports_inventory_without_retry_or_rollback(bool throwAfterWrite)
        {
            var backend = new FakeBackend();
            backend.OnInstall = package =>
            {
                backend.States[package.Metadata.Name] = Snapshot("1.0", false);
                if (throwAfterWrite) throw new ArgumentNullException("service", "credential must never leak");
                return false;
            };
            JObject result = Run(backend, false, "Target");
            Assert.True((bool)result["persisted"]);
            Assert.True((bool)result["persistedStateKnown"]);
            Assert.True((bool)result["partialPersistenceDetected"]);
            Assert.False((bool)result["verifiedByReadback"]);
            Assert.False((bool)result["rollback"]["attempted"]);
            Assert.False((bool)result["retryable"]);
            Assert.Single(backend.Installs);
            Assert.DoesNotContain("credential", result.ToString());
            if (throwAfterWrite) Assert.Equal("service", (string)result["diagnostic"]["parameter"]);
        }

        [Fact]
        public void Failed_readback_does_not_claim_unpersisted_or_successful_rollback()
        {
            var backend = new FakeBackend { FailReadsAfterInstall = true };
            JObject result = Run(backend, false, "Target");
            Assert.Equal(JTokenType.Null, result["persisted"].Type);
            Assert.False((bool)result["persistedStateKnown"]);
            Assert.False((bool)result["verifiedByReadback"]);
            Assert.False((bool)result["rollback"]["verified"]);
            Assert.Single(backend.Installs);
        }

        [Fact]
        public void Verified_dependency_remains_visible_when_target_fails_without_writing()
        {
            var backend = new FakeBackend();
            backend.OnInstall = package =>
            {
                if (package.Metadata.Name == "Target") throw new InvalidOperationException();
                backend.States[package.Metadata.Name] = Snapshot("1.0", true);
                return true;
            };
            JObject result = Run(backend, false, "Dependency", "Target");
            Assert.True((bool)result["partialPersistenceDetected"]);
            Assert.True((bool)result["inventory"][0]["matches"]);
            Assert.False((bool)result["inventory"][1]["matches"]);
            Assert.Equal(2, backend.Installs.Count);
        }

        [Fact]
        public void Outside_plan_change_does_not_claim_complete_known_persistence()
        {
            var backend = new FakeBackend();
            var before = Snapshot(null, false);
            before.Inventory["outsidePlanObjectCount"] = 5;
            backend.States["Target"] = before;
            backend.OnInstall = package =>
            {
                var after = Snapshot("1.0", true);
                after.Inventory["outsidePlanObjectCount"] = 6;
                backend.States["Target"] = after;
                return true;
            };
            var receipt = Run(backend, false, "Target");
            Assert.Equal("ModuleInstallUnexpectedChange", (string)receipt["code"]);
            Assert.True((bool)receipt["outsidePlanChangeDetected"]);
            Assert.False((bool)receipt["persistedStateKnown"]);
            Assert.False((bool)receipt["verifiedByReadback"]);
            Assert.Single(backend.Installs);
        }

        [Fact]
        public void Sdk_success_without_matching_readback_is_not_success()
        {
            var backend = new FakeBackend { OnInstall = package => true };
            JObject result = Run(backend, false, "Target");
            Assert.Equal("ModuleInstallNotVerified", (string)result["code"]);
            Assert.False((bool)result["persisted"]);
            Assert.False((bool)result["verifiedByReadback"]);
        }

        [Theory]
        [InlineData(1)]
        [InlineData(2)]
        [InlineData(3)]
        [InlineData(5)]
        public void Dry_run_executes_single_batch_read_for_any_plan_size(int packageCount)
        {
            var backend = new FakeBackend();
            string[] names = Enumerable.Range(1, packageCount).Select(i => "Mod" + i).ToArray();
            JObject result = Run(backend, true, names);
            Assert.Equal("ModuleInstallDryRun", (string)result["code"]);
            Assert.Equal(1, backend.ReadAllCalls);
            Assert.Equal(0, backend.ReadCalls);
            Assert.Empty(backend.Installs);
        }

        [Theory]
        [InlineData(1, 3)]
        [InlineData(2, 5)]
        [InlineData(3, 7)]
        [InlineData(5, 11)]
        public void Full_install_executes_2P_plus_1_batch_reads_without_individual_reads(int packageCount, int expectedBatchReads)
        {
            var backend = new FakeBackend();
            string[] names = Enumerable.Range(1, packageCount).Select(i => "Mod" + i).ToArray();
            JObject result = Run(backend, false, names);
            Assert.Equal("ModuleInstalled", (string)result["code"]);
            Assert.True((bool)result["verifiedByReadback"]);
            Assert.Equal(expectedBatchReads, backend.ReadAllCalls);
            Assert.Equal(0, backend.ReadCalls);
            Assert.Equal(packageCount, backend.Installs.Count);
        }

        [Fact]
        public void BuildSnapshots_detects_conflicts_unexpected_descendants_and_shares_outside_plan_metrics()
        {
            Guid moduleType = Guid.NewGuid();
            Guid procType = Guid.NewGuid();
            Guid mod1Id = Guid.NewGuid();
            Guid mod1ObjId = Guid.NewGuid();
            Guid mod2Id = Guid.NewGuid();
            Guid mod2ObjId = Guid.NewGuid();
            Guid mod3Id = Guid.NewGuid();
            Guid mod3ObjId = Guid.NewGuid();

            var pkg1 = PackageWithIds("Mod1", mod1Id, moduleType, (mod1ObjId, "Mod1.ProcA", "ProcA", procType));
            var pkg2 = PackageWithIds("Mod2", mod2Id, moduleType, (mod2ObjId, "Mod2.ProcB", "ProcB", procType));
            var pkg3 = PackageWithIds("Mod3", mod3Id, moduleType, (mod3ObjId, "Mod3.ProcC", "ProcC", procType));
            var packages = new[] { pkg1, pkg2, pkg3 };
            var planned = new HashSet<Guid>(packages.SelectMany(p => p.Objects).Select(o => o.Guid));

            var root = new SyntheticKbObject { Guid = Guid.NewGuid(), Name = "Root", TypeGuid = moduleType, LastUpdate = new DateTime(2026, 1, 1, 0, 0, 0, DateTimeKind.Utc) };
            // Mod1: fully installed + an unexpected nested descendant inside a subfolder
            var mod1 = new SyntheticKbObject { Guid = mod1Id, Parent = root, Name = "Mod1", TypeGuid = moduleType, IsModule = true, IsInterface = true, InstalledVersion = "1.0", LastUpdate = new DateTime(2026, 1, 2, 0, 0, 0, DateTimeKind.Utc) };
            var mod1Folder = new SyntheticKbObject { Guid = Guid.NewGuid(), Parent = mod1, Name = "Sub", TypeGuid = Guid.NewGuid(), LastUpdate = new DateTime(2026, 1, 3, 0, 0, 0, DateTimeKind.Utc) };
            var mod1Obj = new SyntheticKbObject { Guid = mod1ObjId, Parent = mod1Folder, Name = "ProcA", QualifiedName = "Mod1.ProcA", TypeGuid = procType, LastUpdate = new DateTime(2026, 1, 2, 0, 0, 0, DateTimeKind.Utc) };
            var mod1Extra = new SyntheticKbObject { Guid = Guid.NewGuid(), Parent = mod1Folder, Name = "Unexpected", QualifiedName = "Mod1.Unexpected", TypeGuid = procType, LastUpdate = new DateTime(2026, 1, 4, 0, 0, 0, DateTimeKind.Utc) };

            // Mod2: root exists, expected child missing, another object with same (Name, TypeGuid) directly under Mod2 -> ModuleObjectNameConflict
            var mod2 = new SyntheticKbObject { Guid = mod2Id, Parent = root, Name = "Mod2", TypeGuid = moduleType, IsModule = true, IsInterface = true, InstalledVersion = "1.0", LastUpdate = new DateTime(2026, 1, 2, 0, 0, 0, DateTimeKind.Utc) };
            var mod2Collision = new SyntheticKbObject { Guid = Guid.NewGuid(), Parent = mod2, Name = "ProcB", QualifiedName = "Mod2.ProcB", TypeGuid = procType, LastUpdate = new DateTime(2026, 1, 5, 0, 0, 0, DateTimeKind.Utc) };

            // Mod3: root missing, another module with same (Name, TypeGuid) -> ModuleObjectNameConflict
            var mod3Collision = new SyntheticKbObject { Guid = Guid.NewGuid(), Parent = root, Name = "Mod3", TypeGuid = moduleType, IsModule = true, LastUpdate = new DateTime(2026, 1, 6, 0, 0, 0, DateTimeKind.Utc) };

            // Outside-plan latest update marker
            var outsideLatest = new DateTime(2026, 2, 10, 12, 30, 0, DateTimeKind.Utc);
            var unrelated = new SyntheticKbObject { Guid = Guid.NewGuid(), Parent = root, Name = "Unrelated", TypeGuid = procType, LastUpdate = outsideLatest };

            var all = new[] { root, mod1, mod1Folder, mod1Obj, mod1Extra, mod2, mod2Collision, mod3Collision, unrelated };
            var snapshots = ModuleInstallSdkBackend.BuildSnapshots(
                all, packages, planned,
                o => o.Guid, o => o.Parent, o => o.Name, o => o.TypeGuid, o => o.LastUpdate,
                o => new JObject { ["guid"] = o.Guid.ToString(), ["name"] = o.Name },
                o => o.QualifiedName, o => o.IsModule, o => o.IsInterface, o => o.InstalledVersion, o => o.Dependencies);

            Assert.Equal(3, snapshots.Length);
            Assert.Equal("ModuleUnexpectedObjects", snapshots[0].Conflict);
            Assert.False(snapshots[0].MatchesPackage);
            // Mod2 has both a missing-object name conflict and an unexpected descendant (mod2Collision)
            Assert.Equal("ModuleUnexpectedObjects", snapshots[1].Conflict);
            Assert.Single((JArray)snapshots[1].Inventory["missingObjects"]);
            // Mod3 root is missing and collides by name+type with mod3Collision
            Assert.Equal("ModuleObjectNameConflict", snapshots[2].Conflict);
            Assert.False(snapshots[2].ModuleExists);

            // Outside-plan count and latest update are identical across all snapshots in the batch
            int expectedOutside = all.Count(o => !planned.Contains(o.Guid));
            string expectedLatestText = outsideLatest.ToUniversalTime().ToString("O");
            foreach (var snap in snapshots)
            {
                Assert.Equal(expectedOutside, (int)snap.Inventory["outsidePlanObjectCount"]);
                Assert.Equal(expectedLatestText, (string)snap.Inventory["outsidePlanLatestUpdate"]);
            }
        }

        [Fact]
        public void BuildSnapshots_matches_multi_package_plan_in_linear_O_N_plus_PM_time()
        {
            const int packageCount = 5;
            const int objectsPerPackage = 20;
            const int backgroundObjects = 5000;
            Guid moduleType = Guid.NewGuid();
            Guid procType = Guid.NewGuid();

            var root = new SyntheticKbObject { Guid = Guid.NewGuid(), Name = "Root", TypeGuid = moduleType, LastUpdate = DateTime.UtcNow };
            var folders = Enumerable.Range(0, 50)
                .Select(i => new SyntheticKbObject { Guid = Guid.NewGuid(), Parent = root, Name = "Folder" + i, TypeGuid = Guid.NewGuid(), LastUpdate = DateTime.UtcNow })
                .ToArray();

            var all = new List<SyntheticKbObject>(backgroundObjects + packageCount * (objectsPerPackage + 1) + folders.Length + 1);
            all.Add(root);
            all.AddRange(folders);

            for (int i = 0; i < backgroundObjects; i++)
            {
                all.Add(new SyntheticKbObject
                {
                    Guid = Guid.NewGuid(),
                    Parent = folders[i % folders.Length],
                    Name = "BgObj" + i,
                    QualifiedName = "BgObj" + i,
                    TypeGuid = procType,
                    LastUpdate = new DateTime(2026, 1, 1, 0, 0, 0, DateTimeKind.Utc).AddSeconds(i)
                });
            }

            var packages = new List<ModuleInstallPackage>(packageCount);
            for (int p = 0; p < packageCount; p++)
            {
                Guid modId = Guid.NewGuid();
                string modName = "Pkg" + p;
                var mod = new SyntheticKbObject
                {
                    Guid = modId,
                    Parent = root,
                    Name = modName,
                    QualifiedName = modName,
                    TypeGuid = moduleType,
                    IsModule = true,
                    IsInterface = true,
                    InstalledVersion = "1.0",
                    LastUpdate = DateTime.UtcNow
                };
                all.Add(mod);

                var members = new (Guid, string, string, Guid)[objectsPerPackage];
                for (int m = 0; m < objectsPerPackage; m++)
                {
                    Guid objId = Guid.NewGuid();
                    string simple = "Member" + m;
                    string fq = modName + "." + simple;
                    members[m] = (objId, fq, simple, procType);
                    all.Add(new SyntheticKbObject
                    {
                        Guid = objId,
                        Parent = mod,
                        Name = simple,
                        QualifiedName = fq,
                        TypeGuid = procType,
                        LastUpdate = DateTime.UtcNow
                    });
                }
                packages.Add(PackageWithIds(modName, modId, moduleType, members));
            }

            var planned = new HashSet<Guid>(packages.SelectMany(p => p.Objects).Select(o => o.Guid));
            long guidLookups = 0;
            var sw = Stopwatch.StartNew();
            var snapshots = ModuleInstallSdkBackend.BuildSnapshots(
                all, packages, planned,
                o => { guidLookups++; return o.Guid; },
                o => o.Parent,
                o => o.Name,
                o => o.TypeGuid,
                o => o.LastUpdate,
                o => new JObject { ["guid"] = o.Guid.ToString(), ["name"] = o.Name },
                o => o.QualifiedName,
                o => o.IsModule,
                o => o.IsInterface,
                o => o.InstalledVersion,
                o => o.Dependencies);
            sw.Stop();

            Assert.Equal(packageCount, snapshots.Length);
            Assert.All(snapshots, s => Assert.True(s.MatchesPackage));
            // Quadratic O(P * M * N) scanning would exceed 500,000 GUID reads; linear O(N + P * M) stays under 5 * N.
            Assert.True(guidLookups < all.Count * 5L, $"Expected linear O(N + P * M) lookups (< {all.Count * 5L}), observed {guidLookups}.");
            Assert.True(sw.ElapsedMilliseconds < 5000, $"Expected fast linear matching, took {sw.ElapsedMilliseconds}ms.");
        }

        [Fact]
        public void Install_finally_uses_direct_object_get_and_never_calls_GetAll()
        {
            string source = RepoSource.Read("src", "GxMcp.Worker", "Services", "ModuleInstallSdkBackend.cs");
            int installStart = source.IndexOf("public bool Install(ModuleInstallPackage package)", StringComparison.Ordinal);
            Assert.True(installStart >= 0, "Could not locate Install method in ModuleInstallSdkBackend.cs.");
            int finallyStart = source.IndexOf("finally", installStart, StringComparison.Ordinal);
            int nextMember = source.IndexOf("TryGetModuleCachePath", finallyStart, StringComparison.Ordinal);
            Assert.True(finallyStart > installStart && nextMember > finallyStart, "Could not locate Install finally block.");

            string finallyBlock = source.Substring(finallyStart, nextMember - finallyStart);
            Assert.Contains("model.Objects.Get(", finallyBlock, StringComparison.Ordinal);
            Assert.DoesNotContain("GetAll(", finallyBlock, StringComparison.Ordinal);
        }

        private static JObject Run(FakeBackend backend, bool dryRun, params string[] names) =>
            ModuleInstallFlow.Run(names.Select(Package).ToArray(), dryRun, backend);

        private static ModuleInstallPackage Package(string name)
        {
            // Isolate orchestration from archive parsing; real OPC validation has its own tests.
            var package = new ModuleInstallPackage();
            typeof(ModuleInstallPackage).GetProperty("Metadata", BindingFlags.Instance | BindingFlags.NonPublic).SetValue(package, new ModulePackage { ID = Guid.NewGuid().ToString(), Name = name, Version = "1.0" });
            typeof(ModuleInstallPackage).GetProperty("Objects", BindingFlags.Instance | BindingFlags.NonPublic).SetValue(package, new[] { new ModuleInstallObject { Guid = Guid.NewGuid(), Name = name + ".Object", SimpleName = "Object", TypeGuid = Guid.NewGuid() } });
            return package;
        }

        private static ModuleInstallPackage PackageWithIds(string name, Guid moduleId, Guid moduleType, params (Guid Guid, string Name, string SimpleName, Guid TypeGuid)[] members)
        {
            var package = new ModuleInstallPackage();
            typeof(ModuleInstallPackage).GetProperty("Metadata", BindingFlags.Instance | BindingFlags.NonPublic).SetValue(
                package, new ModulePackage { ID = moduleId.ToString(), Name = name, Version = "1.0", Dependencies = Array.Empty<PackagedModuleDependency>() });
            var objects = new List<ModuleInstallObject> { new ModuleInstallObject { Guid = moduleId, Name = name, SimpleName = name, TypeGuid = moduleType } };
            objects.AddRange(members.Select(m => new ModuleInstallObject { Guid = m.Guid, Name = m.Name, SimpleName = m.SimpleName, TypeGuid = m.TypeGuid }));
            typeof(ModuleInstallPackage).GetProperty("Objects", BindingFlags.Instance | BindingFlags.NonPublic).SetValue(package, objects.AsReadOnly());
            return package;
        }

        private static ModuleInstallSnapshot Snapshot(string version, bool complete, string conflict = null) => new ModuleInstallSnapshot
        {
            ModuleExists = version != null, Version = version, MatchesPackage = complete, Conflict = conflict,
            Inventory = new JObject { ["version"] = version, ["objects"] = new JArray(complete ? "complete" : version == null ? "absent" : "partial") }
        };

        private sealed class SyntheticKbObject
        {
            internal Guid Guid { get; set; }
            internal SyntheticKbObject Parent { get; set; }
            internal string Name { get; set; }
            internal string QualifiedName { get; set; }
            internal Guid TypeGuid { get; set; }
            internal DateTime LastUpdate { get; set; }
            internal bool IsModule { get; set; }
            internal bool IsInterface { get; set; }
            internal string InstalledVersion { get; set; }
            internal IEnumerable<PackagedModuleDependency> Dependencies { get; set; } = Array.Empty<PackagedModuleDependency>();
        }

        private sealed class FakeBackend : IModuleInstallBackend
        {
            internal readonly Dictionary<string, ModuleInstallSnapshot> States = new Dictionary<string, ModuleInstallSnapshot>();
            internal readonly List<string> Installs = new List<string>();
            internal Action<int> OnValidate;
            internal Func<ModuleInstallPackage, bool> OnInstall;
            internal bool FailReadsAfterInstall;
            internal int ReadCalls;
            internal int ReadAllCalls;
            private int validations;
            public void ValidateDestination() => OnValidate?.Invoke(++validations);
            public ModuleInstallSnapshot Read(ModuleInstallPackage package)
            {
                ReadCalls++;
                if (FailReadsAfterInstall && Installs.Count > 0) throw new InvalidOperationException();
                return States.TryGetValue(package.Metadata.Name, out var state) ? state : Snapshot(null, false);
            }
            public IReadOnlyList<ModuleInstallSnapshot> ReadAll(IReadOnlyList<ModuleInstallPackage> packages)
            {
                ReadAllCalls++;
                if (FailReadsAfterInstall && Installs.Count > 0) throw new InvalidOperationException();
                var result = new ModuleInstallSnapshot[packages.Count];
                for (int i = 0; i < packages.Count; i++)
                    result[i] = States.TryGetValue(packages[i].Metadata.Name, out var state) ? state : Snapshot(null, false);
                return result;
            }
            public bool Install(ModuleInstallPackage package)
            {
                Installs.Add(package.Metadata.Name);
                if (OnInstall != null) return OnInstall(package);
                States[package.Metadata.Name] = Snapshot(package.Metadata.Version, true);
                return true;
            }
        }
    }
}
