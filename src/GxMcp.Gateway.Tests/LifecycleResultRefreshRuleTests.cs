using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Threading.Tasks;
using Newtonsoft.Json.Linq;
using Xunit;

namespace GxMcp.Gateway.Tests
{
    /// <summary>
    /// A finished build stores the status snapshot the poller saw, which lists only new
    /// warnings. <c>action=result</c> and <c>action=status</c> replace that snapshot with
    /// the Worker's full result, and leave every other job as it is stored.
    /// </summary>
    [Collection("Gateway route state")]
    public sealed class LifecycleResultRefreshRuleTests : IDisposable
    {
        private const string SdkReady = "{\"jsonrpc\":\"2.0\",\"method\":\"notifications/worker/sdk_ready\"}";
        private const string WorkerTask = "refresh-rule-task";

        private readonly string _directory = Path.Combine(Path.GetTempPath(), "gxmcp-refresh-rule-" + Guid.NewGuid().ToString("N"));
        private readonly string _session = "refresh-rule-" + Guid.NewGuid().ToString("N");
        private readonly List<IDisposable> _disposables = new();
        private readonly List<string> _buildActions = new();
        private bool _workerForgotTheTask;

        public LifecycleResultRefreshRuleTests()
        {
            string kbPath = Path.Combine(_directory, "CustomerKB");
            Directory.CreateDirectory(kbPath);
            File.WriteAllText(Path.Combine(kbPath, "CustomerKB.gxw"), "");
            string configPath = Path.Combine(_directory, "config.json");
            File.WriteAllText(configPath, "{}");

            Program.ResetIndexStateMirrorForTest();
            Program.IndexBootstrapTriggerForTest = () => { };
            var config = new Configuration
            {
                Server = new ServerConfig(),
                Environment = new EnvironmentConfig { ResolutionPolicy = "strict" }
            };
            config.Environment.KBs.Add(new KbEntry { Alias = "customer", Path = kbPath });
            _disposables.Add(Program.ConfigureRouteStateForTest(config, configPath, handle =>
            {
                var worker = new WorkerProcess(config, handle);
                worker.SetProcessStateForTest(alive: true, exitConfirmed: false);
                worker.FakeWorkerForTest = AnswerWorker;
                worker.HandleWorkerRpcResponseForTest(SdkReady);
                return worker;
            }));
            _disposables.Add(Program.AttachWorkerResponseRoutingForTest());
        }

        public void Dispose()
        {
            Program.ClearSessionSelectedKb(_session);
            Program.IndexBootstrapTriggerForTest = null;
            for (int i = _disposables.Count - 1; i >= 0; i--) _disposables[i].Dispose();
            try { Directory.Delete(_directory, true); } catch { }
        }

        private JObject AnswerWorker(JObject rpc)
        {
            string action = rpc["action"]?.ToString() ?? string.Empty;
            JObject result = new JObject { ["status"] = "Success", ["indexStatus"] = "Ready", ["freshness"] = "fresh", ["totalObjects"] = 1 };
            if (string.Equals(rpc["method"]?.ToString(), "build", StringComparison.OrdinalIgnoreCase))
            {
                lock (_buildActions) _buildActions.Add(action);
                if (action == "Status")
                    result = new JObject { ["TaskId"] = WorkerTask, ["Status"] = "Running" };
                else if (_workerForgotTheTask)
                    result = new JObject { ["status"] = "Error", ["message"] = "Task ID not found" };
                else
                    result = new JObject { ["TaskId"] = WorkerTask, ["Status"] = "Succeeded", ["Warnings"] = new JArray("first", "second") };
            }
            return new JObject { ["jsonrpc"] = "2.0", ["id"] = rpc["id"], ["result"] = result };
        }

        private async Task CallAsync(string tool, JObject arguments)
        {
            var response = await Program.ProcessMcpRequest(new JObject
            {
                ["jsonrpc"] = "2.0",
                ["id"] = Guid.NewGuid().ToString("N"),
                ["method"] = "tools/call",
                ["params"] = new JObject { ["name"] = tool, ["arguments"] = arguments }
            }, _session);
            Assert.False(response?["result"]?["isError"]?.Value<bool>() ?? true, response?.ToString());
        }

        private static JObject Snapshot() => new JObject { ["Status"] = "Succeeded", ["newWarnings"] = new JArray("second") };

        private async Task<JobEntry> ReadJobAsync(string action, Action<JobEntry>? change = null)
        {
            await CallAsync("genexus_kb", new JObject { ["action"] = "open", ["alias"] = "customer" });
            await CallAsync("genexus_kb", new JObject { ["action"] = "select", ["alias"] = "customer" });
            JobEntry job = Program.JobRegistry.Start(_session, "lifecycle/build", 1);
            job.WorkerTaskId = WorkerTask;
            job.Status = "succeeded";
            job.Result = Snapshot();
            change?.Invoke(job);
            await CallAsync("genexus_lifecycle", new JObject { ["action"] = action, ["target"] = "op:" + job.Id });
            return job;
        }

        [Theory]
        [InlineData("result")]
        [InlineData("status")]
        public async Task AFinishedBuildTakesTheFullResultFromTheWorker(string action)
        {
            JobEntry job = await ReadJobAsync(action);

            Assert.Equal(new[] { "first", "second" }, job.Result?["Warnings"]?.Values<string>());
        }

        [Fact]
        public async Task TheSnapshotStaysWhenTheWorkerNoLongerHasTheTask()
        {
            _workerForgotTheTask = true;

            JobEntry job = await ReadJobAsync("result");

            Assert.True(JToken.DeepEquals(Snapshot(), job.Result), job.Result?.ToString());
        }

        [Theory]
        [InlineData("running")]
        [InlineData("queued")]
        [InlineData("not a lifecycle job")]
        [InlineData("no worker task")]
        [InlineData("not a snapshot")]
        public async Task AnyOtherJobKeepsItsStoredResult(string job)
        {
            JObject? stored = null;
            JobEntry read = await ReadJobAsync("result", entry =>
            {
                switch (job)
                {
                    case "running": case "queued": entry.Status = job; break;
                    case "not a lifecycle job": entry.Kind = "edit"; break;
                    case "no worker task": entry.WorkerTaskId = null; break;
                    default: ((JObject)entry.Result!).Remove("newWarnings"); break;
                }
                stored = entry.Result;
            });

            lock (_buildActions) Assert.DoesNotContain("Result", _buildActions);
            Assert.Same(stored, read.Result);
        }
    }
}
