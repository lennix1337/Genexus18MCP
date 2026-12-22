using System;
using System.IO;
using System.Reflection;
using System.Threading;
using System.Threading.Tasks;
using GxMcp.Gateway;
using Newtonsoft.Json.Linq;
using Xunit;

namespace GxMcp.Gateway.Tests
{
    /// <summary>
    /// Security and operational regression tests for <c>genexus_worker_reload</c>:
    /// verifies that MCP-driven binary replacement (<c>mode=hard</c> / <c>sourceDir</c>) is removed,
    /// policy gates (<c>GXMCP_READ_ONLY=1</c> and <c>GXMCP_WRITE_KB_ALLOW</c>) are enforced,
    /// and operational <c>mode=soft</c> recovery continues to drain and respawn the worker cleanly.
    /// </summary>
    [Collection("Gateway route state")]
    public sealed class WorkerHardReloadSwapTests
    {
        [Fact]
        public void BinarySwapHelpers_AreRemovedFromGateway()
        {
            Assert.Null(typeof(Program).GetMethod(
                "ValidateWorkerBinarySwapSource",
                BindingFlags.Static | BindingFlags.Public | BindingFlags.NonPublic));
            Assert.Null(typeof(Program).GetMethod(
                "CopyWorkerBinaries",
                BindingFlags.Static | BindingFlags.Public | BindingFlags.NonPublic));
        }

        [Fact]
        public async Task ModeHard_IsRejectedByProcessMcpRequest_WithoutStoppingWorker()
        {
            using var fixture = ReloadRouteFixture.Create();
            int spawns = 0;
            fixture.UseFakeWorker(onSpawn: () => Interlocked.Increment(ref spawns));
            await fixture.AcquireInitialWorkerAsync("customer");
            Assert.Equal(1, spawns);

            var response = await Program.ProcessMcpRequest(new JObject
            {
                ["jsonrpc"] = "2.0",
                ["id"] = "reload-hard",
                ["method"] = "tools/call",
                ["params"] = new JObject
                {
                    ["name"] = "genexus_worker_reload",
                    ["arguments"] = new JObject
                    {
                        ["mode"] = "hard",
                        ["kb"] = "customer"
                    }
                }
            });

            Assert.NotNull(response);
            Assert.True(IsToolError(response!), "mode=hard must fail: " + response);
            Assert.Equal(1, spawns);
        }

        [Fact]
        public async Task SourceDir_IsRejectedByProcessMcpRequest_EvenWithSoftMode_WithoutStoppingWorker()
        {
            using var fixture = ReloadRouteFixture.Create();
            int spawns = 0;
            fixture.UseFakeWorker(onSpawn: () => Interlocked.Increment(ref spawns));
            await fixture.AcquireInitialWorkerAsync("customer");
            Assert.Equal(1, spawns);

            var response = await Program.ProcessMcpRequest(new JObject
            {
                ["jsonrpc"] = "2.0",
                ["id"] = "reload-srcdir",
                ["method"] = "tools/call",
                ["params"] = new JObject
                {
                    ["name"] = "genexus_worker_reload",
                    ["arguments"] = new JObject
                    {
                        ["mode"] = "soft",
                        ["sourceDir"] = Path.GetTempPath(),
                        ["kb"] = "customer"
                    }
                }
            });

            Assert.NotNull(response);
            Assert.True(IsToolError(response!), "sourceDir must be rejected: " + response);
            var payload = ParseToolPayload(response!);
            Assert.Equal("ReloadSourceUnsupported", payload?["error"]?["code"]?.ToString());
            Assert.Equal(1, spawns);
        }

        [Fact]
        public async Task HandleWorkerReloadToolAsync_RejectsModeHardDirectly()
        {
            var response = await Program.HandleWorkerReloadToolAsync(
                JToken.FromObject("direct-hard"),
                "genexus_worker_reload",
                new JObject { ["mode"] = "hard" });

            Assert.True(IsToolError(response), "direct mode=hard call must fail: " + response);
            var payload = ParseToolPayload(response);
            Assert.Equal("UnsupportedReloadMode", payload?["error"]?["code"]?.ToString());
        }

        [Fact]
        public async Task ReadOnlyMode_RefusesWorkerReload_BeforeStoppingWorker()
        {
            using var fixture = ReloadRouteFixture.Create();
            int spawns = 0;
            fixture.UseFakeWorker(onSpawn: () => Interlocked.Increment(ref spawns));
            await fixture.AcquireInitialWorkerAsync("customer");
            Assert.Equal(1, spawns);

            var previousOverride = ReadOnlyMode.Override.Value;
            ReadOnlyMode.Override.Value = ReadOnlyMode.Parse("1");
            try
            {
                var response = await Program.ProcessMcpRequest(new JObject
                {
                    ["jsonrpc"] = "2.0",
                    ["id"] = "reload-ro",
                    ["method"] = "tools/call",
                    ["params"] = new JObject
                    {
                        ["name"] = "genexus_worker_reload",
                        ["arguments"] = new JObject
                        {
                            ["mode"] = "soft",
                            ["kb"] = "customer"
                        }
                    }
                });

                Assert.NotNull(response);
                Assert.True(IsToolError(response!), "GXMCP_READ_ONLY=1 must refuse genexus_worker_reload: " + response);
                var payload = ParseToolPayload(response!);
                Assert.Equal("WriteBlockedReadOnlyMode", payload?["code"]?.ToString());
                Assert.Equal(1, spawns);
            }
            finally
            {
                ReadOnlyMode.Override.Value = previousOverride;
            }
        }

        [Fact]
        public async Task WriteKbAllowlist_RefusesWorkerReload_ForDisallowedKb()
        {
            using var fixture = ReloadRouteFixture.Create();
            int spawns = 0;
            fixture.UseFakeWorker(onSpawn: () => Interlocked.Increment(ref spawns));
            await fixture.AcquireInitialWorkerAsync("customer");
            Assert.Equal(1, spawns);

            string? previousAllow = Environment.GetEnvironmentVariable(WriteKbAllowlist.EnvironmentVariable);
            Environment.SetEnvironmentVariable(WriteKbAllowlist.EnvironmentVariable, "C:\\KBs\\*allowed*");
            try
            {
                var response = await Program.ProcessMcpRequest(new JObject
                {
                    ["jsonrpc"] = "2.0",
                    ["id"] = "reload-allowlist",
                    ["method"] = "tools/call",
                    ["params"] = new JObject
                    {
                        ["name"] = "genexus_worker_reload",
                        ["arguments"] = new JObject
                        {
                            ["mode"] = "soft",
                            ["kb"] = "customer"
                        }
                    }
                });

                Assert.NotNull(response);
                Assert.True(IsToolError(response!), "GXMCP_WRITE_KB_ALLOW must refuse disallowed KB: " + response);
                var payload = ParseToolPayload(response!);
                Assert.Equal("WriteBlockedKbNotAllowed", payload?["code"]?.ToString());
                Assert.Equal(1, spawns);
            }
            finally
            {
                Environment.SetEnvironmentVariable(WriteKbAllowlist.EnvironmentVariable, previousAllow);
            }
        }

        [Fact]
        public async Task ModeSoft_DrainsAndRespawnsWorker_AndSucceeds()
        {
            using var fixture = ReloadRouteFixture.Create();
            int spawns = 0;
            fixture.UseFakeWorker(onSpawn: () => Interlocked.Increment(ref spawns));
            await fixture.AcquireInitialWorkerAsync("customer");
            Assert.Equal(1, spawns);

            var response = await SoftReloadCustomerAsync();

            Assert.NotNull(response);
            Assert.False(IsToolError(response!), "mode=soft must succeed: " + response);
            var payload = ParseToolPayload(response!);
            Assert.Equal("Reloaded", payload?["status"]?.ToString());
            Assert.True(payload?["swappedAndReady"]?.ToObject<bool?>());
            Assert.Equal(2, spawns);
        }

        private static bool IsToolError(JObject response)
        {
            if (response["error"] != null) return true;
            return response["result"]?["isError"]?.ToObject<bool?>() == true;
        }

        private static JObject? ParseToolPayload(JObject response)
        {
            string? text = response["result"]?["content"]?[0]?["text"]?.ToString();
            if (string.IsNullOrWhiteSpace(text)) return null;
            return JObject.Parse(text);
        }

        // The reload starts an index bootstrap in the background, and a fake Worker never answers it.
        [Fact]
        public async Task RestoringRouteState_ForgetsTheRequestsItsWorkersNeverAnswered()
        {
            Program.ResetWorkerLifecycleForTest();
            using var fixture = ReloadRouteFixture.Create();
            fixture.UseFakeWorker();
            await fixture.AcquireInitialWorkerAsync("customer");
            await SoftReloadCustomerAsync();
            var deadline = DateTime.UtcNow.AddSeconds(10);
            while (Program.PendingRequestCountForTest == 0)
            {
                Assert.True(DateTime.UtcNow < deadline, "the index bootstrap never registered its request");
                await Task.Delay(10);
            }

            fixture.Dispose();

            Assert.Equal(0, Program.PendingRequestCountForTest);
        }

        private static Task<JObject?> SoftReloadCustomerAsync() => Program.ProcessMcpRequest(new JObject
        {
            ["jsonrpc"] = "2.0",
            ["id"] = "reload-soft",
            ["method"] = "tools/call",
            ["params"] = new JObject
            {
                ["name"] = "genexus_worker_reload",
                ["arguments"] = new JObject
                {
                    ["mode"] = "soft",
                    ["kb"] = "customer"
                }
            }
        });

        private sealed class ReloadRouteFixture : IDisposable
        {
            private readonly IDisposable _state;
            private readonly string _directory;
            private readonly Configuration _config;
            private readonly WorkerPool _pool;

            private ReloadRouteFixture(IDisposable state, string directory, Configuration config, WorkerPool pool)
            {
                _state = state;
                _directory = directory;
                _config = config;
                _pool = pool;
            }

            internal static ReloadRouteFixture Create()
            {
                string directory = Path.Combine(Path.GetTempPath(), "gxmcp-reload-sec-" + Guid.NewGuid().ToString("N"));
                Directory.CreateDirectory(directory);
                string configPath = Path.Combine(directory, "config.json");
                File.WriteAllText(configPath, "{}");
                var config = new Configuration
                {
                    Environment = new EnvironmentConfig
                    {
                        ResolutionPolicy = "strict",
                        DefaultKb = "customer",
                        ActiveKb = "customer",
                        KBPath = "C:/KB/Customer",
                        KBs =
                        {
                            new KbEntry { Alias = "customer", Path = "C:/KB/Customer" }
                        }
                    }
                };
                var state = Program.ConfigureRouteStateForTest(config, configPath);
                var pool = (WorkerPool)typeof(Program)
                    .GetField("_workerPool", BindingFlags.Static | BindingFlags.NonPublic)!
                    .GetValue(null)!;
                return new ReloadRouteFixture(state, directory, config, pool);
            }

            internal void UseFakeWorker(Action? onSpawn = null)
            {
                _pool.SpawnFactoryForTest = handle =>
                {
                    onSpawn?.Invoke();
                    var worker = new WorkerProcess(_config, handle);
                    worker.HandleWorkerRpcResponseForTest("{\"jsonrpc\":\"2.0\",\"id\":\"ready\",\"result\":{}}");
                    return worker;
                };
            }

            internal async Task AcquireInitialWorkerAsync(string alias)
            {
                var handle = new KbHandle(alias, "C:/KB/Customer");
                _pool.RegisterKnown(handle);
                await _pool.AcquireAsync(handle, CancellationToken.None);
            }

            public void Dispose()
            {
                _pool.StopAll(WorkerStopReason.GatewayShutdown);
                _state.Dispose();
                try { Directory.Delete(_directory, true); } catch { }
            }
        }
    }
}
