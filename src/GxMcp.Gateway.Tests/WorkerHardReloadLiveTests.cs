using System;
using System.IO;
using System.Threading.Tasks;
using Newtonsoft.Json.Linq;
using Xunit;

namespace GxMcp.Gateway.Tests
{
    // End-to-end coverage for `genexus_worker_reload`:
    //  1. mode=hard / sourceDir is rejected WITHOUT stopping the worker.
    //  2. mode=soft drains and respawns the existing installed Worker binary and yields a new PID.
    [Trait("Category", "LiveIssue")]
    [Trait("Category", "ProcessSmoke")]
    public sealed class WorkerHardReloadLiveTests : IClassFixture<LiveGatewayHarness>, IAsyncLifetime
    {
        private readonly LiveGatewayHarness _harness;

        public WorkerHardReloadLiveTests(LiveGatewayHarness harness)
        {
            _harness = harness;
        }

        public Task InitializeAsync() => _harness.InitializeAsync();

        public Task DisposeAsync() => Task.CompletedTask;

        private static int? WorkerPidOf(JObject? payload)
            => payload?["worker"]?["pid"]?.Type == JTokenType.Integer
                ? payload["worker"]!["pid"]!.Value<int>()
                : (int?)null;

        [LiveKbFact]
        public async Task ModeHardAndSourceDir_AreRejected_AndTheWorkerKeepsServing()
        {
            var before = LiveGatewayHarness.ParseToolPayload(
                await _harness.CallToolAsync("genexus_whoami", new JObject(), 120_000));
            int? pidBefore = WorkerPidOf(before);
            Assert.NotNull(pidBefore);

            var response = await _harness.CallToolAsync(
                "genexus_worker_reload",
                new JObject
                {
                    ["mode"] = "hard",
                    ["sourceDir"] = Path.Combine(Path.GetTempPath(), "gxmcp-no-such-worker-dir")
                },
                120_000);

            Assert.True(LiveGatewayHarness.IsToolError(response),
                "mode=hard with sourceDir must be reported as an error: " + response.ToString());

            // The decisive part: the worker was never drained.
            var after = LiveGatewayHarness.ParseToolPayload(
                await _harness.CallToolAsync("genexus_whoami", new JObject(), 120_000));
            Assert.Equal(pidBefore!.Value, WorkerPidOf(after));
        }

        [LiveKbFact]
        public async Task SoftReload_DrainsAndYieldsANewWorker()
        {
            var before = LiveGatewayHarness.ParseToolPayload(
                await _harness.CallToolAsync("genexus_whoami", new JObject(), 120_000));
            int? pidBefore = WorkerPidOf(before);
            Assert.True(pidBefore.HasValue,
                "expected a worker before soft reload: " + before?.ToString(Newtonsoft.Json.Formatting.None));

            var response = await _harness.CallToolAsync(
                "genexus_worker_reload",
                new JObject { ["mode"] = "soft" },
                300_000);

            Assert.False(LiveGatewayHarness.IsToolError(response),
                "mode=soft must reload cleanly: " + response.ToString());

            var payload = LiveGatewayHarness.ParseToolPayload(response);
            Assert.NotNull(payload);
            Assert.Equal("Reloaded", (string?)payload!["status"]);
            Assert.True(payload["swappedAndReady"]?.ToObject<bool?>(),
                "reload should report a ready worker: " + response.ToString());

            var after = LiveGatewayHarness.ParseToolPayload(
                await _harness.CallToolAsync("genexus_whoami", new JObject(), 180_000));
            int? pidAfter = WorkerPidOf(after);
            Assert.True(pidAfter.HasValue,
                "expected a new worker after soft reload; reload said: " + response.ToString()
                + " | whoami said: " + after?.ToString(Newtonsoft.Json.Formatting.None));
            Assert.NotEqual(pidBefore!.Value, pidAfter!.Value);
        }
    }
}
