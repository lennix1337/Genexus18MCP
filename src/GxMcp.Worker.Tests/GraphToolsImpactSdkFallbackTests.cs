using System;
using System.Collections.Generic;
using System.Linq;
using GxMcp.Worker.Models;
using GxMcp.Worker.Services;
using Newtonsoft.Json.Linq;
using Xunit;

namespace GxMcp.Worker.Tests
{
    public sealed class GraphToolsImpactSdkFallbackTests
    {
        private sealed class TestableGraphToolsService : GraphToolsService
        {
            public List<string> SdkCallersToReturn { get; set; }
            public Func<string, string, List<string>> SdkCallersProvider { get; set; }
            public List<string> SdkCalledNames { get; } = new List<string>();
            public List<(string Name, string Type)> SdkCalls { get; } = new List<(string Name, string Type)>();

            public TestableGraphToolsService(IndexCacheService indexCache, CallerGraphService graph)
                : base(null, null, indexCache, graph)
            {
            }

            internal override List<string> TryGetSdkCallers(string name, string type = null)
            {
                SdkCalledNames.Add(name);
                SdkCalls.Add((name, type));
                if (SdkCallersProvider != null)
                    return SdkCallersProvider(name, type);
                return SdkCallersToReturn;
            }
        }

        [Fact]
        public void ImpactDirectionUp_UsesSdkFallback_WhenIndexHasNoCallerEdges()
        {
            var index = new IndexCacheService();
            index.LoadFromEntries(new[]
            {
                new SearchIndex.IndexEntry { Name = "procTarget", Type = "Procedure", IsEnriched = true, Calls = new List<string>() },
                new SearchIndex.IndexEntry { Name = "procCaller1", Type = "Procedure", IsEnriched = true, Calls = new List<string>() },
                new SearchIndex.IndexEntry { Name = "procCaller2", Type = "Procedure", IsEnriched = true, Calls = new List<string>() }
            });

            var graph = new CallerGraphService(index);
            var service = new TestableGraphToolsService(index, graph)
            {
                SdkCallersToReturn = new List<string> { "procCaller1", "procCaller2" }
            };

            var args = new JObject
            {
                ["name"] = "procTarget",
                ["direction"] = "up",
                ["maxDepth"] = 1
            };

            var raw = service.Impact(args);
            var parsed = JObject.Parse(raw);
            var result = parsed["result"] as JObject;

            Assert.NotNull(result);
            Assert.Equal("partial:sdk-fallback", result["fieldTrust"]?.ToString());
            Assert.Contains("augmented from SDK references", result["coverageNote"]?.ToString());

            var affected = result["affected"] as JArray;
            Assert.NotNull(affected);
            Assert.Equal(2, affected.Count);
            Assert.Contains(affected, a => a["name"]?.ToString() == "procCaller1");
            Assert.Contains(affected, a => a["name"]?.ToString() == "procCaller2");
            Assert.Equal(new[] { "procTarget" }, service.SdkCalledNames);
        }

        [Fact]
        public void ImpactDirectionUp_WithCompleteIndexEdges_ReportsComplete()
        {
            var index = new IndexCacheService();
            index.LoadFromEntries(new[]
            {
                new SearchIndex.IndexEntry { Name = "procTarget", Type = "Procedure", IsEnriched = true, Calls = new List<string>() },
                new SearchIndex.IndexEntry { Name = "procCaller", Type = "Procedure", IsEnriched = true, Calls = new List<string> { "procTarget" } }
            });

            var graph = new CallerGraphService(index);
            var service = new TestableGraphToolsService(index, graph)
            {
                SdkCallersToReturn = null
            };

            var args = new JObject
            {
                ["name"] = "procTarget",
                ["direction"] = "up",
                ["maxDepth"] = 1
            };

            var raw = service.Impact(args);
            var parsed = JObject.Parse(raw);
            var result = parsed["result"] as JObject;

            Assert.NotNull(result);
            Assert.Equal("complete", result["fieldTrust"]?.ToString());
            Assert.Null(result["coverageNote"]?.Value<string>());

            var affected = result["affected"] as JArray;
            Assert.NotNull(affected);
            Assert.Single(affected);
            Assert.Equal("procCaller", affected[0]["name"]?.ToString());
            Assert.Empty(service.SdkCalledNames);
        }

        [Fact]
        public void TryGetCallers_ClassifiesAllLookupStatuses()
        {
            var index = new IndexCacheService();
            index.LoadFromEntries(new[]
            {
                new SearchIndex.IndexEntry { Name = "TargetWithCaller", Type = "Procedure", IsEnriched = true, Calls = new List<string>() },
                new SearchIndex.IndexEntry { Name = "EntryPointEnriched", Type = "Procedure", IsEnriched = true, Calls = new List<string> { "TargetWithCaller" } },
                new SearchIndex.IndexEntry { Name = "UnenrichedNode", Type = "Procedure", IsEnriched = false, Calls = new List<string>() },
                new SearchIndex.IndexEntry { Name = "Homonym", Type = "Procedure", Guid = "g-1", IsEnriched = true, Calls = new List<string>() },
                new SearchIndex.IndexEntry { Name = "Homonym", Type = "Transaction", Guid = "g-2", IsEnriched = true, Calls = new List<string>() }
            });

            var graph = new CallerGraphService(index);

            Assert.Equal(CallerLookupStatus.Found, graph.TryGetCallers("TargetWithCaller", out var found));
            Assert.Equal(new[] { "EntryPointEnriched" }, found);

            Assert.Equal(CallerLookupStatus.EmptyEnriched, graph.TryGetCallers("EntryPointEnriched", out var emptyEnriched));
            Assert.Empty(emptyEnriched);

            Assert.Equal(CallerLookupStatus.EmptyUnenriched, graph.TryGetCallers("UnenrichedNode", out var emptyUnenriched));
            Assert.Empty(emptyUnenriched);

            Assert.Equal(CallerLookupStatus.Ambiguous, graph.TryGetCallers("Homonym", out var ambiguous));
            Assert.Empty(ambiguous);

            Assert.Equal(CallerLookupStatus.Unindexed, graph.TryGetCallers("DoesNotExist", out var unindexed));
            Assert.Empty(unindexed);
        }

        [Fact]
        public void ImpactDirectionUp_MaxDepth1_NeverCallsSdkOnLeafNodes()
        {
            var entries = new List<SearchIndex.IndexEntry>
            {
                new SearchIndex.IndexEntry { Name = "RootProc", Type = "Procedure", IsEnriched = true, Calls = new List<string>() }
            };
            for (int i = 0; i < 20; i++)
            {
                entries.Add(new SearchIndex.IndexEntry
                {
                    Name = "Leaf" + i,
                    Type = "Procedure",
                    IsEnriched = i % 2 == 0,
                    Calls = new List<string> { "RootProc" }
                });
            }

            var index = new IndexCacheService();
            index.LoadFromEntries(entries);
            var graph = new CallerGraphService(index);
            var service = new TestableGraphToolsService(index, graph)
            {
                SdkCallersToReturn = new List<string> { "ShouldNotBeFetched" }
            };

            var raw = service.Impact(new JObject { ["name"] = "RootProc", ["direction"] = "up", ["maxDepth"] = 1 });
            var result = JObject.Parse(raw)["result"] as JObject;

            Assert.NotNull(result);
            Assert.Empty(service.SdkCalledNames);
            Assert.Equal(20, (result["affected"] as JArray)?.Count);
        }

        [Fact]
        public void ImpactDirectionUp_SkipsSdkFallbackForAmbiguousAndNonRootEmptyEnrichedNodes()
        {
            var index = new IndexCacheService();
            index.LoadFromEntries(new[]
            {
                new SearchIndex.IndexEntry { Name = "RootProc", Type = "Procedure", Guid = "g-root", IsEnriched = true, Calls = new List<string>() },
                new SearchIndex.IndexEntry { Name = "EnrichedLeaf", Type = "Procedure", Guid = "g-leaf", IsEnriched = true, Calls = new List<string> { "RootProc" } },
                new SearchIndex.IndexEntry { Name = "SharedName", Type = "Procedure", Guid = "g-amb1", IsEnriched = false, Calls = new List<string> { "RootProc" } },
                new SearchIndex.IndexEntry { Name = "SharedName", Type = "WebPanel", Guid = "g-amb2", IsEnriched = false, Calls = new List<string>() }
            });

            var graph = new CallerGraphService(index);
            var service = new TestableGraphToolsService(index, graph)
            {
                SdkCallersToReturn = new List<string> { "UnexpectedCaller" }
            };

            var raw = service.Impact(new JObject { ["name"] = "RootProc", ["direction"] = "up", ["maxDepth"] = 2 });
            var result = JObject.Parse(raw)["result"] as JObject;

            Assert.NotNull(result);
            Assert.Empty(service.SdkCalledNames);
            var affectedNames = ((JArray)result["affected"]).Select(a => a["name"]?.ToString()).OrderBy(x => x).ToArray();
            Assert.Equal(new[] { "EnrichedLeaf", "SharedName" }, affectedNames);
        }

        [Fact]
        public void CollectSdkCallers_DeduplicatesFromKeysBeforeResolvingAndDeduplicatesNamesCaseInsensitively()
        {
            var fromKeys = new object[]
            {
                "key-1",
                "key-1",
                "KEY-1",
                "key-2",
                "key-3",
                "key-3",
                null
            };

            var resolvedKeys = new List<string>();
            var namesByKey = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase)
            {
                ["key-1"] = "CallerAlpha",
                ["key-2"] = "calleralpha",
                ["key-3"] = "CallerBeta"
            };

            var callers = GraphToolsService.CollectSdkCallers(
                fromKeys,
                fromKey =>
                {
                    string k = fromKey.ToString();
                    resolvedKeys.Add(k);
                    return namesByKey.TryGetValue(k, out var n) ? n : null;
                },
                cap: GraphToolsService.SdkReferenceCap);

            // Duplicate r.From keys must be skipped before Objects.Get is invoked.
            Assert.Equal(new[] { "key-1", "key-2", "key-3" }, resolvedKeys);
            // Caller names must be deduplicated case-insensitively.
            Assert.Equal(new[] { "CallerAlpha", "CallerBeta" }, callers);
        }

        [Fact]
        public void ImpactCallerLookup_MemoizesSdkFallbackResultsCaseInsensitively()
        {
            var index = new IndexCacheService();
            index.LoadFromEntries(new[]
            {
                new SearchIndex.IndexEntry { Name = "RootProc", Type = "Procedure", IsEnriched = true, Calls = new List<string>() },
                new SearchIndex.IndexEntry { Name = "UnenrichedNode", Type = "Procedure", IsEnriched = false, Calls = new List<string>() }
            });
            var graph = new CallerGraphService(index);
            var sdkCalls = new List<string>();

            var lookup = new GraphToolsService.ImpactCallerLookup(
                graph,
                (name, _) =>
                {
                    sdkCalls.Add(name);
                    return new List<string> { "SdkCaller" };
                },
                rootName: "RootProc",
                rootType: "Procedure",
                maxSdkFallbackNodes: 1);

            var first = lookup.Lookup("UnenrichedNode", isDepthBoundary: false);
            var second = lookup.Lookup("unenrichednode", isDepthBoundary: false);

            Assert.Equal(new[] { "SdkCaller" }, first);
            Assert.Equal(new[] { "SdkCaller" }, second);
            Assert.Single(sdkCalls);
            Assert.True(lookup.UsedSdkFallback);
            Assert.False(lookup.SdkFallbackCapped);
        }

        [Theory]
        [InlineData(true)]
        [InlineData(false)]
        public void ImpactDirectionUp_EnforcesMaxSdkFallbackNodesPerRequest_AndReportsPartialTrust(bool sdkReturnsCallers)
        {
            int unenrichedCount = GraphToolsService.MaxSdkFallbackNodesPerRequest + 5;
            var entries = new List<SearchIndex.IndexEntry>
            {
                new SearchIndex.IndexEntry { Name = "RootProc", Type = "Procedure", IsEnriched = true, Calls = new List<string>() }
            };
            for (int i = 0; i < unenrichedCount; i++)
            {
                entries.Add(new SearchIndex.IndexEntry
                {
                    Name = $"Node{i:D2}",
                    Type = "Procedure",
                    IsEnriched = false,
                    Calls = new List<string> { "RootProc" }
                });
            }

            var index = new IndexCacheService();
            index.LoadFromEntries(entries);
            var graph = new CallerGraphService(index);
            var service = new TestableGraphToolsService(index, graph)
            {
                SdkCallersProvider = (n, _) => sdkReturnsCallers ? new List<string> { "SdkParentOf_" + n } : new List<string>()
            };

            var raw = service.Impact(new JObject { ["name"] = "RootProc", ["direction"] = "up", ["maxDepth"] = 2, ["maxNodes"] = 200 });
            var result = JObject.Parse(raw)["result"] as JObject;

            Assert.NotNull(result);
            Assert.Equal(GraphToolsService.MaxSdkFallbackNodesPerRequest, service.SdkCalledNames.Count);
            Assert.Equal("partial:sdk-fallback-capped", result["fieldTrust"]?.ToString());
            Assert.NotEqual("complete", result["fieldTrust"]?.ToString());
            Assert.Contains("per-request limit", result["coverageNote"]?.ToString());
        }

        [Fact]
        public void ImpactDirectionUp_HomonymousTransactionAndTable_QueriesSdkWithRootType()
        {
            var index = new IndexCacheService();
            index.LoadFromEntries(new[]
            {
                new SearchIndex.IndexEntry { Name = "Order", Type = "Transaction", Guid = "g-trn", IsEnriched = true, Calls = new List<string>() },
                new SearchIndex.IndexEntry { Name = "Order", Type = "Table", Guid = "g-tbl", IsEnriched = true, Calls = new List<string>() },
                new SearchIndex.IndexEntry { Name = "ProcCreateOrder", Type = "Procedure", Guid = "g-proc", IsEnriched = true, Calls = new List<string>() },
                new SearchIndex.IndexEntry { Name = "WpOrderList", Type = "WebPanel", Guid = "g-wp", IsEnriched = true, Calls = new List<string>() }
            });

            var graph = new CallerGraphService(index);
            var service = new TestableGraphToolsService(index, graph)
            {
                SdkCallersProvider = (name, type) =>
                    string.Equals(name, "Order", StringComparison.OrdinalIgnoreCase)
                    && string.Equals(type, "Transaction", StringComparison.OrdinalIgnoreCase)
                        ? new List<string> { "ProcCreateOrder", "WpOrderList" }
                        : new List<string>()
            };

            var raw = service.Impact(new JObject
            {
                ["name"] = "Order",
                ["type"] = "Transaction",
                ["direction"] = "up",
                ["maxDepth"] = 1
            });
            var result = JObject.Parse(raw)["result"] as JObject;

            Assert.NotNull(result);
            Assert.Equal(new[] { ("Order", "Transaction") }, service.SdkCalls);
            Assert.Equal("partial:sdk-fallback", result["fieldTrust"]?.ToString());
            var affectedNames = ((JArray)result["affected"]).Select(a => a["name"]?.ToString()).OrderBy(x => x).ToArray();
            Assert.Equal(new[] { "ProcCreateOrder", "WpOrderList" }, affectedNames);
        }

        [Fact]
        public void ImpactDirectionUp_HomonymousTransactionAndTable_WhenSdkCheckFails_ReportsPartialNotComplete()
        {
            var index = new IndexCacheService();
            index.LoadFromEntries(new[]
            {
                new SearchIndex.IndexEntry { Name = "Order", Type = "Transaction", Guid = "g-trn", IsEnriched = true, Calls = new List<string>() },
                new SearchIndex.IndexEntry { Name = "Order", Type = "Table", Guid = "g-tbl", IsEnriched = true, Calls = new List<string>() }
            });

            var graph = new CallerGraphService(index);
            var service = new TestableGraphToolsService(index, graph)
            {
                SdkCallersToReturn = null
            };

            var raw = service.Impact(new JObject
            {
                ["name"] = "Order",
                ["type"] = "Transaction",
                ["direction"] = "up",
                ["maxDepth"] = 1
            });
            var result = JObject.Parse(raw)["result"] as JObject;

            Assert.NotNull(result);
            Assert.Equal(new[] { ("Order", "Transaction") }, service.SdkCalls);
            Assert.Empty((JArray)result["affected"]);
            Assert.Equal("partial:unconfirmed", result["fieldTrust"]?.ToString());
            Assert.NotEqual("complete", result["fieldTrust"]?.ToString());
        }

        [Fact]
        public void ImpactDirectionUp_HomonymousNonRootEnrichedNode_SkipsSdkAndReportsPartialAmbiguous()
        {
            var index = new IndexCacheService();
            index.LoadFromEntries(new[]
            {
                new SearchIndex.IndexEntry { Name = "RootProc", Type = "Procedure", Guid = "g-root", IsEnriched = true, Calls = new List<string>() },
                new SearchIndex.IndexEntry { Name = "Order", Type = "Transaction", Guid = "g-trn", IsEnriched = true, Calls = new List<string> { "RootProc" } },
                new SearchIndex.IndexEntry { Name = "Order", Type = "Table", Guid = "g-tbl", IsEnriched = true, Calls = new List<string>() }
            });

            var graph = new CallerGraphService(index);
            var service = new TestableGraphToolsService(index, graph)
            {
                SdkCallersToReturn = new List<string> { "UnexpectedCaller" }
            };

            var raw = service.Impact(new JObject
            {
                ["name"] = "RootProc",
                ["direction"] = "up",
                ["maxDepth"] = 2
            });
            var result = JObject.Parse(raw)["result"] as JObject;

            Assert.NotNull(result);
            Assert.Empty(service.SdkCalls);
            Assert.Equal("partial:ambiguous", result["fieldTrust"]?.ToString());
            Assert.NotEqual("complete", result["fieldTrust"]?.ToString());
            Assert.Contains("ambiguous", result["coverageNote"]?.ToString(), StringComparison.OrdinalIgnoreCase);
        }
    }
}
