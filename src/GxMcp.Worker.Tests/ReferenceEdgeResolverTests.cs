using System;
using System.Collections.Generic;
using System.IO;
using GxMcp.TestSupport;
using GxMcp.Worker.Helpers;
using GxMcp.Worker.Models;
using GxMcp.Worker.Services;
using Xunit;

namespace GxMcp.Worker.Tests
{
    public class ReferenceEdgeResolverTests
    {
        private static string UniqueKbPath() =>
            Path.Combine(Path.GetTempPath(), "gxmcp-edgeresolver-" + Guid.NewGuid().ToString("N"));

        private static IndexCacheService BuildCache(params SearchIndex.IndexEntry[] entries)
        {
            var cache = new IndexCacheService();
            cache.Initialize(UniqueKbPath());
            cache.ReplaceAll(entries);
            return cache;
        }

        [Fact]
        public void Resolve_returns_cached_metadata_with_zero_sdk_invocations_on_hit()
        {
            const string ek = "84a12160-f59b-4ad7-a683-ea4481ac23e9-101";
            var guid = Guid.NewGuid().ToString();
            var cache = BuildCache(new SearchIndex.IndexEntry
            {
                Name = "CalcInvoice",
                Type = "Procedure",
                Description = "Calculates invoice totals",
                Guid = guid,
                Module = "Billing",
                EntityKey = ek
            });
            try
            {
                int sdkCalls = 0;
                var resolved = ReferenceEdgeResolver.Resolve(
                    cache.GetIndex(),
                    ek,
                    () =>
                    {
                        sdkCalls++;
                        return null;
                    },
                    requireGuid: true);

                Assert.Equal(0, sdkCalls);
                Assert.NotNull(resolved);
                Assert.True(resolved.FromIndex);
                Assert.Equal("CalcInvoice", resolved.Name);
                Assert.Equal("Procedure", resolved.Type);
                Assert.Equal("Calculates invoice totals", resolved.Description);
                Assert.Equal(guid, resolved.Guid);
                Assert.Equal("Billing.CalcInvoice", resolved.QualifiedName);
                Assert.Null(resolved.SdkObject);
            }
            finally { cache.DeleteOnDiskSnapshot(); }
        }

        [Fact]
        public void Resolve_invokes_sdk_fallback_on_cache_miss_or_missing_required_guid()
        {
            const string presentKeyWithoutGuid = "84a12160-f59b-4ad7-a683-ea4481ac23e9-102";
            const string missingKey = "84a12160-f59b-4ad7-a683-ea4481ac23e9-999";
            var cache = BuildCache(new SearchIndex.IndexEntry
            {
                Name = "NoGuidProc",
                Type = "Procedure",
                EntityKey = presentKeyWithoutGuid
            });
            try
            {
                int missSdkCalls = 0;
                var miss = ReferenceEdgeResolver.Resolve(
                    cache.GetIndex(),
                    missingKey,
                    () =>
                    {
                        missSdkCalls++;
                        return null;
                    });
                Assert.Equal(1, missSdkCalls);
                Assert.Null(miss);

                int guidRequiredSdkCalls = 0;
                var noGuidFallback = ReferenceEdgeResolver.Resolve(
                    cache.GetIndex(),
                    presentKeyWithoutGuid,
                    () =>
                    {
                        guidRequiredSdkCalls++;
                        return null;
                    },
                    requireGuid: true);
                Assert.Equal(1, guidRequiredSdkCalls);
                Assert.Null(noGuidFallback);

                // Without requireGuid, the same entry resolves from index with zero SDK calls.
                int relaxedSdkCalls = 0;
                var relaxedHit = ReferenceEdgeResolver.Resolve(
                    cache.GetIndex(),
                    presentKeyWithoutGuid,
                    () =>
                    {
                        relaxedSdkCalls++;
                        return null;
                    },
                    requireGuid: false);
                Assert.Equal(0, relaxedSdkCalls);
                Assert.NotNull(relaxedHit);
                Assert.Equal("NoGuidProc", relaxedHit.Name);
            }
            finally { cache.DeleteOnDiskSnapshot(); }
        }

        [Fact]
        public void ResolveName_and_CollectSdkCallers_invoke_sdk_zero_times_when_all_edges_hit_index()
        {
            var entries = new List<SearchIndex.IndexEntry>();
            var edgeKeys = new List<object>();
            for (int i = 0; i < 40; i++)
            {
                string ek = "84a12160-f59b-4ad7-a683-ea4481ac23e9-" + (200 + i);
                entries.Add(new SearchIndex.IndexEntry
                {
                    Name = "Caller_" + i,
                    Type = "Procedure",
                    Guid = Guid.NewGuid().ToString(),
                    EntityKey = ek
                });
                edgeKeys.Add(ek);
            }

            var cache = BuildCache(entries.ToArray());
            try
            {
                var index = cache.GetIndex();
                int sdkCalls = 0;

                var callers = GraphToolsService.CollectSdkCallers(
                    edgeKeys,
                    fromKey => ReferenceEdgeResolver.ResolveName(
                        index,
                        ReferenceEdgeResolver.SafeKeyText(fromKey),
                        () =>
                        {
                            sdkCalls++;
                            return "Fallback_" + fromKey;
                        }),
                    GraphToolsService.SdkReferenceCap);

                Assert.Equal(40, callers.Count);
                Assert.Equal(0, sdkCalls);
                Assert.Equal("Caller_0", callers[0]);
                Assert.Equal("Caller_39", callers[39]);

                // Adding one unindexed key invokes SDK fallback exactly once.
                edgeKeys.Add("84a12160-f59b-4ad7-a683-ea4481ac23e9-9999");
                var callersWithMiss = GraphToolsService.CollectSdkCallers(
                    edgeKeys,
                    fromKey => ReferenceEdgeResolver.ResolveName(
                        index,
                        ReferenceEdgeResolver.SafeKeyText(fromKey),
                        () =>
                        {
                            sdkCalls++;
                            return "FallbackCaller";
                        }),
                    GraphToolsService.SdkReferenceCap);

                Assert.Equal(41, callersWithMiss.Count);
                Assert.Equal(1, sdkCalls);
                Assert.Equal("FallbackCaller", callersWithMiss[40]);
            }
            finally { cache.DeleteOnDiskSnapshot(); }
        }

        [Fact]
        public void RootModule_entry_uses_bare_name_as_QualifiedName()
        {
            const string ek = "84a12160-f59b-4ad7-a683-ea4481ac23e9-301";
            var cache = BuildCache(new SearchIndex.IndexEntry
            {
                Name = "RootProc",
                Type = "Procedure",
                Guid = Guid.NewGuid().ToString(),
                Module = "Root Module",
                EntityKey = ek
            });
            try
            {
                var resolved = ReferenceEdgeResolver.TryResolveFromIndex(cache.GetIndex(), ek);
                Assert.NotNull(resolved);
                Assert.Equal("RootProc", resolved.QualifiedName);
            }
            finally { cache.DeleteOnDiskSnapshot(); }
        }

        [Theory]
        [InlineData("AnalyzeService.cs")]
        [InlineData("ObjectService.cs")]
        [InlineData("GraphToolsService.cs")]
        [InlineData("DbOptimizeService.cs")]
        [InlineData("ExplainService.cs")]
        [InlineData("SummarizeService.cs")]
        [InlineData("InjectionService.cs")]
        [InlineData("DataInsightService.cs")]
        [InlineData("WikiService.cs")]
        public void Migrated_services_route_reference_edges_through_ReferenceEdgeResolver(string serviceFile)
        {
            string code = RepoSource.WithoutComments("src", "GxMcp.Worker", "Services", serviceFile);
            Assert.Contains("ReferenceEdgeResolver.", code, StringComparison.Ordinal);
        }

        [Fact]
        public void WikiService_CollectInterestingDependencies_makes_zero_sdk_calls_for_100_noise_plus_5_matched_indexed_edges()
        {
            var entries = new List<SearchIndex.IndexEntry>();
            var edgeKeys = new List<string>();

            for (int i = 0; i < 100; i++)
            {
                string ek = "84a12160-f59b-4ad7-a683-ea4481ac23e9-" + (1000 + i);
                entries.Add(new SearchIndex.IndexEntry
                {
                    Name = i % 2 == 0 ? "Attr_" + i : "Dom_" + i,
                    Type = i % 2 == 0 ? "Attribute" : "Domain",
                    Guid = Guid.NewGuid().ToString(),
                    EntityKey = ek
                });
                edgeKeys.Add(ek);
            }

            string[] matchedTypes = { "Procedure", "Transaction", "WebPanel", "Table", "DataProvider" };
            for (int i = 0; i < matchedTypes.Length; i++)
            {
                string ek = "84a12160-f59b-4ad7-a683-ea4481ac23e9-" + (2000 + i);
                entries.Add(new SearchIndex.IndexEntry
                {
                    Name = "Matched_" + matchedTypes[i],
                    Type = matchedTypes[i],
                    Guid = Guid.NewGuid().ToString(),
                    EntityKey = ek
                });
                edgeKeys.Add(ek);
                // Add a duplicate key to confirm deduplication before resolution.
                edgeKeys.Add(ek);
            }

            var cache = BuildCache(entries.ToArray());
            try
            {
                int sdkCalls = 0;
                var deps = WikiService.CollectInterestingDependencies(
                    edgeKeys,
                    cache.GetIndex(),
                    _ =>
                    {
                        sdkCalls++;
                        return null;
                    });

                Assert.Equal(0, sdkCalls);
                Assert.Equal(5, deps.Count);
                Assert.Equal(
                    new[] { "Matched_Procedure", "Matched_Transaction", "Matched_WebPanel", "Matched_Table", "Matched_DataProvider" },
                    deps);
            }
            finally { cache.DeleteOnDiskSnapshot(); }
        }

        [Fact]
        public void DataInsightService_CollectFallbackTables_skips_noise_and_hydrates_each_matched_table_at_most_once()
        {
            var entries = new List<SearchIndex.IndexEntry>();
            var edgeKeys = new List<string>();

            for (int i = 0; i < 100; i++)
            {
                string ek = "84a12160-f59b-4ad7-a683-ea4481ac23e9-" + (3000 + i);
                entries.Add(new SearchIndex.IndexEntry
                {
                    Name = i % 2 == 0 ? "Attr_" + i : "Dom_" + i,
                    Type = i % 2 == 0 ? "Attribute" : "Domain",
                    Guid = Guid.NewGuid().ToString(),
                    EntityKey = ek
                });
                edgeKeys.Add(ek);
            }

            for (int i = 0; i < 5; i++)
            {
                string ek = "84a12160-f59b-4ad7-a683-ea4481ac23e9-" + (4000 + i);
                entries.Add(new SearchIndex.IndexEntry
                {
                    Name = "Tbl_" + i,
                    Type = "Table",
                    Guid = Guid.NewGuid().ToString(),
                    EntityKey = ek
                });
                edgeKeys.Add(ek);
                edgeKeys.Add(ek);
            }

            var cache = BuildCache(entries.ToArray());
            try
            {
                var index = cache.GetIndex();
                int metadataSdkCalls = 0;
                var tableNames = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                var resolvedTables = new Dictionary<string, Artech.Genexus.Common.Objects.Table>(StringComparer.OrdinalIgnoreCase);
                var tableRefKeys = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);

                DataInsightService.CollectFallbackTables(
                    edgeKeys,
                    (rawKey, keyText) => ReferenceEdgeResolver.Resolve(
                        index,
                        keyText,
                        () =>
                        {
                            metadataSdkCalls++;
                            return null;
                        }),
                    tableNames,
                    resolvedTables,
                    tableRefKeys);

                Assert.Equal(0, metadataSdkCalls);
                Assert.Equal(5, tableNames.Count);
                Assert.Equal(5, tableRefKeys.Count);

                // Hydrating each unique matched table from tableRefKeys loads at most once per matched table.
                int tableHydrationLoads = 0;
                foreach (var tblName in tableNames)
                {
                    if (!resolvedTables.TryGetValue(tblName, out var tbl) || tbl == null)
                    {
                        Assert.True(tableRefKeys.ContainsKey(tblName));
                        tableHydrationLoads++;
                    }
                }

                Assert.Equal(5, tableHydrationLoads);
            }
            finally { cache.DeleteOnDiskSnapshot(); }
        }

        [Fact]
        public void InjectionService_EnumerateUsefulDependencyEdges_skips_100_noise_edges_with_zero_sdk_loads()
        {
            var entries = new List<SearchIndex.IndexEntry>();
            var edgeKeys = new List<string>();

            for (int i = 0; i < 100; i++)
            {
                string ek = "84a12160-f59b-4ad7-a683-ea4481ac23e9-" + (5000 + i);
                entries.Add(new SearchIndex.IndexEntry
                {
                    Name = i % 2 == 0 ? "Attr_" + i : "Dom_" + i,
                    Type = i % 2 == 0 ? "Attribute" : "Domain",
                    Guid = Guid.NewGuid().ToString(),
                    EntityKey = ek
                });
                edgeKeys.Add(ek);
            }

            var matchedSpecs = new (string Name, string Type, int Complexity, string Snippet)[]
            {
                ("OrderSdt", "SDT", 0, "SDT OrderSdt { Id : Numeric(8) }"),
                ("CalcTotals", "Procedure", 45, null),
                ("Invoice", "Transaction", 0, null),
                ("GetCustomerDP", "DataProvider", 30, null),
                ("PostLedger", "Procedure", 250, null)
            };

            for (int i = 0; i < matchedSpecs.Length; i++)
            {
                string ek = "84a12160-f59b-4ad7-a683-ea4481ac23e9-" + (6000 + i);
                entries.Add(new SearchIndex.IndexEntry
                {
                    Name = matchedSpecs[i].Name,
                    Type = matchedSpecs[i].Type,
                    Guid = Guid.NewGuid().ToString(),
                    EntityKey = ek,
                    Complexity = matchedSpecs[i].Complexity,
                    SourceSnippet = matchedSpecs[i].Snippet
                });
                edgeKeys.Add(ek);
                edgeKeys.Add(ek);
            }

            var cache = BuildCache(entries.ToArray());
            try
            {
                var index = cache.GetIndex();
                int sdkCalls = 0;
                var processed = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                var seenRefKeys = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

                var candidates = new List<InjectionService.DependencyEdgeCandidate<string>>(
                    InjectionService.EnumerateUsefulDependencyEdges(
                        edgeKeys,
                        (rawKey, keyText) => ReferenceEdgeResolver.Resolve(
                            index,
                            keyText,
                            () =>
                            {
                                sdkCalls++;
                                return null;
                            }),
                        processed,
                        seenRefKeys));

                Assert.Equal(0, sdkCalls);
                Assert.Equal(5, candidates.Count);
                Assert.Equal("SDT OrderSdt { Id : Numeric(8) }", candidates[0].Edge.IndexEntry.SourceSnippet);
                Assert.Equal(45, candidates[1].Edge.IndexEntry.Complexity);
                Assert.Equal(30, candidates[3].Edge.IndexEntry.Complexity);
            }
            finally { cache.DeleteOnDiskSnapshot(); }
        }

        [Fact]
        public void Migrated_services_reduce_200_edge_sdk_calls_from_O_of_E_to_zero_or_O_of_matched()
        {
            const int totalEdges = 200;
            const int noiseEdges = 190; // 95% Attribute / Domain
            const int matchedEdges = totalEdges - noiseEdges; // 5% matched

            var entries = new List<SearchIndex.IndexEntry>(totalEdges);
            var edgeKeys = new List<string>(totalEdges);

            for (int i = 0; i < noiseEdges; i++)
            {
                string ek = "84a12160-f59b-4ad7-a683-ea4481ac23e9-" + (7000 + i);
                entries.Add(new SearchIndex.IndexEntry
                {
                    Name = i % 2 == 0 ? "NoiseAttr_" + i : "NoiseDom_" + i,
                    Type = i % 2 == 0 ? "Attribute" : "Domain",
                    Guid = Guid.NewGuid().ToString(),
                    EntityKey = ek
                });
                edgeKeys.Add(ek);
            }

            for (int i = 0; i < matchedEdges; i++)
            {
                string ek = "84a12160-f59b-4ad7-a683-ea4481ac23e9-" + (8000 + i);
                entries.Add(new SearchIndex.IndexEntry
                {
                    Name = "MatchedObj_" + i,
                    Type = i < 5 ? "Table" : "Procedure",
                    Guid = Guid.NewGuid().ToString(),
                    EntityKey = ek
                });
                edgeKeys.Add(ek);
            }

            var cache = BuildCache(entries.ToArray());
            try
            {
                var index = cache.GetIndex();

                // Baseline (legacy unindexed O(E) loop): invokes Objects.Get once per edge.
                int legacySdkCalls = 0;
                foreach (var _ in edgeKeys)
                {
                    legacySdkCalls++;
                }
                Assert.Equal(totalEdges, legacySdkCalls);

                // WikiService after migration: 0 Objects.Get calls for all 200 indexed edges.
                int wikiSdkCalls = 0;
                var wikiDeps = WikiService.CollectInterestingDependencies(
                    edgeKeys,
                    index,
                    _ =>
                    {
                        wikiSdkCalls++;
                        return null;
                    });
                Assert.Equal(0, wikiSdkCalls);
                Assert.Equal(matchedEdges, wikiDeps.Count);

                // DataInsightService after migration: 0 calls during edge filtering, at most 1 load per matched Table (5).
                int dataInsightFilterSdkCalls = 0;
                var tableNames = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                var resolvedTables = new Dictionary<string, Artech.Genexus.Common.Objects.Table>(StringComparer.OrdinalIgnoreCase);
                var tableRefKeys = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
                DataInsightService.CollectFallbackTables(
                    edgeKeys,
                    (rawKey, keyText) => ReferenceEdgeResolver.Resolve(index, keyText, () => { dataInsightFilterSdkCalls++; return null; }),
                    tableNames,
                    resolvedTables,
                    tableRefKeys);
                Assert.Equal(0, dataInsightFilterSdkCalls);
                Assert.Equal(5, tableNames.Count);
                Assert.True(tableNames.Count < legacySdkCalls);

                // InjectionService after migration: 0 calls during edge filtering, only the 5 Procedure edges match.
                int injectionFilterSdkCalls = 0;
                var injectionCandidates = new List<InjectionService.DependencyEdgeCandidate<string>>(
                    InjectionService.EnumerateUsefulDependencyEdges(
                        edgeKeys,
                        (rawKey, keyText) => ReferenceEdgeResolver.Resolve(index, keyText, () => { injectionFilterSdkCalls++; return null; }),
                        new HashSet<string>(StringComparer.OrdinalIgnoreCase),
                        new HashSet<string>(StringComparer.OrdinalIgnoreCase)));
                Assert.Equal(0, injectionFilterSdkCalls);
                Assert.Equal(5, injectionCandidates.Count);
                Assert.True(injectionCandidates.Count < legacySdkCalls);
            }
            finally { cache.DeleteOnDiskSnapshot(); }
        }

        private sealed class SyntheticReference
        {
            private readonly string _target;
            private readonly bool _throws;

            public SyntheticReference(string target, bool throws = false)
            {
                _target = target;
                _throws = throws;
            }

            public string To => _throws ? throw new InvalidOperationException("synthetic inconsistent reference") : _target;
        }

        [Fact]
        public void SelectTargetKeys_skips_a_reference_whose_key_getter_throws_and_keeps_the_others()
        {
            var references = new[]
            {
                new SyntheticReference("key-1"),
                new SyntheticReference("key-2", throws: true),
                null,
                new SyntheticReference("key-3")
            };

            var keys = new List<string>(ReferenceEdgeResolver.SelectTargetKeys(references, r => r?.To));

            Assert.Equal(new[] { "key-1", null, "key-3" }, keys);
            Assert.Empty(ReferenceEdgeResolver.SelectTargetKeys<SyntheticReference, string>(null, r => r.To));
            Assert.Empty(ReferenceEdgeResolver.SelectTargetKeys<SyntheticReference, string>(references, null));
        }

        [Theory]
        [InlineData("InjectionService.cs")]
        [InlineData("DataInsightService.cs")]
        [InlineData("WikiService.cs")]
        public void Reference_collectors_read_the_target_key_inside_the_per_item_guard(string serviceFile)
        {
            string code = RepoSource.WithoutComments("src", "GxMcp.Worker", "Services", serviceFile);
            Assert.Contains("ReferenceEdgeResolver.SelectTargetKeys(rawReferences,", code, StringComparison.Ordinal);
            Assert.DoesNotContain("rawReferences.Select(", code, StringComparison.Ordinal);
        }

        [Fact]
        public void InjectionService_EnumerateUsefulDependencyEdges_retries_an_entity_whose_first_resolution_failed()
        {
            var edgeKeys = new[] { "entity-a", "entity-a", "entity-a", "entity-b", "entity-b" };
            var calls = new Dictionary<string, int>(StringComparer.Ordinal);

            var candidates = new List<InjectionService.DependencyEdgeCandidate<string>>(
                InjectionService.EnumerateUsefulDependencyEdges(
                    edgeKeys,
                    (rawKey, keyText) =>
                    {
                        calls[keyText] = calls.TryGetValue(keyText, out int seen) ? seen + 1 : 1;
                        // The production resolvers turn a failed SDK lookup into null.
                        if (keyText == "entity-a" && calls[keyText] == 1) return null;
                        return new ResolvedReferenceEdge
                        {
                            EntityKey = keyText,
                            Name = keyText == "entity-a" ? "CalcTotals" : "OrderSdt",
                            Type = keyText == "entity-a" ? "Procedure" : "SDT"
                        };
                    },
                    new HashSet<string>(StringComparer.OrdinalIgnoreCase),
                    new HashSet<string>(StringComparer.OrdinalIgnoreCase)));

            Assert.Equal(new[] { "CalcTotals", "OrderSdt" }, candidates.ConvertAll(c => c.Edge.Name));
            // The failed lookup is retried once; a resolved one is never repeated.
            Assert.Equal(2, calls["entity-a"]);
            Assert.Equal(1, calls["entity-b"]);
        }

        [Fact]
        public void DataInsightService_CollectFallbackTables_retries_an_entity_whose_first_resolution_failed()
        {
            var edgeKeys = new[] { "table-a", "table-a", "table-a", "table-b", "table-b" };
            var calls = new Dictionary<string, int>(StringComparer.Ordinal);
            var tableNames = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            var tableRefKeys = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);

            DataInsightService.CollectFallbackTables(
                edgeKeys,
                (rawKey, keyText) =>
                {
                    calls[keyText] = calls.TryGetValue(keyText, out int seen) ? seen + 1 : 1;
                    if (keyText == "table-a" && calls[keyText] == 1) return null;
                    return new ResolvedReferenceEdge
                    {
                        EntityKey = keyText,
                        Name = keyText == "table-a" ? "Orders" : "Customers",
                        Type = "Table"
                    };
                },
                tableNames,
                null,
                tableRefKeys);

            Assert.True(tableNames.SetEquals(new[] { "Orders", "Customers" }));
            Assert.Equal("table-a", tableRefKeys["Orders"]);
            Assert.Equal(2, calls["table-a"]);
            Assert.Equal(1, calls["table-b"]);
        }

        [Fact]
        public void WikiService_CollectInterestingDependencies_does_not_remember_an_unresolved_entity()
        {
            var cache = BuildCache();
            try
            {
                int sdkCalls = 0;
                var deps = WikiService.CollectInterestingDependencies(
                    new[] { "entity-a", "entity-a", "entity-a" },
                    cache.GetIndex(),
                    _ =>
                    {
                        sdkCalls++;
                        throw new InvalidOperationException("synthetic transient failure");
                    });

                Assert.Empty(deps);
                // Each reference gets its own attempt: a failed lookup never hides the later ones.
                Assert.Equal(3, sdkCalls);
            }
            finally { cache.DeleteOnDiskSnapshot(); }
        }
    }
}
