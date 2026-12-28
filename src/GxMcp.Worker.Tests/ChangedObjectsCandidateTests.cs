using System;
using System.Collections.Generic;
using System.Diagnostics;
using GxMcp.Worker.Models;
using GxMcp.Worker.Services;
using Newtonsoft.Json.Linq;
using Xunit;
using Xunit.Abstractions;

namespace GxMcp.Worker.Tests
{
    public sealed class ChangedObjectsCandidateTests
    {
        private readonly ITestOutputHelper _output;

        public ChangedObjectsCandidateTests(ITestOutputHelper output = null)
        {
            _output = output;
        }

        [Fact]
        public void LastUpdateSelectsContentCandidatesAndUnknownTimesStayConservative()
        {
            DateTime baseline = DateTime.Parse("2026-09-21T10:00:00");
            Assert.False(KbVersionService.IsContentCandidate(baseline, baseline));
            Assert.True(KbVersionService.IsContentCandidate(baseline, baseline.AddSeconds(1)));
            Assert.True(KbVersionService.IsContentCandidate(DateTime.MinValue, DateTime.MinValue));
        }

        private sealed class Gx18Version { public object Model { get; } = "gx18-model"; }
        private sealed class Evolution3Version
        {
            public object Model { get; } = "udm-model-none";
            public object ModelVersion { get; } = "ev3-model";
        }

        [Fact]
        public void TheFrozenModelIsFoundUnderEitherSdkPropertyName()
        {
            Assert.Equal("gx18-model", KbVersionService.VersionModelOf(new Gx18Version()));
            Assert.Equal("ev3-model", KbVersionService.VersionModelOf(new Evolution3Version()));
            Assert.Null(KbVersionService.VersionModelOf(null));
        }

        private sealed class FolderNode
        {
            public Guid Guid { get; set; }
            public string Name { get; set; }
            public FolderNode Parent { get; set; }
        }

        private static KbVersionService.ChangedObjectsCacheKey MakeKey(
            string kbLocation = @"C:\KBs\SampleKb",
            int designModelId = 1,
            Guid? activeGuid = null,
            Guid? frozenGuid = null,
            DateTime? frozenLastUpdate = null,
            string frozenName = "v1.0")
        {
            return new KbVersionService.ChangedObjectsCacheKey(
                kbLocation,
                designModelId,
                activeGuid ?? Guid.Parse("11111111-1111-1111-1111-111111111111"),
                frozenGuid ?? Guid.Parse("22222222-2222-2222-2222-222222222222"),
                frozenLastUpdate ?? new DateTime(2026, 9, 21, 10, 0, 0, DateTimeKind.Utc),
                frozenName);
        }

        private static KbVersionService.ChangedObjectRecord MakeRecord(
            string name,
            string type = "Procedure",
            string changeType = "CHANGED",
            string identity = null,
            string parentPath = "Root Module/Sales")
        {
            return new KbVersionService.ChangedObjectRecord(
                changeType: changeType,
                name: name,
                type: type,
                lastUpdate: "2026-09-21T12:00:00.0000000Z",
                identity: identity ?? ("guid:" + Guid.NewGuid().ToString("D")),
                parentPath: parentPath);
        }

        [Fact]
        public void DeltaCacheHitsAcrossOffsetsAndHandlesOffsetPastTotalWithoutRescanning()
        {
            DateTime now = new DateTime(2026, 9, 21, 12, 0, 0, DateTimeKind.Utc);
            var cache = new KbVersionService.ChangedObjectsSnapshotCache(4, TimeSpan.FromSeconds(30), () => now);
            var key = MakeKey(kbLocation: @"C:\KBs\SampleKb\");
            var equivalentKey = MakeKey(kbLocation: @"c:\kbs\samplekb");
            var index = new SearchIndex { LastUpdated = now, GraphRevision = 7 };
            var stamp = KbVersionService.IndexStamp.FromIndex(index);

            int scanCount = 0;
            KbVersionService.ChangedObjectsSnapshot Scan()
            {
                scanCount++;
                var records = KbVersionService.SortChangedObjects(new[]
                {
                    MakeRecord("Zeta", "Procedure", "NEW", "guid:00000000-0000-0000-0000-000000000003"),
                    MakeRecord("alpha", "Procedure", "CHANGED", "guid:00000000-0000-0000-0000-000000000001"),
                    MakeRecord("Beta", "Transaction", "CHANGED", "entityKey:12:34", parentPath: string.Empty),
                });
                return new KbVersionService.ChangedObjectsSnapshot(records, metadataExcluded: 4, baselineSource: "sdk:KBVersion.Model");
            }

            var page1Snap = cache.GetOrAdd(key, stamp, Scan);
            JObject page1 = KbVersionService.BuildChangedObjectsPageResult("v1.0", page1Snap, offset: 0, limit: 2);

            var page2Snap = cache.GetOrAdd(equivalentKey, stamp, Scan);
            JObject page2 = KbVersionService.BuildChangedObjectsPageResult("v1.0", page2Snap, offset: 2, limit: 2);

            var page3Snap = cache.GetOrAdd(equivalentKey, stamp, Scan);
            JObject page3 = KbVersionService.BuildChangedObjectsPageResult("v1.0", page3Snap, offset: 50, limit: 2);

            Assert.Equal(1, scanCount);

            Assert.Equal(3, page1["total"]?.ToObject<int>());
            Assert.Equal(2, page1["returned"]?.ToObject<int>());
            Assert.True(page1["hasMore"]?.ToObject<bool>());
            Assert.Equal(2, page1["nextOffset"]?.ToObject<int>());
            Assert.Equal(4, page1["metadataExcluded"]?.ToObject<int>());
            Assert.Equal("sdk:KBVersion.Model", page1["baselineSource"]?.ToString());
            Assert.Equal("sdk:KBVersion.Model", page1["source"]?.ToString());
            var page1Items = (JArray)page1["items"];
            Assert.Equal("alpha", page1Items[0]["name"]?.ToString());
            Assert.Equal("guid", page1Items[0]["identitySource"]?.ToString());
            Assert.Equal("00000000-0000-0000-0000-000000000001", page1Items[0]["guid"]?.ToString());
            Assert.Equal("Root Module/Sales", page1Items[0]["parentPath"]?.ToString());
            Assert.Equal("Beta", page1Items[1]["name"]?.ToString());
            Assert.Equal("entityKey", page1Items[1]["identitySource"]?.ToString());
            Assert.Equal("12:34", page1Items[1]["entityKey"]?.ToString());
            Assert.Null(page1Items[1]["parentPath"]);

            Assert.Equal(1, page2["returned"]?.ToObject<int>());
            Assert.False(page2["hasMore"]?.ToObject<bool>());
            Assert.Equal(JTokenType.Null, page2["nextOffset"]?.Type);
            Assert.Equal("Zeta", ((JArray)page2["items"])[0]["name"]?.ToString());

            Assert.Equal(0, page3["returned"]?.ToObject<int>());
            Assert.Equal(3, page3["total"]?.ToObject<int>());
            Assert.False(page3["hasMore"]?.ToObject<bool>());
            Assert.Equal(JTokenType.Null, page3["nextOffset"]?.Type);
            Assert.Empty((JArray)page3["items"]);
        }

        [Fact]
        public void DeltaCacheInvalidatesOnGraphRevisionOrLastUpdatedChange()
        {
            DateTime now = new DateTime(2026, 9, 21, 12, 0, 0, DateTimeKind.Utc);
            var cache = new KbVersionService.ChangedObjectsSnapshotCache(4, TimeSpan.FromSeconds(30), () => now);
            var key = MakeKey();
            var index = new SearchIndex { LastUpdated = now, GraphRevision = 10 };

            int scanCount = 0;
            KbVersionService.ChangedObjectsSnapshot Scan()
            {
                scanCount++;
                return new KbVersionService.ChangedObjectsSnapshot(new[] { MakeRecord("Obj" + scanCount) }, 0, "sdk:KBVersion.Model");
            }

            // Initial fill + hit at same stamp.
            cache.GetOrAdd(key, KbVersionService.IndexStamp.FromIndex(index), Scan);
            cache.GetOrAdd(key, KbVersionService.IndexStamp.FromIndex(index), Scan);
            Assert.Equal(1, scanCount);

            // GraphRevision bump with unchanged LastUpdated must invalidate.
            index.GraphRevision = 11;
            cache.GetOrAdd(key, KbVersionService.IndexStamp.FromIndex(index), Scan);
            Assert.Equal(2, scanCount);

            // GraphRevision reset backwards (rebuilt index) must invalidate.
            index.GraphRevision = 1;
            cache.GetOrAdd(key, KbVersionService.IndexStamp.FromIndex(index), Scan);
            Assert.Equal(3, scanCount);

            // LastUpdated advance with unchanged GraphRevision must invalidate.
            index.LastUpdated = now.AddSeconds(5);
            cache.GetOrAdd(key, KbVersionService.IndexStamp.FromIndex(index), Scan);
            Assert.Equal(4, scanCount);
        }

        [Fact]
        public void AFirstPageNeverReusesAnEarlierScan()
        {
            var cache = new KbVersionService.ChangedObjectsSnapshotCache(4, TimeSpan.FromSeconds(30));
            var stamp = KbVersionService.IndexStamp.FromIndex(null);
            cache.Set(MakeKey(), stamp, new KbVersionService.ChangedObjectsSnapshot(new[] { MakeRecord("Obj") }, 0, "sdk:KBVersion.Model"));

            Assert.False(cache.TryGetPage(MakeKey(), stamp, 0, out _));
            Assert.True(cache.TryGetPage(MakeKey(), stamp, 50, out _));
        }

        [Fact]
        public void DeltaCacheExpiresAfterTtlAndHandlesColdStartNullIndex()
        {
            DateTime now = new DateTime(2026, 9, 21, 12, 0, 0, DateTimeKind.Utc);
            var cache = new KbVersionService.ChangedObjectsSnapshotCache(4, TimeSpan.FromSeconds(30), () => now);
            var key = MakeKey();

            int scanCount = 0;
            KbVersionService.ChangedObjectsSnapshot Scan()
            {
                scanCount++;
                return new KbVersionService.ChangedObjectsSnapshot(new[] { MakeRecord("Obj" + scanCount) }, 0, "sdk:KBVersion.Model");
            }

            // Cold start (null SearchIndex): hits within TTL.
            cache.GetOrAdd(key, KbVersionService.IndexStamp.FromIndex(null), Scan);
            now = now.AddSeconds(29);
            cache.GetOrAdd(key, KbVersionService.IndexStamp.FromIndex(null), Scan);
            Assert.Equal(1, scanCount);

            // At or beyond 30s TTL: expires and rescans.
            now = now.AddSeconds(1);
            cache.GetOrAdd(key, KbVersionService.IndexStamp.FromIndex(null), Scan);
            Assert.Equal(2, scanCount);

            // Once SearchIndex becomes available after cold start: invalidates immediately.
            var hydratedIndex = new SearchIndex { LastUpdated = now, GraphRevision = 1 };
            cache.GetOrAdd(key, KbVersionService.IndexStamp.FromIndex(hydratedIndex), Scan);
            Assert.Equal(3, scanCount);
        }

        [Fact]
        public void DeltaCacheEvictsLeastRecentlyUsedEntryBeyondBound()
        {
            DateTime now = new DateTime(2026, 9, 21, 12, 0, 0, DateTimeKind.Utc);
            var cache = new KbVersionService.ChangedObjectsSnapshotCache(4, TimeSpan.FromSeconds(30), () => now);
            var stamp = KbVersionService.IndexStamp.None;

            var k1 = MakeKey(frozenName: "v1", frozenGuid: Guid.Parse("00000000-0000-0000-0000-000000000001"));
            var k2 = MakeKey(frozenName: "v2", frozenGuid: Guid.Parse("00000000-0000-0000-0000-000000000002"));
            var k3 = MakeKey(frozenName: "v3", frozenGuid: Guid.Parse("00000000-0000-0000-0000-000000000003"));
            var k4 = MakeKey(frozenName: "v4", frozenGuid: Guid.Parse("00000000-0000-0000-0000-000000000004"));
            var k5 = MakeKey(frozenName: "v5", frozenGuid: Guid.Parse("00000000-0000-0000-0000-000000000005"));

            var snap = new KbVersionService.ChangedObjectsSnapshot(Array.Empty<KbVersionService.ChangedObjectRecord>(), 0, "sdk:KBVersion.Model");

            cache.Set(k1, stamp, snap);
            now = now.AddSeconds(1);
            cache.Set(k2, stamp, snap);
            now = now.AddSeconds(1);
            cache.Set(k3, stamp, snap);
            now = now.AddSeconds(1);
            cache.Set(k4, stamp, snap);

            // Touch k1 so k2 becomes the least recently used.
            now = now.AddSeconds(1);
            Assert.True(cache.TryGet(k1, stamp, out _));

            now = now.AddSeconds(1);
            cache.Set(k5, stamp, snap);

            Assert.Equal(4, cache.Count);
            Assert.True(cache.TryGet(k1, stamp, out _));
            Assert.False(cache.TryGet(k2, stamp, out _));
            Assert.True(cache.TryGet(k3, stamp, out _));
            Assert.True(cache.TryGet(k4, stamp, out _));
            Assert.True(cache.TryGet(k5, stamp, out _));
        }

        [Fact]
        public void ChangingActiveVersionClearsDeltaCacheOnSuccessAndFailure()
        {
            DateTime now = new DateTime(2026, 9, 21, 12, 0, 0, DateTimeKind.Utc);
            var cache = new KbVersionService.ChangedObjectsSnapshotCache(4, TimeSpan.FromSeconds(30), () => now);
            var service = new KbVersionService(kb: null, deltaCache: cache);
            var key = MakeKey();
            var stamp = KbVersionService.IndexStamp.None;
            var snap = new KbVersionService.ChangedObjectsSnapshot(new[] { MakeRecord("A") }, 0, "sdk:KBVersion.Model");

            cache.Set(key, stamp, snap);
            Assert.Equal(1, cache.Count);

            string result = service.ChangingActiveVersion(null, () =>
            {
                Assert.Equal(0, cache.Count);
                return "ok";
            });
            Assert.Equal("ok", result);
            Assert.Equal(0, cache.Count);

            // Even if an operation throws after re-populating, finally clears the cache.
            cache.Set(key, stamp, snap);
            Assert.Throws<InvalidOperationException>(() =>
                service.ChangingActiveVersion(null, () =>
                {
                    cache.Set(key, stamp, snap);
                    throw new InvalidOperationException("simulated SDK failure");
                }));
            Assert.Equal(0, cache.Count);
        }

        [Fact]
        public void ResolveParentPathMemoizesSharedFolderChainsAndHandlesCycles()
        {
            var root = new FolderNode { Guid = Guid.NewGuid(), Name = "Root Module", Parent = null };
            var sales = new FolderNode { Guid = Guid.NewGuid(), Name = "Sales", Parent = root };
            var orders = new FolderNode { Guid = Guid.NewGuid(), Name = "Orders", Parent = sales };
            var reports = new FolderNode { Guid = Guid.NewGuid(), Name = "Reports", Parent = sales };

            int parentReads = 0;
            FolderNode ReadParent(FolderNode node)
            {
                parentReads++;
                return node.Parent;
            }

            var pathCache = new Dictionary<Guid, string>();

            // First walk touches orders -> sales -> root (3 parent reads).
            Assert.Equal("Root Module/Sales/Orders",
                KbVersionService.ResolveParentPath(orders, n => n.Guid, n => n.Name, ReadParent, pathCache));
            Assert.Equal(3, parentReads);

            // 50 siblings under orders hit orders in cache immediately (0 additional parent reads).
            for (int i = 0; i < 50; i++)
            {
                Assert.Equal("Root Module/Sales/Orders",
                    KbVersionService.ResolveParentPath(orders, n => n.Guid, n => n.Name, ReadParent, pathCache));
            }
            Assert.Equal(3, parentReads);

            // A sibling folder under sales reads only reports.Parent -> sales (1 read, hits sales in cache).
            Assert.Equal("Root Module/Sales/Reports",
                KbVersionService.ResolveParentPath(reports, n => n.Guid, n => n.Name, ReadParent, pathCache));
            Assert.Equal(4, parentReads);

            // Cycle detection terminates cleanly and does not corrupt the cache.
            var cyclicA = new FolderNode { Guid = Guid.NewGuid(), Name = "CycleA" };
            var cyclicB = new FolderNode { Guid = Guid.NewGuid(), Name = "CycleB", Parent = cyclicA };
            cyclicA.Parent = cyclicB;
            string cyclicPath = KbVersionService.ResolveParentPath(cyclicB, n => n.Guid, n => n.Name, n => n.Parent, pathCache);
            Assert.Equal("CycleA/CycleB", cyclicPath);
            Assert.False(pathCache.ContainsKey(cyclicA.Guid));
            Assert.False(pathCache.ContainsKey(cyclicB.Guid));
        }

        [Fact]
        public void SortChangedObjectsPreservesCaseInsensitiveNameTypeIdentityOrder()
        {
            var records = new[]
            {
                MakeRecord("Customer", "Transaction", "CHANGED", "guid:00000000-0000-0000-0000-00000000000b"),
                MakeRecord("customer", "Procedure", "NEW", "guid:00000000-0000-0000-0000-00000000000c"),
                MakeRecord("Customer", "Transaction", "CHANGED", "guid:00000000-0000-0000-0000-00000000000a"),
                MakeRecord("Account", "Domain", "NEW", "entityKey:1:9"),
            };

            var sorted = KbVersionService.SortChangedObjects(records);

            Assert.Equal("Account", sorted[0].Name);
            Assert.Equal("Procedure", sorted[1].Type);
            Assert.Equal("00000000-0000-0000-0000-00000000000a", sorted[2].IdentityValue);
            Assert.Equal("00000000-0000-0000-0000-00000000000b", sorted[3].IdentityValue);
        }

        [Fact]
        public void Benchmark_MultiPageChangedObjects_ScansOnceAndProjectsOnlyPageLimit()
        {
            const int totalRecords = 5000;
            const int pageLimit = 200;
            const int totalPages = totalRecords / pageLimit;

            DateTime now = new DateTime(2026, 9, 21, 12, 0, 0, DateTimeKind.Utc);
            var cache = new KbVersionService.ChangedObjectsSnapshotCache(
                KbVersionService.DeltaCacheMaxEntries,
                KbVersionService.DeltaCacheTtl,
                () => now);
            var key = MakeKey();
            var index = new SearchIndex { LastUpdated = now, GraphRevision = 42 };
            var stamp = KbVersionService.IndexStamp.FromIndex(index);

            // Synthetic unsorted changed records.
            var synthetic = new KbVersionService.ChangedObjectRecord[totalRecords];
            for (int i = 0; i < totalRecords; i++)
            {
                int reverse = totalRecords - 1 - i;
                synthetic[i] = new KbVersionService.ChangedObjectRecord(
                    changeType: (i % 3 == 0) ? "NEW" : "CHANGED",
                    name: "Obj_" + reverse.ToString("D5"),
                    type: (i % 2 == 0) ? "Procedure" : "WebPanel",
                    lastUpdate: "2026-09-21T12:00:00.0000000Z",
                    identity: "guid:" + new Guid(reverse, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1).ToString("D"),
                    parentPath: "Root Module/Domain_" + (i % 20));
            }

            int fullModelScans = 0;
            var sw = Stopwatch.StartNew();
            int totalProjectedAcrossAllPages = 0;

            for (int pageIndex = 0; pageIndex < totalPages; pageIndex++)
            {
                int offset = pageIndex * pageLimit;
                int scansBeforePage = fullModelScans;
                int projectedThisPage = 0;

                var snapshot = cache.GetOrAdd(key, stamp, () =>
                {
                    fullModelScans++;
                    return new KbVersionService.ChangedObjectsSnapshot(
                        KbVersionService.SortChangedObjects(synthetic),
                        metadataExcluded: 0,
                        baselineSource: "sdk:KBVersion.Model");
                });

                JObject pageResult = KbVersionService.BuildChangedObjectsPageResult(
                    "v1.0",
                    snapshot,
                    offset,
                    pageLimit,
                    _ => projectedThisPage++);

                totalProjectedAcrossAllPages += projectedThisPage;

                if (pageIndex == 0)
                    Assert.Equal(1, fullModelScans - scansBeforePage);
                else
                    Assert.Equal(0, fullModelScans - scansBeforePage);

                Assert.Equal(pageLimit, projectedThisPage);
                Assert.Equal(pageLimit, pageResult["returned"]?.ToObject<int>());
                Assert.Equal(totalRecords, pageResult["total"]?.ToObject<int>());
                Assert.Equal(pageIndex < totalPages - 1, pageResult["hasMore"]?.ToObject<bool>());
            }

            sw.Stop();
            Assert.Equal(1, fullModelScans);
            Assert.Equal(totalRecords, totalProjectedAcrossAllPages);
            _output?.WriteLine(
                "Multi-page changed_objects benchmark: {0} records across {1} pages -> {2} full scan(s), {3} total JObject projections in {4} ms.",
                totalRecords,
                totalPages,
                fullModelScans,
                totalProjectedAcrossAllPages,
                sw.ElapsedMilliseconds);
        }
    }
}
