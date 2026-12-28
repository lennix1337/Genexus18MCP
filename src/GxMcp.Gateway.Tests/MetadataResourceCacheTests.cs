using System;
using System.Threading.Tasks;
using Newtonsoft.Json.Linq;
using Xunit;

namespace GxMcp.Gateway.Tests
{
    public class MetadataResourceCacheTests
    {
        private static JObject BuildResourceOkResponse(JToken id, string uri, string text) => new JObject
        {
            ["jsonrpc"] = "2.0",
            ["id"] = id.DeepClone(),
            ["result"] = JToken.FromObject(new
            {
                resultType = "complete",
                ttlMs = 0,
                cacheScope = "private",
                contents = new[]
                {
                    new
                    {
                        uri,
                        mimeType = "text/plain",
                        text
                    }
                }
            })
        };

        private static JObject BuildResourceErrorResponse(JToken id, string message) => new JObject
        {
            ["jsonrpc"] = "2.0",
            ["id"] = id.DeepClone(),
            ["error"] = new JObject
            {
                ["code"] = -32603,
                ["message"] = message
            }
        };

        private static Task<JObject?> OkTask(JToken id, string uri, string text)
            => Task.FromResult<JObject?>(BuildResourceOkResponse(id, uri, text));

        private static Task<JObject?> ErrTask(JToken id, string message)
            => Task.FromResult<JObject?>(BuildResourceErrorResponse(id, message));

        [Fact]
        public async Task RepeatedAttributeResourceReads_HitSemanticCacheAndPreservePrivateZeroTtl()
        {
            var store = new SemanticCacheStore(64, TimeSpan.FromMinutes(30));
            const string kbScope = "kbalpha";
            const string uri = "genexus://attributes/CustomerId";
            int workerCalls = 0;

            var first = (await Program.HandleWorkerResourceReadAsync(
                1,
                uri,
                kbScope,
                store,
                () =>
                {
                    workerCalls++;
                    return OkTask(1, uri, "{\"name\":\"CustomerId\",\"type\":\"Numeric\"}");
                }))!;

            var second = (await Program.HandleWorkerResourceReadAsync(
                2,
                uri,
                kbScope,
                store,
                () =>
                {
                    workerCalls++;
                    return OkTask(2, uri, "{\"name\":\"CustomerId\",\"type\":\"STALE_SHOULD_NOT_RUN\"}");
                }))!;

            Assert.Equal(1, workerCalls);
            Assert.Equal(1, first["id"]!.Value<int>());
            Assert.Equal(2, second["id"]!.Value<int>());
            Assert.Equal(0, second["result"]!["ttlMs"]!.Value<int>());
            Assert.Equal("private", second["result"]!["cacheScope"]!.ToString());
            Assert.Equal(uri, second["result"]!["contents"]![0]!["uri"]!.ToString());
            Assert.Equal(
                "{\"name\":\"CustomerId\",\"type\":\"Numeric\"}",
                second["result"]!["contents"]![0]!["text"]!.ToString());
        }

        [Fact]
        public async Task RepeatedObjectVariablesResourceReads_HitSemanticCacheAndInvalidateImmediatelyOnInvalidateScope()
        {
            var store = new SemanticCacheStore(64, TimeSpan.FromMinutes(30));
            const string kbScope = "kbalpha";
            const string uri = "genexus://objects/CalcTotal/variables";
            int workerCalls = 0;

            var first = (await Program.HandleWorkerResourceReadAsync(
                10,
                uri,
                kbScope,
                store,
                () =>
                {
                    workerCalls++;
                    return OkTask(10, uri, "[{\"name\":\"Total\",\"type\":\"Numeric(10,2)\"}]");
                }))!;

            var cached = (await Program.HandleWorkerResourceReadAsync(
                11,
                uri,
                kbScope,
                store,
                () =>
                {
                    workerCalls++;
                    return OkTask(11, uri, "[]");
                }))!;

            Assert.Equal(1, workerCalls);
            Assert.Equal(0, cached["result"]!["ttlMs"]!.Value<int>());
            Assert.Equal("private", cached["result"]!["cacheScope"]!.ToString());
            Assert.Equal(
                first["result"]!["contents"]![0]!["text"]!.ToString(),
                cached["result"]!["contents"]![0]!["text"]!.ToString());

            // Mutation invalidates the KB scope immediately
            store.InvalidateScope(kbScope);

            var afterInvalidation = (await Program.HandleWorkerResourceReadAsync(
                12,
                uri,
                kbScope,
                store,
                () =>
                {
                    workerCalls++;
                    return OkTask(12, uri, "[{\"name\":\"Total\",\"type\":\"Numeric(12,2)\"}]");
                }))!;

            Assert.Equal(2, workerCalls);
            Assert.Equal(
                "[{\"name\":\"Total\",\"type\":\"Numeric(12,2)\"}]",
                afterInvalidation["result"]!["contents"]![0]!["text"]!.ToString());
        }

        [Fact]
        public async Task InFlightResourceRead_DoesNotPopulateCacheWhenScopeInvalidatesMidFlight()
        {
            var store = new SemanticCacheStore(64, TimeSpan.FromMinutes(30));
            const string kbScope = "kbalpha";
            const string uri = "genexus://attributes/OrderDate";
            int workerCalls = 0;

            var first = (await Program.HandleWorkerResourceReadAsync(
                20,
                uri,
                kbScope,
                store,
                () =>
                {
                    workerCalls++;
                    // Simulate a concurrent mutation advancing the KB generation before the read returns
                    store.InvalidateScope(kbScope);
                    return OkTask(20, uri, "{\"name\":\"OrderDate\",\"type\":\"Date\"}");
                }))!;

            Assert.Equal("{\"name\":\"OrderDate\",\"type\":\"Date\"}", first["result"]!["contents"]![0]!["text"]!.ToString());

            var second = (await Program.HandleWorkerResourceReadAsync(
                21,
                uri,
                kbScope,
                store,
                () =>
                {
                    workerCalls++;
                    return OkTask(21, uri, "{\"name\":\"OrderDate\",\"type\":\"DateTime\"}");
                }))!;

            Assert.Equal(2, workerCalls);
            Assert.Equal("{\"name\":\"OrderDate\",\"type\":\"DateTime\"}", second["result"]!["contents"]![0]!["text"]!.ToString());
        }

        [Fact]
        public async Task WorkerErrorResponses_AreNeverCached()
        {
            var store = new SemanticCacheStore(64, TimeSpan.FromMinutes(30));
            const string kbScope = "kbalpha";
            const string uri = "genexus://attributes/TransientAttr";
            int workerCalls = 0;

            var err = (await Program.HandleWorkerResourceReadAsync(
                30,
                uri,
                kbScope,
                store,
                () =>
                {
                    workerCalls++;
                    return ErrTask(30, "GeneXus MCP Worker timed out reading resource.");
                }))!;

            Assert.NotNull(err["error"]);

            var ok = (await Program.HandleWorkerResourceReadAsync(
                31,
                uri,
                kbScope,
                store,
                () =>
                {
                    workerCalls++;
                    return OkTask(31, uri, "{\"name\":\"TransientAttr\",\"type\":\"Character\"}");
                }))!;

            Assert.Equal(2, workerCalls);
            Assert.Null(ok["error"]);
            Assert.Equal("{\"name\":\"TransientAttr\",\"type\":\"Character\"}", ok["result"]!["contents"]![0]!["text"]!.ToString());
        }

        [Theory]
        [InlineData("genexus://objects/CalcTotal/source")]
        [InlineData("genexus://objects/CalcTotal/part/Rules")]
        [InlineData("genexus://kb/health")]
        [InlineData("genexus://kb/index-status")]
        [InlineData("genexus://objects")]
        [InlineData("genexus://attributes")]
        public void NonMetadataResourceUris_DoNotProduceMetadataCacheKeys(string uri)
        {
            Assert.Null(Program.CreateMetadataResourceCacheKey("kbalpha", uri, 0));
        }

        [Fact]
        public async Task KbScopedMetadataResourceUris_AreIsolatedAcrossKbsAndEchoRequestUri()
        {
            var store = new SemanticCacheStore(64, TimeSpan.FromMinutes(30));
            const string alphaUri = "genexus://kb/kbalpha/attributes/CustomerName";
            const string betaUri = "genexus://kb/kbbeta/attributes/CustomerName";
            int alphaCalls = 0;
            int betaCalls = 0;

            await Program.HandleWorkerResourceReadAsync(
                40,
                alphaUri,
                "kbalpha",
                store,
                () =>
                {
                    alphaCalls++;
                    return OkTask(40, alphaUri, "alpha-meta");
                });

            await Program.HandleWorkerResourceReadAsync(
                41,
                betaUri,
                "kbbeta",
                store,
                () =>
                {
                    betaCalls++;
                    return OkTask(41, betaUri, "beta-meta");
                });

            store.InvalidateScope("kbalpha");

            var betaHit = (await Program.HandleWorkerResourceReadAsync(
                42,
                betaUri,
                "kbbeta",
                store,
                () =>
                {
                    betaCalls++;
                    return OkTask(42, betaUri, "should-not-run");
                }))!;

            Assert.Equal(1, alphaCalls);
            Assert.Equal(1, betaCalls);
            Assert.Equal(betaUri, betaHit["result"]!["contents"]![0]!["uri"]!.ToString());
            Assert.Equal("beta-meta", betaHit["result"]!["contents"]![0]!["text"]!.ToString());
        }
    }
}
