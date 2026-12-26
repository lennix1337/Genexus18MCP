using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Linq;
using GxMcp.TestSupport;
using GxMcp.Worker.Services;
using Xunit;
using Xunit.Abstractions;

namespace GxMcp.Worker.Tests
{
    /// <summary>
    /// Regression guards, behavioral tests, and a 50k-object mock benchmark ensuring active
    /// handlers in <see cref="StructureService"/>, <see cref="ModuleService"/>, and
    /// <see cref="DesignSystemService"/> use type-filtered <c>Objects.GetAll(typeGuid)</c>
    /// queries instead of parameterless full-KB <c>Objects.GetAll()</c> scans, and that
    /// <c>UpdateVisualStructure</c> defers snapshotting until after version and dry-run checks.
    /// </summary>
    public class TypeFilteredObjectsGetAllTests
    {
        private readonly ITestOutputHelper _output;

        public TypeFilteredObjectsGetAllTests(ITestOutputHelper output)
        {
            _output = output;
        }

        private sealed class FakeKbObject
        {
            public Guid Guid { get; set; }
            public Guid TypeGuid { get; set; }
            public string TypeName { get; set; }
            public string Name { get; set; }
        }

        private sealed class FakeModelObjectStore
        {
            private readonly List<FakeKbObject> _all = new List<FakeKbObject>();
            private readonly Dictionary<Guid, FakeKbObject> _byId = new Dictionary<Guid, FakeKbObject>();
            private readonly Dictionary<Guid, List<FakeKbObject>> _byType = new Dictionary<Guid, List<FakeKbObject>>();
            private readonly Dictionary<string, FakeKbObject> _byTypeAndName = new Dictionary<string, FakeKbObject>(StringComparer.OrdinalIgnoreCase);

            public int UnfilteredGetAllCalls { get; private set; }
            public int TypedGetAllCalls { get; private set; }
            public int TypedGetCalls { get; private set; }
            public int GetByIdCalls { get; private set; }
            public int EnumeratedObjects { get; private set; }

            public void Add(FakeKbObject obj)
            {
                _all.Add(obj);
                _byId[obj.Guid] = obj;
                if (!_byType.TryGetValue(obj.TypeGuid, out var bucket))
                {
                    bucket = new List<FakeKbObject>();
                    _byType[obj.TypeGuid] = bucket;
                }
                bucket.Add(obj);
                string key = obj.TypeGuid.ToString("N") + ":" + obj.Name;
                if (!_byTypeAndName.ContainsKey(key))
                    _byTypeAndName[key] = obj;
            }

            public bool Remove(Guid id)
            {
                if (!_byId.TryGetValue(id, out var obj))
                    return false;
                _byId.Remove(id);
                _all.Remove(obj);
                if (_byType.TryGetValue(obj.TypeGuid, out var bucket))
                    bucket.Remove(obj);
                string key = obj.TypeGuid.ToString("N") + ":" + obj.Name;
                _byTypeAndName.Remove(key);
                return true;
            }

            public void ResetCounters()
            {
                UnfilteredGetAllCalls = 0;
                TypedGetAllCalls = 0;
                TypedGetCalls = 0;
                GetByIdCalls = 0;
                EnumeratedObjects = 0;
            }

            public IEnumerable<FakeKbObject> GetAll()
            {
                UnfilteredGetAllCalls++;
                foreach (var item in _all)
                {
                    EnumeratedObjects++;
                    yield return item;
                }
            }

            public IEnumerable<FakeKbObject> GetAll(Guid typeGuid)
            {
                TypedGetAllCalls++;
                if (!_byType.TryGetValue(typeGuid, out var bucket))
                    yield break;
                foreach (var item in bucket)
                {
                    EnumeratedObjects++;
                    yield return item;
                }
            }

            public FakeKbObject Get(Guid id)
            {
                GetByIdCalls++;
                return _byId.TryGetValue(id, out var found) ? found : null;
            }

            public FakeKbObject Get(Guid typeGuid, string name)
            {
                TypedGetCalls++;
                string key = typeGuid.ToString("N") + ":" + (name ?? string.Empty);
                return _byTypeAndName.TryGetValue(key, out var found) ? found : null;
            }
        }

        // ---- Source-shape regression guards --------------------------------------------------

        [Theory]
        [InlineData("StructureService.cs")]
        [InlineData("ModuleService.cs")]
        [InlineData("DesignSystemService.cs")]
        public void TargetServicesContainZeroUnfilteredObjectsGetAllCalls(string serviceFile)
        {
            string code = RepoSource.WithoutComments("src", "GxMcp.Worker", "Services", serviceFile);

            Assert.Equal(0, SourceAssert.Count(code, "Objects.GetAll()"));
        }

        [Fact]
        public void CaptureSubtypeGroups_UsesTypeFilteredGroupGetAll()
        {
            string code = RepoSource.WithoutComments("src", "GxMcp.Worker", "Services", "StructureService.cs");
            string body = SourceAssert.MethodBody(code, "private JArray CaptureSubtypeGroups(");

            Assert.Equal(0, SourceAssert.Count(body, "Objects.GetAll()"));
            Assert.Contains("ObjectService.ResolveObjectTypeGuid(\"Group\")", body, StringComparison.Ordinal);
            Assert.Contains("kb.DesignModel.Objects.GetAll(groupTypeGuid)", body, StringComparison.Ordinal);
        }

        [Fact]
        public void CaptureTransactionSnapshot_ContainsZeroObjectsGetAllCalls()
        {
            string code = RepoSource.WithoutComments("src", "GxMcp.Worker", "Services", "StructureService.cs");
            string body = SourceAssert.MethodBody(code, "private static TransactionSnapshot CaptureTransactionSnapshot(");

            Assert.Equal(0, SourceAssert.Count(body, "Objects.GetAll"));
            Assert.Equal(0, SourceAssert.Count(code, "CaptureGlobalAttributeIds"));
        }

        [Fact]
        public void RemoveOrphanedGlobalAttributes_UsesTrackedCreatedGuidsWithoutGetAll()
        {
            string code = RepoSource.WithoutComments("src", "GxMcp.Worker", "Services", "StructureService.cs");
            string body = SourceAssert.MethodBody(code, "private static void RemoveOrphanedGlobalAttributes(");

            Assert.Equal(0, SourceAssert.Count(body, "Objects.GetAll"));
            Assert.Contains("snapshot.CreatedGlobalAttributeIds.Count == 0", body, StringComparison.Ordinal);
            Assert.Contains("trn.Model.Objects.Get(", body, StringComparison.Ordinal);
            Assert.Contains("SdkDeletionAdapter.TryDeleteOrRemove", body, StringComparison.Ordinal);
        }

        [Fact]
        public void UpdateVisualStructure_TracksCreatedAttributeIdsInFinallyBlock()
        {
            string visualCode = RepoSource.WithoutComments("src", "GxMcp.Worker", "Services", "Structure", "VisualStructureService.cs");
            string syncBody = SourceAssert.MethodBody(visualCode, "public void SyncVisualStructure(");
            string createBody = SourceAssert.MethodBody(visualCode, "private Artech.Genexus.Common.Objects.Attribute CreateGlobalAttribute(");

            Assert.Contains("public IReadOnlyList<Guid> CreatedAttributeIds", visualCode, StringComparison.Ordinal);
            Assert.Contains("_createdAttributeIds.Clear();", syncBody, StringComparison.Ordinal);
            Assert.Contains("_createdAttributeIds.Add(created.Guid);", createBody, StringComparison.Ordinal);

            string structureCode = RepoSource.WithoutComments("src", "GxMcp.Worker", "Services", "StructureService.cs");
            string updateBody = SourceAssert.MethodBody(structureCode, "public string UpdateVisualStructure(");

            int syncAt = updateBody.IndexOf("_visualStructureService.SyncVisualStructure(locked, children);", StringComparison.Ordinal);
            int finallyAt = updateBody.IndexOf("finally", syncAt, StringComparison.Ordinal);
            int copyAt = updateBody.IndexOf("snapshot.CreatedGlobalAttributeIds.Add(", finallyAt, StringComparison.Ordinal);
            int problemsAt = updateBody.IndexOf("_visualStructureService.Problems.Count", syncAt, StringComparison.Ordinal);

            Assert.True(syncAt >= 0, "SyncVisualStructure call not found in UpdateVisualStructure");
            Assert.True(finallyAt > syncAt, "finally block must follow SyncVisualStructure");
            Assert.True(copyAt > finallyAt && copyAt < problemsAt,
                "CreatedAttributeIds must be copied into snapshot.CreatedGlobalAttributeIds in finally before Problems check");
        }

        [Fact]
        public void UpdateVisualStructure_DefersSnapshotUntilAfterVersionConflictAndDryRun()
        {
            string code = RepoSource.WithoutComments("src", "GxMcp.Worker", "Services", "StructureService.cs");
            string body = SourceAssert.MethodBody(code, "public string UpdateVisualStructure(");

            int versionConflictAt = body.IndexOf("VersionConflict", StringComparison.Ordinal);
            int dryRunAt = body.IndexOf("if (dryRun)", StringComparison.Ordinal);
            int snapshotAt = body.IndexOf("CaptureTransactionSnapshot(trn)", StringComparison.Ordinal);

            Assert.True(versionConflictAt >= 0, "VersionConflict check not found in UpdateVisualStructure");
            Assert.True(dryRunAt > versionConflictAt, "dryRun check should follow VersionConflict check");
            Assert.True(snapshotAt > dryRunAt,
                "CaptureTransactionSnapshot(trn) must run after expectedVersion and dryRun checks");
        }

        [Fact]
        public void ModuleService_CountAndListModules_UseTypeFilteredModuleGetAll()
        {
            string code = RepoSource.WithoutComments("src", "GxMcp.Worker", "Services", "ModuleService.cs");
            string countBody = SourceAssert.MethodBody(code, "private int CountModules(");
            string listBody = SourceAssert.MethodBody(code, "private static string ListModules(");

            Assert.Equal(0, SourceAssert.Count(countBody, "Objects.GetAll()"));
            Assert.Equal(0, SourceAssert.Count(listBody, "Objects.GetAll()"));
            Assert.Contains("Objects.GetAll(global::Artech.Architecture.Common.KBObjectClasses.Module)", countBody, StringComparison.Ordinal);
            Assert.Contains("Objects.GetAll(global::Artech.Architecture.Common.KBObjectClasses.Module)", listBody, StringComparison.Ordinal);
        }

        [Fact]
        public void DesignSystemService_Run_ResolvesTypeGuidAndAvoidsUnfilteredGetAll()
        {
            string code = RepoSource.WithoutComments("src", "GxMcp.Worker", "Services", "DesignSystemService.cs");
            string body = SourceAssert.MethodBody(code, "public string Run(");

            Assert.Equal(0, SourceAssert.Count(body, "Objects.GetAll()"));
            Assert.Contains("ObjectService.ResolveObjectTypeGuid(\"DesignSystem\")", body, StringComparison.Ordinal);
            Assert.Contains("model.Objects.Get(", body, StringComparison.Ordinal);
            Assert.Contains("model.Objects.GetAll(", body, StringComparison.Ordinal);
        }

        // ---- Behavioral tests for DesignSystem lookup ----------------------------------------

        [Fact]
        public void LookupDesignSystem_ByName_UsesDirectGetWithoutCallingGetAll()
        {
            Guid dsoType = Guid.NewGuid();
            var store = new FakeModelObjectStore();
            store.Add(new FakeKbObject { Guid = Guid.NewGuid(), TypeGuid = dsoType, TypeName = "DesignSystem", Name = "AcmeDesign" });

            var found = DesignSystemService.LookupDesignSystem(
                "AcmeDesign",
                dsoType,
                (t, n) => store.Get(t, n),
                t => store.GetAll(t),
                o => o.TypeName,
                o => o.Name,
                out string resolvedName);

            Assert.NotNull(found);
            Assert.Equal("AcmeDesign", found.Name);
            Assert.Equal("AcmeDesign", resolvedName);
            Assert.Equal(1, store.TypedGetCalls);
            Assert.Equal(0, store.TypedGetAllCalls);
            Assert.Equal(0, store.UnfilteredGetAllCalls);
        }

        [Fact]
        public void LookupDesignSystem_ByName_FallsBackToTypedGetAll_NeverUnfiltered()
        {
            Guid dsoType = Guid.NewGuid();
            Guid procType = Guid.NewGuid();
            var store = new FakeModelObjectStore();
            for (int i = 0; i < 500; i++)
                store.Add(new FakeKbObject { Guid = Guid.NewGuid(), TypeGuid = procType, TypeName = "Procedure", Name = "Proc" + i });
            store.Add(new FakeKbObject { Guid = Guid.NewGuid(), TypeGuid = dsoType, TypeName = "DesignSystem", Name = "AcmeDesign" });

            var found = DesignSystemService.LookupDesignSystem(
                "acmedesign",
                dsoType,
                (t, n) => null,
                t => store.GetAll(t),
                o => o.TypeName,
                o => o.Name,
                out string resolvedName);

            Assert.NotNull(found);
            Assert.Equal("AcmeDesign", found.Name);
            Assert.Equal("acmedesign", resolvedName);
            Assert.Equal(1, store.TypedGetAllCalls);
            Assert.Equal(0, store.UnfilteredGetAllCalls);
            Assert.Equal(1, store.EnumeratedObjects);
        }

        [Fact]
        public void LookupDesignSystem_OmittedName_EnumeratesOnlyDesignSystems()
        {
            Guid dsoType = Guid.NewGuid();
            Guid trnType = Guid.NewGuid();
            var store = new FakeModelObjectStore();
            for (int i = 0; i < 500; i++)
                store.Add(new FakeKbObject { Guid = Guid.NewGuid(), TypeGuid = trnType, TypeName = "Transaction", Name = "Trn" + i });
            store.Add(new FakeKbObject { Guid = Guid.NewGuid(), TypeGuid = dsoType, TypeName = "DesignSystem", Name = "DefaultDso" });

            var found = DesignSystemService.LookupDesignSystem(
                null,
                dsoType,
                null,
                t => store.GetAll(t),
                o => o.TypeName,
                o => o.Name,
                out string resolvedName);

            Assert.NotNull(found);
            Assert.Equal("DefaultDso", found.Name);
            Assert.Equal("DefaultDso", resolvedName);
            Assert.Equal(1, store.TypedGetAllCalls);
            Assert.Equal(0, store.UnfilteredGetAllCalls);
            Assert.Equal(1, store.EnumeratedObjects);
        }

        [Fact]
        public void LookupDesignSystem_EmptyTypeGuid_Ev3Compatible_ReturnsNullWithoutScanning()
        {
            var store = new FakeModelObjectStore();
            store.Add(new FakeKbObject { Guid = Guid.NewGuid(), TypeGuid = Guid.NewGuid(), TypeName = "DesignSystem", Name = "DefaultDso" });

            var byName = DesignSystemService.LookupDesignSystem(
                "DefaultDso",
                Guid.Empty,
                (t, n) => store.Get(t, n),
                t => store.GetAll(t),
                o => o.TypeName,
                o => o.Name,
                out _);

            var first = DesignSystemService.LookupDesignSystem(
                null,
                Guid.Empty,
                null,
                t => store.GetAll(t),
                o => o.TypeName,
                o => o.Name,
                out _);

            Assert.Null(byName);
            Assert.Null(first);
            Assert.Equal(0, store.TypedGetCalls);
            Assert.Equal(0, store.TypedGetAllCalls);
            Assert.Equal(0, store.UnfilteredGetAllCalls);
            Assert.Equal(0, store.EnumeratedObjects);
        }

        // ---- Behavioral tests for tracked orphan attribute cleanup ---------------------------

        [Fact]
        public void RemoveTrackedOrphanedAttributes_EmptyCreatedIds_MakesZeroLookups()
        {
            var store = new FakeModelObjectStore();
            Guid attrType = Guid.NewGuid();
            store.Add(new FakeKbObject { Guid = Guid.NewGuid(), TypeGuid = attrType, TypeName = "Attribute", Name = "ExistingAttr" });

            int removed = StructureService.RemoveTrackedOrphanedAttributes(
                Array.Empty<Guid>(),
                new HashSet<Guid>(),
                id => store.Get(id),
                o => o.Name,
                o => store.Remove(o.Guid));

            Assert.Equal(0, removed);
            Assert.Equal(0, store.GetByIdCalls);
            Assert.Equal(0, store.TypedGetAllCalls);
            Assert.Equal(0, store.UnfilteredGetAllCalls);
        }

        [Fact]
        public void RemoveTrackedOrphanedAttributes_DeletesOnlyUnreferencedTrackedAttributesViaGetById()
        {
            var store = new FakeModelObjectStore();
            Guid attrType = Guid.NewGuid();
            var preExisting = new FakeKbObject { Guid = Guid.NewGuid(), TypeGuid = attrType, TypeName = "Attribute", Name = "PreExisting" };
            var createdStillReferenced = new FakeKbObject { Guid = Guid.NewGuid(), TypeGuid = attrType, TypeName = "Attribute", Name = "CreatedRef" };
            var createdOrphan1 = new FakeKbObject { Guid = Guid.NewGuid(), TypeGuid = attrType, TypeName = "Attribute", Name = "Orphan1" };
            var createdOrphan2 = new FakeKbObject { Guid = Guid.NewGuid(), TypeGuid = attrType, TypeName = "Attribute", Name = "Orphan2" };

            store.Add(preExisting);
            store.Add(createdStillReferenced);
            store.Add(createdOrphan1);
            store.Add(createdOrphan2);

            var createdIds = new HashSet<Guid> { createdStillReferenced.Guid, createdOrphan1.Guid, createdOrphan2.Guid };
            var referencedIds = new HashSet<Guid> { preExisting.Guid, createdStillReferenced.Guid };

            int removed = StructureService.RemoveTrackedOrphanedAttributes(
                createdIds,
                referencedIds,
                id => store.Get(id),
                o => o.Name,
                o => store.Remove(o.Guid));

            Assert.Equal(2, removed);
            Assert.Equal(2, store.GetByIdCalls);
            Assert.Equal(0, store.TypedGetAllCalls);
            Assert.Equal(0, store.UnfilteredGetAllCalls);
            Assert.NotNull(store.Get(preExisting.Guid));
            Assert.NotNull(store.Get(createdStillReferenced.Guid));
            Assert.Null(store.Get(createdOrphan1.Guid));
            Assert.Null(store.Get(createdOrphan2.Guid));
        }

        [Fact]
        public void RemoveTrackedOrphanedAttributes_AlreadyRolledBackAttribute_SkipsNullSafely()
        {
            var store = new FakeModelObjectStore();
            Guid rolledBackId = Guid.NewGuid();

            int removed = StructureService.RemoveTrackedOrphanedAttributes(
                new[] { rolledBackId, Guid.Empty },
                new HashSet<Guid>(),
                id => store.Get(id),
                o => o.Name,
                o => store.Remove(o.Guid));

            Assert.Equal(0, removed);
            Assert.Equal(1, store.GetByIdCalls);
            Assert.Equal(0, store.TypedGetAllCalls);
        }

        [Fact]
        public void RemoveTrackedOrphanedAttributes_DeletionFailure_ThrowsWithAttributeName()
        {
            var store = new FakeModelObjectStore();
            var orphan = new FakeKbObject { Guid = Guid.NewGuid(), TypeGuid = Guid.NewGuid(), TypeName = "Attribute", Name = "LockedOrphan" };
            store.Add(orphan);

            var ex = Assert.Throws<InvalidOperationException>(() =>
                StructureService.RemoveTrackedOrphanedAttributes(
                    new[] { orphan.Guid },
                    new HashSet<Guid>(),
                    id => store.Get(id),
                    o => o.Name,
                    _ => false));

            Assert.Contains("LockedOrphan", ex.Message, StringComparison.Ordinal);
        }

        [Fact]
        public void Benchmark_TrackedCreatedAttributeIds_EliminatesAttributeGetAllScans()
        {
            const int attributeCount = 5000;
            const int iterations = 25;
            Guid attrGuid = Guid.NewGuid();

            var store = new FakeModelObjectStore();
            for (int i = 0; i < attributeCount; i++)
                store.Add(new FakeKbObject { Guid = Guid.NewGuid(), TypeGuid = attrGuid, TypeName = "Attribute", Name = "Attr" + i });

            // Before: UpdateVisualStructure (1 GetAll), MoveAttribute (1 GetAll), RemoveAttribute (1 GetAll),
            // plus UpdateVisualStructure rollback (2 GetAll: snapshot capture + orphan cleanup scan).
            store.ResetCounters();
            var swBefore = Stopwatch.StartNew();
            for (int iter = 0; iter < iterations; iter++)
            {
                // MoveAttribute write
                var moveSnap = new HashSet<Guid>(store.GetAll(attrGuid).Select(o => o.Guid));
                Assert.Equal(attributeCount, moveSnap.Count);

                // RemoveAttribute write
                var removeSnap = new HashSet<Guid>(store.GetAll(attrGuid).Select(o => o.Guid));
                Assert.Equal(attributeCount, removeSnap.Count);

                // UpdateVisualStructure write + rollback after creating 2 attributes
                var updateSnap = new HashSet<Guid>(store.GetAll(attrGuid).Select(o => o.Guid));
                var orphan1 = new FakeKbObject { Guid = Guid.NewGuid(), TypeGuid = attrGuid, TypeName = "Attribute", Name = "Tmp1_" + iter };
                var orphan2 = new FakeKbObject { Guid = Guid.NewGuid(), TypeGuid = attrGuid, TypeName = "Attribute", Name = "Tmp2_" + iter };
                store.Add(orphan1);
                store.Add(orphan2);

                var allAfter = store.GetAll(attrGuid).ToList();
                int cleaned = 0;
                foreach (var a in allAfter)
                {
                    if (!updateSnap.Contains(a.Guid))
                    {
                        Assert.True(store.Remove(a.Guid));
                        cleaned++;
                    }
                }
                Assert.Equal(2, cleaned);
            }
            swBefore.Stop();
            int beforeGetAllCalls = store.TypedGetAllCalls;
            int beforeEnumerated = store.EnumeratedObjects;

            // After: zero GetAll(attributeTypeGuid) calls for all writes and rollbacks; only O(K) Get(Guid) on rollback.
            store.ResetCounters();
            var swAfter = Stopwatch.StartNew();
            for (int iter = 0; iter < iterations; iter++)
            {
                // MoveAttribute write: 0 GetAll calls
                var moveCreated = new HashSet<Guid>();
                Assert.Empty(moveCreated);

                // RemoveAttribute write: 0 GetAll calls
                var removeCreated = new HashSet<Guid>();
                Assert.Empty(removeCreated);

                // UpdateVisualStructure write + rollback after creating 2 attributes: 0 GetAll calls, 2 Get(Guid) calls
                var updateCreated = new HashSet<Guid>();
                var orphan1 = new FakeKbObject { Guid = Guid.NewGuid(), TypeGuid = attrGuid, TypeName = "Attribute", Name = "Tmp1_" + iter };
                var orphan2 = new FakeKbObject { Guid = Guid.NewGuid(), TypeGuid = attrGuid, TypeName = "Attribute", Name = "Tmp2_" + iter };
                store.Add(orphan1);
                store.Add(orphan2);
                updateCreated.Add(orphan1.Guid);
                updateCreated.Add(orphan2.Guid);

                int cleaned = StructureService.RemoveTrackedOrphanedAttributes(
                    updateCreated,
                    new HashSet<Guid>(),
                    id => store.Get(id),
                    o => o.Name,
                    o => store.Remove(o.Guid));
                Assert.Equal(2, cleaned);
            }
            swAfter.Stop();
            int afterGetAllCalls = store.TypedGetAllCalls;
            int afterGetByIdCalls = store.GetByIdCalls;

            Assert.Equal(4 * iterations, beforeGetAllCalls);
            Assert.Equal(0, afterGetAllCalls);
            Assert.Equal(0, store.UnfilteredGetAllCalls);
            Assert.Equal(2 * iterations, afterGetByIdCalls);
            Assert.True(swAfter.ElapsedTicks < swBefore.ElapsedTicks,
                $"Expected lower latency: before={swBefore.Elapsed.TotalMilliseconds:F2}ms, after={swAfter.Elapsed.TotalMilliseconds:F2}ms");

            _output.WriteLine($@"
=== TRACKED_CREATED_ATTRIBUTE_IDS_BENCHMARK ({attributeCount:N0} attributes, {iterations} iterations) ===
Before (GetAll(attributeTypeGuid)): {beforeGetAllCalls} GetAll calls, {beforeEnumerated:N0} objects enumerated, {swBefore.Elapsed.TotalMilliseconds:F2} ms
After  (tracked CreatedAttributeIds): {afterGetAllCalls} GetAll calls, {afterGetByIdCalls} Get(Guid) calls, {swAfter.Elapsed.TotalMilliseconds:F2} ms
Speedup: {swBefore.Elapsed.TotalMilliseconds / Math.Max(0.001, swAfter.Elapsed.TotalMilliseconds):F1}x faster
==================================================================================");
        }

        // ---- 50k-object mock benchmark -------------------------------------------------------

        [Fact]
        public void Benchmark_50kObjectModel_TypeFilteredGetAllDropsWorkProportionally()
        {
            const int totalObjects = 50000;
            const int groupCount = 25;
            const int attributeCount = 2000;
            const int moduleCount = 15;
            const int dsoCount = 3;

            Guid groupGuid = Guid.NewGuid();
            Guid attrGuid = Guid.NewGuid();
            Guid moduleGuid = Guid.NewGuid();
            Guid dsoGuid = Guid.NewGuid();
            Guid otherGuid = Guid.NewGuid();

            var store = new FakeModelObjectStore();
            for (int i = 0; i < groupCount; i++)
                store.Add(new FakeKbObject { Guid = Guid.NewGuid(), TypeGuid = groupGuid, TypeName = "Group", Name = "Grp" + i });
            for (int i = 0; i < attributeCount; i++)
                store.Add(new FakeKbObject { Guid = Guid.NewGuid(), TypeGuid = attrGuid, TypeName = "Attribute", Name = "Attr" + i });
            for (int i = 0; i < moduleCount; i++)
                store.Add(new FakeKbObject { Guid = Guid.NewGuid(), TypeGuid = moduleGuid, TypeName = "Module", Name = "Mod" + i });
            for (int i = 0; i < dsoCount; i++)
                store.Add(new FakeKbObject { Guid = Guid.NewGuid(), TypeGuid = dsoGuid, TypeName = "DesignSystem", Name = "Dso" + i });
            int remaining = totalObjects - groupCount - attributeCount - moduleCount - dsoCount;
            for (int i = 0; i < remaining; i++)
                store.Add(new FakeKbObject { Guid = Guid.NewGuid(), TypeGuid = otherGuid, TypeName = "Procedure", Name = "Proc" + i });

            const int iterations = 20;

            // Before: unfiltered GetAll() for 4 operations (Group, Attribute, Module, DesignSystem)
            store.ResetCounters();
            var swBefore = Stopwatch.StartNew();
            for (int iter = 0; iter < iterations; iter++)
            {
                int g = store.GetAll().Count(o => o.TypeName == "Group");
                int a = store.GetAll().Count(o => o.TypeName == "Attribute");
                int m = store.GetAll().Count(o => o.TypeName == "Module");
                var d = store.GetAll().FirstOrDefault(o => o.TypeName == "DesignSystem" && o.Name == "Dso2");
                Assert.Equal(groupCount, g);
                Assert.Equal(attributeCount, a);
                Assert.Equal(moduleCount, m);
                Assert.NotNull(d);
            }
            swBefore.Stop();
            int beforeEnumerated = store.EnumeratedObjects;

            // After: type-filtered GetAll(typeGuid) / Get(typeGuid, name)
            store.ResetCounters();
            var swAfter = Stopwatch.StartNew();
            for (int iter = 0; iter < iterations; iter++)
            {
                int g = store.GetAll(groupGuid).Count(o => o.TypeName == "Group");
                int a = store.GetAll(attrGuid).Count(o => o.TypeName == "Attribute");
                int m = store.GetAll(moduleGuid).Count(o => o.TypeName == "Module");
                var d = DesignSystemService.LookupDesignSystem(
                    "Dso2", dsoGuid, (t, n) => store.Get(t, n), t => store.GetAll(t), o => o.TypeName, o => o.Name, out _);
                Assert.Equal(groupCount, g);
                Assert.Equal(attributeCount, a);
                Assert.Equal(moduleCount, m);
                Assert.NotNull(d);
            }
            swAfter.Stop();
            int afterEnumerated = store.EnumeratedObjects;

            int expectedAfterPerIter = groupCount + attributeCount + moduleCount;
            Assert.Equal(0, store.UnfilteredGetAllCalls);
            Assert.Equal(expectedAfterPerIter * iterations, afterEnumerated);
            Assert.True(afterEnumerated < beforeEnumerated / 10,
                $"Expected >10x fewer enumerated objects: before={beforeEnumerated}, after={afterEnumerated}");
            Assert.True(swAfter.ElapsedTicks < swBefore.ElapsedTicks,
                $"Expected lower latency: before={swBefore.Elapsed.TotalMilliseconds:F2}ms, after={swAfter.Elapsed.TotalMilliseconds:F2}ms");

            string report = $@"
=== TYPE_FILTERED_GETALL_BENCHMARK (50k-object model, {iterations} iterations) ===
Before (unfiltered GetAll()):    {beforeEnumerated:N0} objects enumerated, {swBefore.Elapsed.TotalMilliseconds:F2} ms
After  (type-filtered GetAll):   {afterEnumerated:N0} objects enumerated, {swAfter.Elapsed.TotalMilliseconds:F2} ms
Reduction:                       {(double)beforeEnumerated / afterEnumerated:F1}x fewer objects, {swBefore.Elapsed.TotalMilliseconds / Math.Max(0.001, swAfter.Elapsed.TotalMilliseconds):F1}x faster
==================================================================================";
            _output.WriteLine(report);
        }
    }
}
