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
    public class SearchAndListHotPathTests
    {
        private readonly ITestOutputHelper _output;

        public SearchAndListHotPathTests(ITestOutputHelper output)
        {
            _output = output;
        }

        private static IndexCacheService BuildRealisticKb(int count)
        {
            var entries = new List<SearchIndex.IndexEntry>(count);
            var types = new[] { "Procedure", "Transaction", "WebPanel", "SDT", "Attribute", "Folder", "Module", "Index" };
            for (int i = 0; i < count; i++)
            {
                string type = types[i % types.Length];
                entries.Add(new SearchIndex.IndexEntry
                {
                    Name = $"CustomerBillingObj{i:D5}",
                    Type = type,
                    Description = "Handles customer billing and invoice totals for account " + (i % 100),
                    Keywords = new List<string> { "customer", "billing", "invoice" },
                    BusinessDomain = i % 3 == 0 ? "Billing" : "Core",
                    Parent = "Billing",
                    ParentPath = "Root Module/Billing",
                    Path = $"Root Module/Billing/CustomerBillingObj{i:D5}",
                    Guid = new Guid(i + 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2).ToString(),
                    LastUpdate = new DateTime(2026, 11, 20, 0, 0, 0, DateTimeKind.Utc).AddSeconds(-i)
                });
            }

            var cache = new IndexCacheService();
            cache.ReplaceAll(entries);
            cache.MarkIndexComplete(entries.Count);
            return cache;
        }

        [Fact]
        public void Benchmark_SearchListAndVector_HotPaths()
        {
            var cache = BuildRealisticKb(15000);
            var searchSvc = new SearchService(cache);
            var listSvc = new ListService(cache);
            var vectorSvc = new VectorService();

            int searchIters = int.TryParse(Environment.GetEnvironmentVariable("GXMCP_BENCH_ITERS"), out int envIters) && envIters > 0
                ? envIters
                : 5;
            int vectorIters = searchIters * 500;

            // Warmup
            SearchService.ResetQueryCacheForTest();
            ListService.InvalidateCache();
            _ = searchSvc.Search("customer billing warm", limit: 50);
            _ = searchSvc.Search("customer billing warm", typeFilter: "Procedure", limit: 50);
            _ = listSvc.ListObjects(null, limit: 50, offset: 0, invokerNameFilter: "Obj001");
            _ = vectorSvc.ComputeEmbedding("CustomerInvoiceProc Handles customer billing and invoice totals");

            GC.Collect();
            GC.WaitForPendingFinalizers();
            GC.Collect();
            int g0Full = GC.CollectionCount(0);
            var sw = Stopwatch.StartNew();
            for (int i = 0; i < searchIters; i++)
            {
                _ = searchSvc.Search("customer billing q" + i, limit: 50);
            }
            sw.Stop();
            double msFullQuery = sw.Elapsed.TotalMilliseconds / searchIters;
            g0Full = GC.CollectionCount(0) - g0Full;

            GC.Collect();
            GC.WaitForPendingFinalizers();
            GC.Collect();
            int g0Typed = GC.CollectionCount(0);
            sw.Restart();
            for (int i = 0; i < searchIters; i++)
            {
                _ = searchSvc.Search("customer billing t" + i, typeFilter: "Procedure", limit: 50);
            }
            sw.Stop();
            double msTypedQuery = sw.Elapsed.TotalMilliseconds / searchIters;
            g0Typed = GC.CollectionCount(0) - g0Typed;

            GC.Collect();
            GC.WaitForPendingFinalizers();
            GC.Collect();
            int g0List = GC.CollectionCount(0);
            sw.Restart();
            for (int i = 0; i < searchIters; i++)
            {
                _ = listSvc.ListObjects(null, limit: 50, offset: 0, invokerNameFilter: "Obj00" + (i % 100));
            }
            sw.Stop();
            double msList = sw.Elapsed.TotalMilliseconds / searchIters;
            g0List = GC.CollectionCount(0) - g0List;

            GC.Collect();
            GC.WaitForPendingFinalizers();
            GC.Collect();
            int g0Vec = GC.CollectionCount(0);
            sw.Restart();
            for (int i = 0; i < vectorIters; i++)
            {
                _ = vectorSvc.ComputeEmbedding("CustomerInvoiceProc Handles customer billing and invoice totals for region account");
            }
            sw.Stop();
            double usVec = (sw.Elapsed.TotalMilliseconds * 1000.0) / vectorIters;
            g0Vec = GC.CollectionCount(0) - g0Vec;

            string report = $@"
=== SEARCH_LIST_VECTOR_HOTPATH_BENCHMARK (15,000 objs, iters={searchIters}, vecIters={vectorIters}) ===
  Search_FullScan_15k     : {msFullQuery:F2} ms/op (Gen0={g0Full})
  Search_TypeFilter_15k   : {msTypedQuery:F2} ms/op (Gen0={g0Typed})
  ListObjects_FullScan_15k: {msList:F2} ms/op (Gen0={g0List})
  Vector_ComputeEmbedding : {usVec:F2} us/op (Gen0={g0Vec})
=========================================================================================================";
            _output.WriteLine(report);
            Console.WriteLine(report);
        }

        [Fact]
        public void Search_NoiseTypesExcludedByDefaultAndIncludedWhenExplicitlyFiltered()
        {
            var entries = new List<SearchIndex.IndexEntry>
            {
                new SearchIndex.IndexEntry { Name = "Billing", Type = "Folder", Description = "Billing folder", Guid = "g1" },
                new SearchIndex.IndexEntry { Name = "Billing", Type = "Module", Description = "Billing module", Guid = "g2" },
                new SearchIndex.IndexEntry { Name = "Billing", Type = "Index", Description = "Billing index", Guid = "g3" },
                new SearchIndex.IndexEntry { Name = "Billing", Type = "Procedure", Description = "Billing proc", Guid = "g4" }
            };
            var cache = new IndexCacheService();
            cache.ReplaceAll(entries);
            cache.MarkIndexComplete(entries.Count);
            var svc = new SearchService(cache);
            SearchService.ResetQueryCacheForTest();

            var defaultRes = JObject.Parse(svc.Search("Billing", limit: 20));
            var defaultResults = Assert.IsType<JArray>(defaultRes["results"]);
            Assert.Single(defaultResults);
            Assert.Equal("Procedure", defaultResults[0]["type"]?.ToString());

            var folderRes = JObject.Parse(svc.Search("Billing", typeFilter: "Folder", limit: 20));
            var folderResults = Assert.IsType<JArray>(folderRes["results"]);
            Assert.Single(folderResults);
            Assert.Equal("Folder", folderResults[0]["type"]?.ToString());
        }

        [Fact]
        public void VectorService_ComputeEmbedding_PreservesFourFoldSymmetryAndUnitNorm()
        {
            var svc = new VectorService();
            float[] emb = svc.ComputeEmbedding("CustomerInvoiceProc Handles customer billing and invoice totals");
            Assert.Equal(128, emb.Length);
            double normSq = 0;
            for (int i = 0; i < 128; i++) normSq += emb[i] * emb[i];
            Assert.InRange(Math.Sqrt(normSq), 0.9999, 1.0001);
            for (int i = 0; i < 32; i++)
            {
                Assert.Equal(emb[i], emb[i + 32]);
                Assert.Equal(emb[i], emb[i + 64]);
                Assert.Equal(emb[i], emb[i + 96]);
            }
            Assert.Equal(1.0f, svc.CosineSimilarity(emb, emb), precision: 4);
        }

        [Fact]
        public void Search_DoesNotMaterializeEmptyListsOnScannedEntries()
        {
            var entry = new SearchIndex.IndexEntry
            {
                Name = "CleanEntryProc",
                Type = "Procedure",
                Description = "Billing helper",
                Guid = "g-clean"
            };
            entry.TrimEmptyLists();
            Assert.Null(entry.TagsOrNull);
            Assert.Null(entry.TablesOrNull);
            Assert.Null(entry.CallsOrNull);
            Assert.Null(entry.KeywordsOrNull);

            var cache = new IndexCacheService();
            cache.ReplaceAll(new List<SearchIndex.IndexEntry> { entry });
            cache.MarkIndexComplete(1);
            var svc = new SearchService(cache);
            SearchService.ResetQueryCacheForTest();

            var res = JObject.Parse(svc.Search("billing", limit: 10));
            Assert.Equal(1, (int)res["count"]);
            Assert.Null(entry.TagsOrNull);
            Assert.Null(entry.TablesOrNull);
            Assert.Null(entry.CallsOrNull);
            Assert.Null(entry.KeywordsOrNull);
        }

        [Theory]
        [InlineData("CustomerBillingObj001", "obj001", 0)]
        [InlineData("CustomerBillingObj001", "OBJ001", 1)]
        [InlineData("CustomerBillingObj001", "customer", 0)]
        [InlineData("CustomerBillingObj001", "customer", 1)]
        [InlineData("Faturamento_Ação_Cliente", "ação", 0)]
        [InlineData("Faturamento_Ação_Cliente", "cliente", 0)]
        [InlineData("ÁrvoreDeClientes", "decli", 0)]
        [InlineData("Short", "LongerNeedle", 0)]
        [InlineData("Exact", "EXACT", 0)]
        [InlineData("Kelvin_\u212A_Test", "k", 0)]
        public void ContainsAndStartsWithFast_MatchOrdinalIgnoreCaseExactly(string haystack, string needle, int startIndex)
        {
            bool isAscii = IndexEntryFilterBuilder.TryPrepareLowerAscii(needle, out string prepared);
            bool expectedContains = haystack.IndexOf(needle, startIndex, StringComparison.OrdinalIgnoreCase) >= 0;
            bool actualContains = IndexEntryFilterBuilder.ContainsIgnoreCaseFast(haystack, startIndex, prepared, isAscii);
            Assert.Equal(expectedContains, actualContains);

            if (startIndex == 0)
            {
                bool expectedStarts = haystack.StartsWith(needle, StringComparison.OrdinalIgnoreCase);
                bool actualStarts = IndexEntryFilterBuilder.StartsWithIgnoreCaseFast(haystack, prepared, isAscii);
                Assert.Equal(expectedStarts, actualStarts);
            }
        }

        [Fact]
        public void EnumerateObjects_UsesSnapshot_DoesNotMixConcurrentAddOrUpdateBatch()
        {
            var entries = new List<SearchIndex.IndexEntry>(100);
            for (int i = 0; i < 100; i++)
            {
                entries.Add(new SearchIndex.IndexEntry
                {
                    Guid = new Guid(i + 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 5).ToString(),
                    Name = $"InitialObj{i:D3}",
                    Type = "Procedure"
                });
            }

            var cache = new IndexCacheService();
            cache.ReplaceAll(entries);
            cache.MarkIndexComplete(entries.Count);

            using var enumerator = cache.GetIndex().EnumerateObjects().GetEnumerator();
            Assert.True(enumerator.MoveNext());
            var observed = new List<string> { enumerator.Current.Name };

            var added = new List<SearchIndex.IndexEntry>(50);
            for (int i = 0; i < 50; i++)
            {
                added.Add(new SearchIndex.IndexEntry
                {
                    Guid = new Guid(1000 + i, 0, 0, 0, 0, 0, 0, 0, 0, 0, 5).ToString(),
                    Name = $"AddedDuringEnum{i:D3}",
                    Type = "Procedure"
                });
            }
            cache.AddOrUpdateBatch(added);

            while (enumerator.MoveNext())
            {
                observed.Add(enumerator.Current.Name);
            }

            Assert.Equal(100, observed.Count);
            Assert.DoesNotContain(observed, name => name.StartsWith("AddedDuringEnum", StringComparison.Ordinal));
        }

        private static List<SearchIndex.IndexEntry> BuildRealisticKbEntriesWithEdges(int count, int hotTargetCount)
        {
            var entries = new List<SearchIndex.IndexEntry>(count);
            var types = new[] { "Procedure", "Transaction", "WebPanel", "SDT", "Attribute", "Table" };

            // Seed hot targets that will be queried with `usedby:`
            for (int t = 0; t < hotTargetCount; t++)
            {
                entries.Add(new SearchIndex.IndexEntry
                {
                    Name = $"HotTarget{t:D3}",
                    Type = t % 2 == 0 ? "Table" : "Procedure",
                    RootTable = t % 2 == 0 ? $"HotTarget{t:D3}" : null,
                    CalledBy = new List<string> { $"CustomerBillingObj{t + hotTargetCount:D5}" },
                    BusinessDomain = "Billing",
                    Parent = "Billing",
                    ParentPath = "Root Module/Billing",
                    Path = $"Root Module/Billing/HotTarget{t:D3}",
                    Guid = new Guid(t + 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 7).ToString(),
                    LastUpdate = new DateTime(2026, 11, 20, 0, 0, 0, DateTimeKind.Utc).AddSeconds(-t)
                });
            }

            for (int i = hotTargetCount; i < count; i++)
            {
                string type = types[i % types.Length];
                var calls = new List<string>(4)
                {
                    $"HelperProc{(i * 7) % 400:D3}",
                    $"HelperProc{(i * 13) % 400:D3}",
                    $"HelperProc{(i * 19) % 400:D3}"
                };
                var tables = new List<string>(3)
                {
                    $"Table{(i * 5) % 250:D3}",
                    $"Table{(i * 11) % 250:D3}"
                };

                // Give each hot target ~15 referencing objects spread across Calls, Tables, and RootTable
                string rootTable = null;
                int hotSlot = i % 1000;
                if (hotSlot < hotTargetCount)
                {
                    string hotName = $"HotTarget{hotSlot:D3}";
                    if (i % 3 == 0) calls.Add(hotName);
                    else if (i % 3 == 1) tables.Add(hotName);
                    else rootTable = hotName;
                }

                entries.Add(new SearchIndex.IndexEntry
                {
                    Name = $"CustomerBillingObj{i:D5}",
                    Type = type,
                    Description = "Handles customer billing and invoice totals for account " + (i % 100),
                    Calls = calls,
                    Tables = tables,
                    RootTable = rootTable,
                    BusinessDomain = i % 3 == 0 ? "Billing" : "Core",
                    Parent = "Billing",
                    ParentPath = "Root Module/Billing",
                    Path = $"Root Module/Billing/CustomerBillingObj{i:D5}",
                    Guid = new Guid(i + 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 7).ToString(),
                    LastUpdate = new DateTime(2026, 11, 20, 0, 0, 0, DateTimeKind.Utc).AddSeconds(-i)
                });
            }

            return entries;
        }

        [Fact]
        public void Benchmark_UsedBy_ColdQuery_BaselineVsReverseReferenceIndex_15k()
        {
            const int objectCount = 15000;
            const int hotTargets = 20;
            int iters = int.TryParse(Environment.GetEnvironmentVariable("GXMCP_BENCH_ITERS"), out int envIters) && envIters > 0
                ? envIters
                : 20;

            var baselineEntries = BuildRealisticKbEntriesWithEdges(objectCount, hotTargets);
            var indexedEntries = BuildRealisticKbEntriesWithEdges(objectCount, hotTargets);

            var baselineCache = new IndexCacheService();
            baselineCache.LoadFromEntries(baselineEntries); // ReferencedByIndex is null -> full-KB scan baseline
            var baselineSvc = new SearchService(baselineCache);

            var indexedCache = new IndexCacheService();
            indexedCache.ReplaceAll(indexedEntries); // ReferencedByIndex built -> O(K) reverse lookup
            indexedCache.MarkIndexComplete(indexedEntries.Count);
            var indexedSvc = new SearchService(indexedCache);

            // Warmup + parity check
            SearchService.ResetQueryCacheForTest();
            var warmBase = JObject.Parse(baselineSvc.Search("usedby:HotTarget000", limit: 100));
            SearchService.ResetQueryCacheForTest();
            var warmIdx = JObject.Parse(indexedSvc.Search("usedby:HotTarget000", limit: 100));
            Assert.Equal((int)warmBase["total"], (int)warmIdx["total"]);
            Assert.True((int)warmIdx["total"] > 10);

            // Baseline: cold usedby: queries without ReferencedByIndex
            GC.Collect();
            GC.WaitForPendingFinalizers();
            GC.Collect();
            int g0Base = GC.CollectionCount(0);
            var sw = Stopwatch.StartNew();
            for (int i = 0; i < iters; i++)
            {
                SearchService.ResetQueryCacheForTest();
                _ = baselineSvc.Search($"usedby:HotTarget{i % hotTargets:D3}", limit: 100);
            }
            sw.Stop();
            double msBaseline = sw.Elapsed.TotalMilliseconds / iters;
            g0Base = GC.CollectionCount(0) - g0Base;

            // Post-fix: cold usedby: queries with ReferencedByIndex
            GC.Collect();
            GC.WaitForPendingFinalizers();
            GC.Collect();
            int g0Indexed = GC.CollectionCount(0);
            sw.Restart();
            for (int i = 0; i < iters; i++)
            {
                SearchService.ResetQueryCacheForTest();
                _ = indexedSvc.Search($"usedby:HotTarget{i % hotTargets:D3}", limit: 100);
            }
            sw.Stop();
            double msIndexed = sw.Elapsed.TotalMilliseconds / iters;
            g0Indexed = GC.CollectionCount(0) - g0Indexed;

            double speedup = msIndexed > 0 ? msBaseline / msIndexed : double.PositiveInfinity;
            string report = $@"
=== USEDBY_COLD_QUERY_BENCHMARK (15,000 objs, iters={iters}) ===
  Baseline (FullScan, no ReferencedByIndex) : {msBaseline:F3} ms/op (Gen0={g0Base})
  Post-fix (ReferencedByIndex)              : {msIndexed:F3} ms/op (Gen0={g0Indexed})
  Speedup                                   : {speedup:F1}x
================================================================";
            _output.WriteLine(report);
            Console.WriteLine(report);

            Assert.True(msIndexed < msBaseline, $"Expected indexed usedby: ({msIndexed:F3} ms) to be faster than full-scan baseline ({msBaseline:F3} ms).");
            Assert.False(indexedSvc.LastSearchUsedFullScan);
            Assert.False(indexedSvc.LastSearchUsedParallelScan);
        }
    }
}
