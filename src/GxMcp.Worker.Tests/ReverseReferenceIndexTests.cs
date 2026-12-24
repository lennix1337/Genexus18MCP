using System;
using System.Collections.Generic;
using System.Linq;
using GxMcp.Worker.Models;
using GxMcp.Worker.Services;
using Newtonsoft.Json.Linq;
using Xunit;

namespace GxMcp.Worker.Tests
{
    public class ReverseReferenceIndexTests
    {
        private static List<SearchIndex.IndexEntry> CreateParityFixture()
        {
            var t0 = new DateTime(2026, 11, 1, 10, 0, 0, DateTimeKind.Utc);
            return new List<SearchIndex.IndexEntry>
            {
                // Multi-type name collision: Attribute:CustomerId and Domain:CustomerId both carry CalledBy consumers.
                new SearchIndex.IndexEntry
                {
                    Guid = "g-attr-custid",
                    Name = "CustomerId",
                    Type = "Attribute",
                    BusinessDomain = "Core",
                    Parent = "Core",
                    ParentPath = "Root Module/Core",
                    Path = "Root Module/Core/CustomerId",
                    CalledBy = new List<string> { "CallerViaAttrCalledBy", "SharedNameConsumer" },
                    LastUpdate = t0.AddHours(1)
                },
                new SearchIndex.IndexEntry
                {
                    Guid = "g-dom-custid",
                    Name = "CustomerId",
                    Type = "Domain",
                    BusinessDomain = "Core",
                    Parent = "Core",
                    ParentPath = "Root Module/Core",
                    Path = "Root Module/Core/CustomerId",
                    CalledBy = new List<string> { "CallerViaDomCalledBy" },
                    LastUpdate = t0.AddHours(2)
                },
                // Table target
                new SearchIndex.IndexEntry
                {
                    Guid = "g-tbl-cust",
                    Name = "Customer",
                    Type = "Table",
                    RootTable = "Customer",
                    BusinessDomain = "Sales",
                    Parent = "Sales",
                    ParentPath = "Root Module/Sales",
                    Path = "Root Module/Sales/Customer",
                    CalledBy = new List<string> { "CallerViaCalledByOnly" },
                    LastUpdate = t0.AddHours(3)
                },
                // Matches Customer via RootTable
                new SearchIndex.IndexEntry
                {
                    Guid = "g-trn-cust",
                    Name = "CustomerTrn",
                    Type = "Transaction",
                    Description = "Customer master transaction",
                    RootTable = "Customer",
                    BusinessDomain = "Sales",
                    Parent = "Sales",
                    ParentPath = "Root Module/Sales",
                    Path = "Root Module/Sales/CustomerTrn",
                    LastUpdate = t0.AddHours(4)
                },
                // Matches Customer via Tables (case-insensitive)
                new SearchIndex.IndexEntry
                {
                    Guid = "g-prc-tables",
                    Name = "BillingReport",
                    Type = "Procedure",
                    Description = "Generates customer billing summary",
                    Tables = new List<string> { "customer", "Invoice" },
                    BusinessDomain = "Billing",
                    Parent = "Billing",
                    ParentPath = "Root Module/Billing",
                    Path = "Root Module/Billing/BillingReport",
                    LastUpdate = t0.AddHours(5)
                },
                // Matches Customer via Calls and CustomerId via Tables
                new SearchIndex.IndexEntry
                {
                    Guid = "g-wp-calls",
                    Name = "CustomerPortal",
                    Type = "WebPanel",
                    Description = "Customer portal screen",
                    Calls = new List<string> { "CUSTOMER", "HelperProc" },
                    Tables = new List<string> { "CustomerId" },
                    BusinessDomain = "Sales",
                    Parent = "UI",
                    ParentPath = "Root Module/Sales/UI",
                    Path = "Root Module/Sales/UI/CustomerPortal",
                    LastUpdate = t0.AddHours(6)
                },
                // Matches Customer via CalledBy ONLY (no Calls/Tables/RootTable pointing to Customer)
                new SearchIndex.IndexEntry
                {
                    Guid = "g-prc-calledby",
                    Name = "CallerViaCalledByOnly",
                    Type = "Procedure",
                    Description = "Legacy customer consumer",
                    BusinessDomain = "Billing",
                    Parent = "Billing",
                    ParentPath = "Root Module/Billing",
                    Path = "Root Module/Billing/CallerViaCalledByOnly",
                    LastUpdate = t0.AddHours(7)
                },
                // Multi-type consumer matching Attribute:CustomerId CalledBy
                new SearchIndex.IndexEntry
                {
                    Guid = "g-prc-attr-consumer",
                    Name = "CallerViaAttrCalledBy",
                    Type = "Procedure",
                    BusinessDomain = "Core",
                    Parent = "Core",
                    ParentPath = "Root Module/Core",
                    Path = "Root Module/Core/CallerViaAttrCalledBy",
                    LastUpdate = t0.AddHours(8)
                },
                // Multi-type consumer matching Domain:CustomerId CalledBy
                new SearchIndex.IndexEntry
                {
                    Guid = "g-wp-dom-consumer",
                    Name = "CallerViaDomCalledBy",
                    Type = "WebPanel",
                    BusinessDomain = "Core",
                    Parent = "Core",
                    ParentPath = "Root Module/Core",
                    Path = "Root Module/Core/CallerViaDomCalledBy",
                    LastUpdate = t0.AddHours(9)
                },
                // Two entries sharing the same bare consumer name across types
                new SearchIndex.IndexEntry
                {
                    Guid = "g-shared-prc",
                    Name = "SharedNameConsumer",
                    Type = "Procedure",
                    BusinessDomain = "Sales",
                    Parent = "Sales",
                    ParentPath = "Root Module/Sales",
                    Path = "Root Module/Sales/SharedNameConsumer",
                    LastUpdate = t0.AddHours(10)
                },
                new SearchIndex.IndexEntry
                {
                    Guid = "g-shared-wp",
                    Name = "SharedNameConsumer",
                    Type = "WebPanel",
                    BusinessDomain = "Sales",
                    Parent = "Sales",
                    ParentPath = "Root Module/Sales",
                    Path = "Root Module/Sales/SharedNameConsumer",
                    LastUpdate = t0.AddHours(11)
                },
                // Unrelated object that references an external/missing target
                new SearchIndex.IndexEntry
                {
                    Guid = "g-ext-caller",
                    Name = "ExternalCaller",
                    Type = "Procedure",
                    Calls = new List<string> { "UnindexedExternalTarget" },
                    BusinessDomain = "Integration",
                    Parent = "Integration",
                    ParentPath = "Root Module/Integration",
                    Path = "Root Module/Integration/ExternalCaller",
                    LastUpdate = t0.AddHours(12)
                }
            };
        }

        private static IndexCacheService BuildIndexedCache(IEnumerable<SearchIndex.IndexEntry> entries)
        {
            var cache = new IndexCacheService();
            cache.ReplaceAll(entries);
            cache.MarkIndexComplete(cache.GetIndex().Objects.Count);
            return cache;
        }

        private static IndexCacheService BuildFullScanCache(IEnumerable<SearchIndex.IndexEntry> entries)
        {
            var cache = new IndexCacheService();
            cache.LoadFromEntries(entries);
            return cache;
        }

        private static JObject RunSearch(
            IndexCacheService cache,
            string query,
            string typeFilter = null,
            string domainFilter = null,
            int limit = 50,
            string sort = null,
            DateTime since = default(DateTime),
            DateTime modifiedBefore = default(DateTime),
            string cursor = null)
        {
            SearchService.ResetQueryCacheForTest();
            var svc = new SearchService(cache);
            return JObject.Parse(svc.Search(
                query,
                typeFilter: typeFilter,
                domainFilter: domainFilter,
                limit: limit,
                sort: sort,
                since: since,
                modifiedBefore: modifiedBefore,
                cursor: cursor));
        }

        private static string[] ResultKeys(JObject response)
        {
            var arr = Assert.IsType<JArray>(response["results"]);
            return arr.Select(r => $"{r["type"]}:{r["name"]}").ToArray();
        }

        [Fact]
        public void Search_UsedBy_ParityAcrossAllSourcesAndFilterCombinations()
        {
            var indexed = BuildIndexedCache(CreateParityFixture());
            var fullScan = BuildFullScanCache(CreateParityFixture());
            Assert.NotNull(indexed.GetIndex().ReferencedByIndex);
            Assert.Null(fullScan.GetIndex().ReferencedByIndex);

            var t0 = new DateTime(2026, 11, 1, 10, 0, 0, DateTimeKind.Utc);
            var cases = new (string Query, string Type, string Domain, string Sort, DateTime Since, DateTime Before)[]
            {
                ("usedby:Customer", null, null, null, default, default),
                ("usedby:CUSTOMER", null, null, null, default, default),
                ("usedby:CustomerId", null, null, null, default, default),
                ("usedby:UnindexedExternalTarget", null, null, null, default, default),
                ("usedby:DoesNotExist", null, null, null, default, default),
                ("usedby:Customer type:Procedure", null, null, null, default, default),
                ("usedby:Customer", "prc", null, null, default, default),
                ("usedby:Customer domain:Billing", null, null, null, default, default),
                ("usedby:Customer", "Procedure", "Billing", null, default, default),
                ("usedby:Customer parent:Billing", null, null, null, default, default),
                ("usedby:Customer parentPath:\"Root Module/Sales/UI\"", null, null, null, default, default),
                ("usedby:Customer name:BillingReport", null, null, null, default, default),
                ("usedby:Customer billing", null, null, null, default, default),
                ("usedby:Customer", null, null, "lastUpdate", t0.AddHours(4), t0.AddHours(7)),
                ("usedby:CustomerId", null, null, "lastUpdate", default, default),
            };

            foreach (var tc in cases)
            {
                var idxRes = RunSearch(indexed, tc.Query, tc.Type, tc.Domain, 50, tc.Sort, tc.Since, tc.Before);
                var fullRes = RunSearch(fullScan, tc.Query, tc.Type, tc.Domain, 50, tc.Sort, tc.Since, tc.Before);

                Assert.Equal((int)fullRes["total"], (int)idxRes["total"]);
                Assert.Equal((int)fullRes["count"], (int)idxRes["count"]);
                if (!string.IsNullOrEmpty(tc.Sort))
                {
                    Assert.Equal(ResultKeys(fullRes), ResultKeys(idxRes));
                }
                else
                {
                    Assert.Equal(
                        ResultKeys(fullRes).OrderBy(x => x, StringComparer.OrdinalIgnoreCase),
                        ResultKeys(idxRes).OrderBy(x => x, StringComparer.OrdinalIgnoreCase));
                }
            }

            // Explicit sanity checks on multi-type collision and all four sources
            var customerKeys = ResultKeys(RunSearch(indexed, "usedby:Customer"));
            Assert.Contains("Table:Customer", customerKeys);            // RootTable
            Assert.Contains("Transaction:CustomerTrn", customerKeys);   // RootTable
            Assert.Contains("Procedure:BillingReport", customerKeys);   // Tables
            Assert.Contains("WebPanel:CustomerPortal", customerKeys);   // Calls
            Assert.Contains("Procedure:CallerViaCalledByOnly", customerKeys); // CalledBy

            var custIdKeys = ResultKeys(RunSearch(indexed, "usedby:CustomerId"));
            Assert.Contains("Procedure:CallerViaAttrCalledBy", custIdKeys); // Attribute:CustomerId CalledBy
            Assert.Contains("WebPanel:CallerViaDomCalledBy", custIdKeys);   // Domain:CustomerId CalledBy
            Assert.Contains("Procedure:SharedNameConsumer", custIdKeys);    // Shared consumer name (Procedure)
            Assert.Contains("WebPanel:SharedNameConsumer", custIdKeys);     // Shared consumer name (WebPanel)
            Assert.Contains("WebPanel:CustomerPortal", custIdKeys);         // Tables
        }

        [Fact]
        public void Search_UsedBy_WithSortAndCursorPagination_MatchesFullScan()
        {
            var indexed = BuildIndexedCache(CreateParityFixture());
            var fullScan = BuildFullScanCache(CreateParityFixture());

            var idxPage1 = RunSearch(indexed, "usedby:Customer", limit: 2, sort: "lastUpdate");
            var fullPage1 = RunSearch(fullScan, "usedby:Customer", limit: 2, sort: "lastUpdate");

            Assert.Equal((int)fullPage1["total"], (int)idxPage1["total"]);
            Assert.Equal(ResultKeys(fullPage1), ResultKeys(idxPage1));
            Assert.Equal(fullPage1["nextCursor"]?.ToString(), idxPage1["nextCursor"]?.ToString());

            string cursor = idxPage1["nextCursor"]?.ToString();
            Assert.False(string.IsNullOrEmpty(cursor));

            var idxPage2 = RunSearch(indexed, "usedby:Customer", limit: 2, sort: "lastUpdate", cursor: cursor);
            var fullPage2 = RunSearch(fullScan, "usedby:Customer", limit: 2, sort: "lastUpdate", cursor: cursor);

            Assert.Equal((int)fullPage2["total"], (int)idxPage2["total"]);
            Assert.Equal(ResultKeys(fullPage2), ResultKeys(idxPage2));
        }

        [Fact]
        public void ReferencedByIndex_NotSerializedToJson()
        {
            var cache = BuildIndexedCache(CreateParityFixture());
            var idx = cache.GetIndex();
            Assert.NotNull(idx.ReferencedByIndex);

            string json = idx.ToJson();
            Assert.DoesNotContain("ReferencedByIndex", json, StringComparison.Ordinal);

            var deserialized = SearchIndex.FromJson(json);
            Assert.Null(deserialized.ReferencedByIndex);
            Assert.Null(deserialized.FindReferencedBy("Customer"));
        }

        [Fact]
        public void ReferencedByIndex_TracksCreateReplaceRenameAndDeleteWithoutStaleKeys()
        {
            var cache = new IndexCacheService();
            var procGuid = Guid.NewGuid().ToString();
            var trnGuid = Guid.NewGuid().ToString();

            // 1. Creation via AddOrUpdateBatch
            cache.AddOrUpdateBatch(new[]
            {
                new SearchIndex.IndexEntry
                {
                    Guid = procGuid,
                    Name = "OrderProc",
                    Type = "Procedure",
                    Calls = new List<string> { "OldCallee" },
                    Tables = new List<string> { "OldTable" },
                    ParentPath = "Root Module/Sales"
                },
                new SearchIndex.IndexEntry
                {
                    Guid = trnGuid,
                    Name = "OrderTrn",
                    Type = "Transaction",
                    RootTable = "OrderHeader",
                    ParentPath = "Root Module/Sales"
                }
            });
            cache.MarkIndexComplete(2);

            Assert.Contains("Procedure:OrderProc", ResultKeys(RunSearch(cache, "usedby:OldCallee")));
            Assert.Contains("Procedure:OrderProc", ResultKeys(RunSearch(cache, "usedby:OldTable")));
            Assert.Contains("Transaction:OrderTrn", ResultKeys(RunSearch(cache, "usedby:OrderHeader")));

            // 2. Replacement via AddOrUpdateBatch with changed RootTable/Calls/Tables
            cache.AddOrUpdateBatch(new[]
            {
                new SearchIndex.IndexEntry
                {
                    Guid = procGuid,
                    Name = "OrderProc",
                    Type = "Procedure",
                    Calls = new List<string> { "NewCallee" },
                    Tables = new List<string> { "NewTable" },
                    ParentPath = "Root Module/Sales"
                },
                new SearchIndex.IndexEntry
                {
                    Guid = trnGuid,
                    Name = "OrderTrn",
                    Type = "Transaction",
                    RootTable = "OrderHeaderV2",
                    ParentPath = "Root Module/Sales"
                }
            });

            var idx = cache.GetIndex();
            Assert.DoesNotContain("Procedure:OrderProc", idx.ReferencedByIndex["OldCallee"]);
            Assert.DoesNotContain("Procedure:OrderProc", idx.ReferencedByIndex["OldTable"]);
            Assert.DoesNotContain("Transaction:OrderTrn", idx.ReferencedByIndex["OrderHeader"]);
            Assert.Contains("Procedure:OrderProc", idx.ReferencedByIndex["NewCallee"]);
            Assert.Contains("Procedure:OrderProc", idx.ReferencedByIndex["NewTable"]);
            Assert.Contains("Transaction:OrderTrn", idx.ReferencedByIndex["OrderHeaderV2"]);

            Assert.Empty(ResultKeys(RunSearch(cache, "usedby:OldCallee")));
            Assert.Empty(ResultKeys(RunSearch(cache, "usedby:OldTable")));
            Assert.Empty(ResultKeys(RunSearch(cache, "usedby:OrderHeader")));
            Assert.Equal(new[] { "Procedure:OrderProc" }, ResultKeys(RunSearch(cache, "usedby:NewCallee")));
            Assert.Equal(new[] { "Procedure:OrderProc" }, ResultKeys(RunSearch(cache, "usedby:NewTable")));
            Assert.Equal(new[] { "Transaction:OrderTrn" }, ResultKeys(RunSearch(cache, "usedby:OrderHeaderV2")));

            // 3. Rename collapse (same Guid, new Name/storage key)
            cache.AddOrUpdateBatch(new[]
            {
                new SearchIndex.IndexEntry
                {
                    Guid = procGuid,
                    Name = "OrderProcRenamed",
                    Type = "Procedure",
                    Calls = new List<string> { "RenamedCallee" },
                    Tables = new List<string> { "NewTable" },
                    ParentPath = "Root Module/Sales"
                }
            });

            Assert.False(idx.Objects.ContainsKey("Procedure:OrderProc"));
            Assert.DoesNotContain("Procedure:OrderProc", idx.ReferencedByIndex["NewCallee"]);
            Assert.DoesNotContain("Procedure:OrderProc", idx.ReferencedByIndex["NewTable"]);
            Assert.Contains("Procedure:OrderProcRenamed", idx.ReferencedByIndex["RenamedCallee"]);
            Assert.Contains("Procedure:OrderProcRenamed", idx.ReferencedByIndex["NewTable"]);
            Assert.Empty(ResultKeys(RunSearch(cache, "usedby:NewCallee")));
            Assert.Equal(new[] { "Procedure:OrderProcRenamed" }, ResultKeys(RunSearch(cache, "usedby:RenamedCallee")));
            Assert.Equal(new[] { "Procedure:OrderProcRenamed" }, ResultKeys(RunSearch(cache, "usedby:NewTable")));

            // 4. Deletion via RemoveEntryByGuid and RemoveEntry
            cache.RemoveEntryByGuid(procGuid);
            Assert.DoesNotContain("Procedure:OrderProcRenamed", idx.ReferencedByIndex["RenamedCallee"]);
            Assert.DoesNotContain("Procedure:OrderProcRenamed", idx.ReferencedByIndex["NewTable"]);
            Assert.Empty(ResultKeys(RunSearch(cache, "usedby:RenamedCallee")));

            cache.RemoveEntry("Transaction", "OrderTrn");
            Assert.DoesNotContain("Transaction:OrderTrn", idx.ReferencedByIndex["OrderHeaderV2"]);
            Assert.Empty(ResultKeys(RunSearch(cache, "usedby:OrderHeaderV2")));
        }

        [Fact]
        public void ApplyEdgeSnapshot_And_RunTextualCallScan_UpdateReferencedByIndex()
        {
            var cache = new IndexCacheService();
            var caller = new SearchIndex.IndexEntry { Guid = "g-caller", Name = "CallerProc", Type = "Procedure" };
            var callee = new SearchIndex.IndexEntry { Guid = "g-callee", Name = "TargetProc", Type = "Procedure" };
            var textCallee = new SearchIndex.IndexEntry { Guid = "g-text", Name = "TextTargetProc", Type = "Procedure" };
            var table = new SearchIndex.IndexEntry { Guid = "g-table", Name = "TargetTable", Type = "Table" };

            cache.ReplaceAll(new[] { caller, callee, textCallee, table });
            cache.MarkIndexComplete(4);
            var idx = cache.GetIndex();

            // ApplyEdgeSnapshot adds both Table/Attribute and Procedure references
            var snapshot = new IndexCacheService.EdgeSdkSnapshot();
            snapshot.References.Add(new IndexCacheService.EdgeReference
            {
                TargetName = "TargetTable",
                TargetType = "Table",
                TargetGuid = "g-table"
            });
            snapshot.References.Add(new IndexCacheService.EdgeReference
            {
                TargetName = "TargetProc",
                TargetType = "Procedure",
                TargetGuid = "g-callee"
            });
            cache.ApplyEdgeSnapshot(snapshot, caller, idx);

            Assert.Contains("Procedure:CallerProc", idx.ReferencedByIndex["TargetTable"]);
            Assert.Contains("Procedure:CallerProc", idx.ReferencedByIndex["TargetProc"]);
            Assert.Equal(new[] { "Procedure:CallerProc" }, ResultKeys(RunSearch(cache, "usedby:TargetTable")));
            Assert.Equal(new[] { "Procedure:CallerProc" }, ResultKeys(RunSearch(cache, "usedby:TargetProc")));

            // RunTextualCallScan adds call edges discovered from source text
            bool changed = cache.RunTextualCallScan(caller, idx, () => new[] { "Event Start\n  TextTargetProc.Call(&x)\nEndEvent" });
            Assert.True(changed);
            Assert.Contains("Procedure:CallerProc", idx.ReferencedByIndex["TextTargetProc"]);
            Assert.Equal(new[] { "Procedure:CallerProc" }, ResultKeys(RunSearch(cache, "usedby:TextTargetProc")));
        }

        [Fact]
        public void Search_UsedBy_WithReferencedByIndex_AvoidsFullScanAndSkipsPlinqBelowThreshold()
        {
            const int totalObjects = 3000; // Above SearchService.ParallelScanThreshold (2048)
            var entries = new List<SearchIndex.IndexEntry>(totalObjects);
            entries.Add(new SearchIndex.IndexEntry
            {
                Guid = "g-hot-target",
                Name = "HotTargetTable",
                Type = "Table",
                RootTable = "HotTargetTable"
            });

            for (int i = 1; i < totalObjects; i++)
            {
                var entry = new SearchIndex.IndexEntry
                {
                    Guid = new Guid(i + 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 9).ToString(),
                    Name = $"Obj{i:D5}",
                    Type = i % 2 == 0 ? "Procedure" : "WebPanel"
                };
                if (i <= 5)
                {
                    entry.Tables = new List<string> { "HotTargetTable" };
                }
                else
                {
                    entry.Calls = new List<string> { "OtherProc" + (i % 50) };
                }
                entries.Add(entry);
            }

            var indexedCache = BuildIndexedCache(entries);
            var fullScanCache = BuildFullScanCache(entries);

            SearchService.ResetQueryCacheForTest();
            var indexedSvc = new SearchService(indexedCache);
            var indexedJson = JObject.Parse(indexedSvc.Search("usedby:HotTargetTable", limit: 50));

            Assert.False(indexedSvc.LastSearchUsedFullScan);
            Assert.False(indexedSvc.LastSearchUsedParallelScan);
            Assert.Equal(6, indexedSvc.LastSearchCandidateCount); // Table itself (RootTable) + 5 referencing objects
            Assert.Equal(6, (int)indexedJson["total"]);

            SearchService.ResetQueryCacheForTest();
            var fullScanSvc = new SearchService(fullScanCache);
            var fullScanJson = JObject.Parse(fullScanSvc.Search("usedby:HotTargetTable", limit: 50));

            Assert.True(fullScanSvc.LastSearchUsedFullScan);
            Assert.True(fullScanSvc.LastSearchUsedParallelScan);
            Assert.Equal(totalObjects, fullScanSvc.LastSearchCandidateCount);
            Assert.Equal(
                ResultKeys(fullScanJson).OrderBy(x => x, StringComparer.OrdinalIgnoreCase),
                ResultKeys(indexedJson).OrderBy(x => x, StringComparer.OrdinalIgnoreCase));
        }
    }
}
