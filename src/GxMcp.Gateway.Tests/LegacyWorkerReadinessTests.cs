using System;
using System.Reflection;
using System.Threading;
using System.Threading.Tasks;
using Newtonsoft.Json.Linq;
using Xunit;

namespace GxMcp.Gateway.Tests
{
    [Collection("WorkerLifecycleSerial")]
    public sealed class LegacyWorkerReadinessTests : IDisposable
    {
        private readonly Configuration _config = new Configuration();
        private readonly KbHandle _kb = new KbHandle("gx9", @"C:\Models\Legacy", null, "com-gxpublic", "9");

        public LegacyWorkerReadinessTests()
        {
            Program.ResetWorkerLifecycleForTest();
            Program.IndexBootstrapTriggerForTest = () => { };
            Program.StartWorkerForTest(_config);
        }

        public void Dispose() => Program.ResetWorkerLifecycleForTest();

        [Theory]
        [InlineData("com-gxpublic", 30000)]
        [InlineData("COM-GXPUBLIC", 30000)]
        [InlineData("dotnet-reflection", 180000)]
        [InlineData("native-sdk", 180000)]
        public void StartupBudget_PreservesSdkWarmupForReflection(string driver, int expected)
        {
            var worker = new WorkerProcess(_config, new KbHandle("budget", @"C:\Models\Budget", null, driver, null));
            try { Assert.Equal(expected, worker.StartupWaitCeilingMs); }
            finally { worker.Stop(); }
        }

        [Fact]
        public async Task ComOpen_RefusesBeforeReadyThenReportsReadyOnReopen()
        {
            _config.Environment = new EnvironmentConfig();
            _config.Environment.KBs.Add(new KbEntry
            {
                Alias = _kb.Alias, Path = _kb.Path, Driver = "com-gxpublic", Major = "9"
            });
            WorkerProcess? worker = null;
            using var route = Program.ConfigureRouteStateForTest(_config, @"C:\Models\test-config.json", handle =>
            {
                worker = new WorkerProcess(_config, handle) { StartupWaitCeilingMsForTest = 1 };
                worker.FakeWorkerForTest = rpc => new JObject
                {
                    ["id"] = rpc["id"],
                    ["result"] = new JObject { ["indexStatus"] = "Ready", ["freshness"] = "current", ["totalObjects"] = 0 }
                };
                return worker;
            });
            using var routing = Program.AttachWorkerResponseRoutingForTest();
            var handler = typeof(Program).GetMethod("HandleGatewayToolAsync", BindingFlags.Static | BindingFlags.NonPublic)!;
            async Task<JObject> OpenAsync()
            {
                var response = await (Task<JObject?>)handler.Invoke(null, new object?[]
                {
                    new JValue(1), "genexus_kb", new JObject { ["action"] = "open", ["alias"] = _kb.Alias }, "readiness-open-test", false
                })!;
                return JObject.Parse(response!["result"]!["content"]![0]!["text"]!.ToString());
            }

            JObject refused = await OpenAsync();
            Assert.Equal("WorkerNotReady", (string?)refused["code"]);
            Assert.False((bool?)refused["ready"]);
            Assert.Null(refused["opened"]);

            worker!.HandleWorkerRpcResponseForTest("{\"method\":\"notifications/worker/sdk_ready\"}");
            JObject opened = await OpenAsync();
            Assert.Equal(_kb.Alias, (string?)opened["opened"]);
            Assert.True((bool?)opened["ready"]);
            Assert.Equal("Ready", (string?)opened["workerState"]);
        }

        [Fact]
        public async Task ComReadiness_RequiresNotificationRatherThanDiagnosticResponse()
        {
            WorkerProcess worker = await NewWorkerAsync();
            worker.HandleWorkerRpcResponseForTest("{\"id\":\"diagnostic\",\"result\":{\"status\":\"ok\"}}");
            Assert.False(worker.IsSdkReady);
            worker.HandleWorkerRpcResponseForTest("{\"method\":\"notifications/worker/sdk_ready\"}");
            Assert.True(worker.IsSdkReady);
            Assert.Null(await Program.WaitForWorkerReadyAsync(worker, "genexus_list_objects"));
        }

        [Fact]
        public async Task ExitBeforeReady_CompletesWaitWithoutAutomaticRespawn()
        {
            WorkerProcess worker = await NewWorkerAsync();
            Task<JObject?> wait = Program.WaitForWorkerReadyAsync(worker, "genexus_list_objects");
            Assert.False(wait.IsCompleted);

            worker.SimulateUnexpectedExitForTest();
            JObject? error = await wait.WaitAsync(TimeSpan.FromSeconds(5));

            Assert.False(worker.IsSdkReady);
            Assert.True(worker.SdkReadyTask.IsFaulted);
            Assert.Equal("WORKER_STARTUP_FAILED", (string?)error?["code"]);
            Assert.Equal(WorkerDispatchState.NotDelivered, (string?)error?["dispatchState"]);
            Assert.True(Program.GetWorkerPool()!.TryGetStartupFailure(_kb.Alias, out _));
            Assert.Null(Program.GetWorkerPool()!.TryGet(_kb.Alias));
            worker.HandleWorkerRpcResponseForTest("{\"method\":\"notifications/worker/sdk_ready\"}");
            Assert.False(worker.IsSdkReady);
        }

        [Fact]
        public async Task FatalStartup_PreservesRootCauseAndDoctorDoesNotReportOk()
        {
            WorkerProcess worker = await NewWorkerAsync();
            worker.ObserveWorkerOutputForTest("GXMCP_SDK_LEGACY_COMPATIBLE major=9");
            worker.ObserveWorkerOutputForTest("Main FATAL: System.IO.FileNotFoundException: Artech.Architecture.Common, Version=11.0.0.0 [Program.Main]");

            JObject? error = await Program.WaitForWorkerReadyAsync(worker, "genexus_list_objects");
            Assert.False(worker.IsSdkReady);
            Assert.Equal("WORKER_STARTUP_FAILED", (string?)error?["code"]);
            Assert.Contains("Artech.Architecture.Common", (string?)error?["message"]);
            Assert.False((bool?)error?["retryable"]);

            SetCurrentKb(_kb);
            JObject doctor = Program.BuildGatewayDoctorEnvelope();
            Assert.Equal("warning", (string?)doctor["status"]);
            Assert.Equal("DoctorWorkerNotReady", (string?)doctor["code"]);
            Assert.Equal("startup_failed", (string?)doctor["result"]?["workerHealth"]?["status"]);
            Assert.False((bool?)doctor["result"]?["target"]?["usable"]);
        }

        [Fact]
        public async Task ReadyWorkerStopping_RemainsEligibleForUndeliveredRedispatch()
        {
            WorkerProcess worker = await NewWorkerAsync();
            worker.HandleWorkerRpcResponseForTest("{\"method\":\"notifications/worker/sdk_ready\"}");
            worker.StopWithReason(WorkerStopReason.IdleTimeout);

            Assert.True(worker.IsSdkReady);
            Assert.True(worker.IsStopping);
            Assert.Null(await Program.WaitForWorkerReadyAsync(worker, "genexus_list_objects"));
        }

        [Fact]
        public async Task FailedRegistration_RetainsFatalDiagnosticAfterInformationalSdkLine()
        {
            Program.GetWorkerPool()!.SpawnFactoryForTest = handle =>
            {
                var worker = new WorkerProcess(_config, handle);
                worker.ObserveWorkerOutputForTest("GXMCP_SDK_LEGACY_COMPATIBLE major=9");
                worker.ObserveWorkerOutputForTest("Main FATAL: System.InvalidOperationException: provider refused KB");
                worker.SetProcessStateForTest(alive: false, exitConfirmed: true);
                return worker;
            };
            await Assert.ThrowsAsync<InvalidOperationException>(() =>
                Program.GetWorkerPool()!.AcquireAsync(_kb, CancellationToken.None));

            Assert.True(Program.GetWorkerPool()!.TryGetStartupFailure(_kb.Alias, out var failure));
            Assert.Equal("WORKER_STARTUP_FAILED", failure.Code);
            Assert.Contains("provider refused KB", failure.Diagnostic);
        }

        [Fact]
        public async Task StartupTimeout_DoesNotDispatchEvenWhenReadyArrivesLater()
        {
            WorkerProcess worker = await NewWorkerAsync();
            worker.StartupWaitCeilingMsForTest = 1;
            int sent = 0;
            worker.FakeWorkerForTest = request =>
            {
                Interlocked.Increment(ref sent);
                return new JObject { ["id"] = request["id"], ["result"] = new JObject { ["ok"] = true } };
            };

            JObject? response = await DispatchAsync(CancellationToken.None).WaitAsync(TimeSpan.FromSeconds(5));
            Assert.Equal("WorkerNotReady", (string?)response?["error"]?["data"]?["code"]);
            Assert.Equal(WorkerDispatchState.NotDelivered, (string?)response?["error"]?["data"]?["dispatchState"]);
            Assert.Equal(0, sent);
            Assert.Equal(0, worker.QueuedCommandsForTest);
            Assert.Equal(0, Program.PendingRequestCountForTest);

            worker.HandleWorkerRpcResponseForTest("{\"method\":\"notifications/worker/sdk_ready\"}");
            JObject? retry = await DispatchAsync(CancellationToken.None).WaitAsync(TimeSpan.FromSeconds(5));
            Assert.True((bool?)retry?["result"]?["ok"]);
            Assert.Equal(1, sent);
        }

        [Fact]
        public async Task CancellationDuringStartup_DoesNotDispatch()
        {
            WorkerProcess worker = await NewWorkerAsync();
            using var cancellation = new CancellationTokenSource();
            Task<JObject?> dispatch = DispatchAsync(cancellation.Token, trackOperation: true, toolName: "readiness-cancel-test");
            Assert.False(dispatch.IsCompleted);
            cancellation.Cancel();

            await Assert.ThrowsAnyAsync<OperationCanceledException>(() => dispatch.WaitAsync(TimeSpan.FromSeconds(5)));
            Assert.Equal(0, worker.QueuedCommandsForTest);
            Assert.Equal(0, Program.PendingRequestCountForTest);
            var operations = Program.OperationTracker.SnapshotRecentOperations(DateTime.MinValue);
            Assert.Contains(operations, operation => operation.ToolName == "readiness-cancel-test" && operation.Status == "Cancelled");
            Assert.DoesNotContain(operations, operation => operation.ToolName == "readiness-cancel-test" && operation.Status == "Running");
        }

        private Task<WorkerProcess> NewWorkerAsync()
        {
            Program.GetWorkerPool()!.SpawnFactoryForTest = handle => new WorkerProcess(_config, handle);
            return Program.GetWorkerPool()!.AcquireAsync(_kb, CancellationToken.None);
        }

        private Task<JObject?> DispatchAsync(CancellationToken cancellationToken, bool trackOperation = false, string toolName = "genexus_list_objects")
        {
            SetCurrentKb(_kb);
            var method = typeof(Program).GetMethod("SendWorkerCommandAsync", BindingFlags.Static | BindingFlags.NonPublic)!;
            Func<JObject, JObject> onSuccess = response => response;
            Func<string?, string, JObject> onTimeout = (_, _) => new JObject { ["timeout"] = true };
            return (Task<JObject?>)method.Invoke(null, new object?[]
            {
                new JObject { ["module"] = "List", ["action"] = "Objects" },
                1000, "test timeout", onSuccess, onTimeout, toolName, new JObject(), trackOperation,
                null, null, null, null, null, null, cancellationToken
            })!;
        }

        private static void SetCurrentKb(KbHandle kb)
        {
            var field = (AsyncLocal<KbHandle?>)typeof(Program)
                .GetField("_currentKb", BindingFlags.Static | BindingFlags.NonPublic)!.GetValue(null)!;
            field.Value = kb;
        }
    }
}
