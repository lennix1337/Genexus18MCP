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
        public void Migrated_services_route_reference_edges_through_ReferenceEdgeResolver(string serviceFile)
        {
            string code = RepoSource.WithoutComments("src", "GxMcp.Worker", "Services", serviceFile);
            Assert.Contains("ReferenceEdgeResolver.", code, StringComparison.Ordinal);
        }
    }
}
