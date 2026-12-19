using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using GxMcp.Worker.Services;
using Newtonsoft.Json.Linq;
using Xunit;

namespace GxMcp.Worker.Tests
{
    public class BrowserCommandsMtaConcurrencyTests
    {
        /// <summary>
        /// Dedicated single-thread STA harness mirroring Program.SdkWorker + Program.SdkExecutor
        /// so concurrency, thread-affinity, and _sdkBusy release tests run deterministically
        /// without requiring a live WinForms bridge or GeneXus SDK installation.
        /// </summary>
        private sealed class FakeStaHost : IDisposable
        {
            private readonly BlockingCollection<Action> _queue = new BlockingCollection<Action>();
            private readonly Thread _thread;
            private readonly ManualResetEventSlim _ready = new ManualResetEventSlim(false);
            private int _ownerThreadId;
            private int _sdkBusy;
            private long _totalStaBusyMs;

            public FakeStaHost(int capacity = 32)
            {
                _thread = new Thread(Loop) { IsBackground = true, Name = "TestSdkSta" };
                if (OperatingSystemIsWindows())
                    _thread.SetApartmentState(ApartmentState.STA);
                _thread.Start();
                _ready.Wait(TimeSpan.FromSeconds(5));

                Executor = new SdkExecutor(
                    () => Thread.CurrentThread.ManagedThreadId == Volatile.Read(ref _ownerThreadId),
                    action =>
                    {
                        try { _queue.Add(action); return true; }
                        catch { return false; }
                    },
                    capacity);
            }

            public SdkExecutor Executor { get; }
            public int OwnerThreadId => Volatile.Read(ref _ownerThreadId);
            public bool IsSdkBusy => Volatile.Read(ref _sdkBusy) == 1;
            public long TotalStaBusyMs => Interlocked.Read(ref _totalStaBusyMs);

            public Func<Func<object>, CancellationToken, Task<object>> Marshaler
                => (op, ct) => Executor.InvokeAsync(op, ct);

            private void Loop()
            {
                Volatile.Write(ref _ownerThreadId, Thread.CurrentThread.ManagedThreadId);
                _ready.Set();
                foreach (var action in _queue.GetConsumingEnumerable())
                {
                    var sw = Stopwatch.StartNew();
                    Volatile.Write(ref _sdkBusy, 1);
                    try { action(); }
                    finally
                    {
                        Volatile.Write(ref _sdkBusy, 0);
                        sw.Stop();
                        Interlocked.Add(ref _totalStaBusyMs, sw.ElapsedMilliseconds);
                    }
                }
            }

            private static bool OperatingSystemIsWindows()
                => Environment.OSVersion.Platform == PlatformID.Win32NT;

            public void Dispose()
            {
                Executor.Dispose();
                _queue.CompleteAdding();
                _thread.Join(TimeSpan.FromSeconds(5));
                _queue.Dispose();
                _ready.Dispose();
            }
        }

        private sealed class BlockingFakeRunner : PreviewService.ICliRunner
        {
            private readonly int _sleepMs;
            private readonly ManualResetEventSlim _enteredBrowserPhase;
            private readonly Action<int> _onRunThreadId;
            private readonly Func<bool> _observeSdkBusy;
            public int SdkBusyDuringBrowserCount;
            public int WhichCalls;
            public int VersionCalls;

            public BlockingFakeRunner(
                int sleepMs,
                ManualResetEventSlim enteredBrowserPhase = null,
                Action<int> onRunThreadId = null,
                Func<bool> observeSdkBusy = null)
            {
                _sleepMs = sleepMs;
                _enteredBrowserPhase = enteredBrowserPhase;
                _onRunThreadId = onRunThreadId;
                _observeSdkBusy = observeSdkBusy;
            }

            public PreviewService.CliResult Run(string fileName, string arguments, int timeoutMs)
            {
                _onRunThreadId?.Invoke(Thread.CurrentThread.ManagedThreadId);
                string verb = (arguments ?? "").Split(' ')[0];
                if (verb == "--version")
                {
                    Interlocked.Increment(ref VersionCalls);
                    return new PreviewService.CliResult { ExitCode = 0, StdOut = "1.0.0" };
                }
                if (verb == "open")
                {
                    _enteredBrowserPhase?.Set();
                    if (_observeSdkBusy != null && _observeSdkBusy())
                        Interlocked.Increment(ref SdkBusyDuringBrowserCount);
                    if (_sleepMs > 0) Thread.Sleep(_sleepMs);
                    if (_observeSdkBusy != null && _observeSdkBusy())
                        Interlocked.Increment(ref SdkBusyDuringBrowserCount);
                    return new PreviewService.CliResult { ExitCode = 0, StdOut = "" };
                }
                if (verb == "snapshot")
                {
                    return new PreviewService.CliResult
                    {
                        ExitCode = 0,
                        StdOut = "form with PesCod ano sem aluno fields"
                    };
                }
                return new PreviewService.CliResult { ExitCode = 0, StdOut = "<html></html>" };
            }

            public string Which(string command)
            {
                Interlocked.Increment(ref WhichCalls);
                return "C:/fake/chrome-devtools-axi.cmd";
            }
        }

        private static string TempDir()
        {
            string p = Path.Combine(Path.GetTempPath(), "BrowserMtaTest_" + Guid.NewGuid().ToString("N").Substring(0, 8));
            Directory.CreateDirectory(p);
            return p;
        }

        [Fact]
        public async Task Preview_ReleasesStaDuringTwoSecondBrowserWait_StaCommandFinishesUnder100ms()
        {
            var dir = TempDir();
            var enteredBrowser = new ManualResetEventSlim(false);
            using (var sta = new FakeStaHost())
            {
                var runner = new BlockingFakeRunner(
                    sleepMs: 2000,
                    enteredBrowserPhase: enteredBrowser,
                    observeSdkBusy: () => sta.IsSdkBusy);

                var svc = new PreviewService(
                    objectService: null,
                    buildService: null,
                    runner: runner,
                    configPath: Path.Combine(dir, "preview.config.json"),
                    baselineRootOverride: dir,
                    invokeOnSta: sta.Marshaler);
                svc.SetObjectTypeResolverForTest(_ => "WebPanel");

                var previewTask = Task.Run(() => svc.PreviewAsync(
                    "MyPanel", null, "auto", false, 0, new[] { "html" }, false, false));

                Assert.True(enteredBrowser.Wait(TimeSpan.FromSeconds(5)), "Preview did not enter browser phase");
                Assert.False(previewTask.IsCompleted, "Preview should still be in flight during 2s browser wait");
                Assert.False(sta.IsSdkBusy, "_sdkBusy must not be held during browser wait");

                var kbSw = Stopwatch.StartNew();
                int kbThreadId = await sta.Executor.InvokeAsync(() => Thread.CurrentThread.ManagedThreadId);
                kbSw.Stop();

                Assert.Equal(sta.OwnerThreadId, kbThreadId);
                Assert.True(kbSw.ElapsedMilliseconds < 100,
                    $"Concurrent STA KB command took {kbSw.ElapsedMilliseconds} ms (expected < 100 ms)");
                Assert.False(previewTask.IsCompleted, "STA command should finish while browser command is still in flight");

                var previewResult = await previewTask;
                Assert.Equal("ok", previewResult["status"]?.ToString());
                Assert.Equal(0, runner.SdkBusyDuringBrowserCount);
            }
        }

        [Fact]
        public async Task CrossBrowser_ReleasesStaDuringTwoSecondBrowserWait_StaCommandFinishesUnder100ms()
        {
            var enteredBrowser = new ManualResetEventSlim(false);
            using (var sta = new FakeStaHost())
            {
                bool sawSdkBusyInBrowser = false;
                var runObj = new RunObjectService(objectService: null, kbService: null, previewService: null)
                {
                    WebRootHook = () => "sample_app_env"
                };
                var svc = new CrossBrowserService(
                    runObj,
                    invokeOnSta: sta.Marshaler,
                    browserRunner: async (browser, url, ct) =>
                    {
                        enteredBrowser.Set();
                        if (sta.IsSdkBusy) sawSdkBusyInBrowser = true;
                        await Task.Delay(2000, ct).ConfigureAwait(false);
                        if (sta.IsSdkBusy) sawSdkBusyInBrowser = true;
                        return new JObject { ["browser"] = browser, ["ok"] = true, ["ms"] = 2000 };
                    });

                var crossTask = svc.RunAsync("MyPanel", new JArray("chrome"), null);

                Assert.True(enteredBrowser.Wait(TimeSpan.FromSeconds(5)), "CrossBrowser did not enter browser phase");
                Assert.False(crossTask.IsCompleted, "CrossBrowser should still be in flight during 2s browser wait");
                Assert.False(sta.IsSdkBusy, "_sdkBusy must not be held during cross-browser wait");

                var kbSw = Stopwatch.StartNew();
                int kbThreadId = await sta.Executor.InvokeAsync(() => Thread.CurrentThread.ManagedThreadId);
                kbSw.Stop();

                Assert.Equal(sta.OwnerThreadId, kbThreadId);
                Assert.True(kbSw.ElapsedMilliseconds < 100,
                    $"Concurrent STA KB command took {kbSw.ElapsedMilliseconds} ms (expected < 100 ms)");
                Assert.False(crossTask.IsCompleted, "STA command should finish while cross-browser command is still in flight");

                var response = JObject.Parse(await crossTask);
                Assert.Equal("ok", (string)response["status"]);
                Assert.Equal("CrossBrowserCompleted", (string)response["code"]);
                Assert.False(sawSdkBusyInBrowser);
            }
        }

        [Fact]
        public async Task AllSdkCallbacksRunOnStaOwnerThread_AndBrowserWorkRunsOffSta()
        {
            var dir = TempDir();
            using (var sta = new FakeStaHost())
            {
                int launcherThreadId = -1;
                int findObjectThreadId = -1;
                int buildThreadId = -1;
                int runObjectResolveThreadId = -1;
                var runnerThreadIds = new ConcurrentBag<int>();
                var crossBrowserThreadIds = new ConcurrentBag<int>();

                var runner = new BlockingFakeRunner(
                    sleepMs: 0,
                    onRunThreadId: tid => runnerThreadIds.Add(tid));

                var previewSvc = new PreviewService(
                    objectService: null,
                    buildService: null,
                    runner: runner,
                    configPath: Path.Combine(dir, "preview.config.json"),
                    baselineRootOverride: dir,
                    invokeOnSta: sta.Marshaler);

                previewSvc.SetLauncherResolverForTest(() =>
                {
                    launcherThreadId = Thread.CurrentThread.ManagedThreadId;
                    return "MainWebPanel";
                });
                previewSvc.SetObjectTypeResolverForTest(_ =>
                {
                    findObjectThreadId = Thread.CurrentThread.ManagedThreadId;
                    return "WebPanel";
                });
                previewSvc.SetBuildRunnerForTest(_ =>
                {
                    buildThreadId = Thread.CurrentThread.ManagedThreadId;
                    return "{\"status\":\"Started\"}";
                });

                var previewResult = await Task.Run(() => previewSvc.RunAsync(
                    name: null,
                    parms: null,
                    launcher: "auto",
                    buildFirst: true,
                    waitMs: 0,
                    capture: new[] { "html" }));

                Assert.Equal("ok", previewResult["status"]?.ToString());
                Assert.Equal(sta.OwnerThreadId, launcherThreadId);
                Assert.Equal(sta.OwnerThreadId, findObjectThreadId);
                Assert.Equal(sta.OwnerThreadId, buildThreadId);
                Assert.NotEmpty(runnerThreadIds);
                Assert.All(runnerThreadIds, tid => Assert.NotEqual(sta.OwnerThreadId, tid));

                var runObj = new RunObjectService(objectService: null, kbService: null, previewService: null)
                {
                    WebRootHook = () =>
                    {
                        runObjectResolveThreadId = Thread.CurrentThread.ManagedThreadId;
                        return "sample_app_env";
                    }
                };
                var crossSvc = new CrossBrowserService(
                    runObj,
                    invokeOnSta: sta.Marshaler,
                    browserRunner: (browser, url, ct) =>
                    {
                        crossBrowserThreadIds.Add(Thread.CurrentThread.ManagedThreadId);
                        return Task.FromResult(new JObject { ["browser"] = browser, ["ok"] = true, ["ms"] = 1 });
                    });

                var crossJson = await Task.Run(() => crossSvc.RunAsync("MainWebPanel", new JArray("chrome", "firefox"), null));
                var crossResult = JObject.Parse(crossJson);
                Assert.Equal("ok", (string)crossResult["status"]);
                Assert.Equal(sta.OwnerThreadId, runObjectResolveThreadId);
                Assert.NotEmpty(crossBrowserThreadIds);
                Assert.All(crossBrowserThreadIds, tid => Assert.NotEqual(sta.OwnerThreadId, tid));
            }
        }

        [Fact]
        public void BrowserBurst_DoesNotStarvePingHealthOrCancelOnMtaCommandExecutor()
        {
            using (var releaseBrowsers = new ManualResetEventSlim(false))
            using (var executor = new MtaCommandExecutor(maxConcurrency: 8, queueCapacity: 64))
            {
                Assert.InRange(executor.BrowserConcurrency, 1, executor.Capacity - 1);

                int startedBrowsers = 0;
                int maxConcurrentBrowsers = 0;
                int currentBrowsers = 0;
                var allCapStarted = new ManualResetEventSlim(false);

                // Flood with 12 simultaneous browser commands (exceeding total 8 MTA workers).
                for (int i = 0; i < 12; i++)
                {
                    bool submitted = executor.TrySubmit(() =>
                    {
                        int cur = Interlocked.Increment(ref currentBrowsers);
                        int prev;
                        do
                        {
                            prev = Volatile.Read(ref maxConcurrentBrowsers);
                            if (cur <= prev) break;
                        } while (Interlocked.CompareExchange(ref maxConcurrentBrowsers, cur, prev) != prev);

                        if (Interlocked.Increment(ref startedBrowsers) >= executor.BrowserConcurrency)
                            allCapStarted.Set();

                        releaseBrowsers.Wait(TimeSpan.FromSeconds(10));
                        Interlocked.Decrement(ref currentBrowsers);
                    }, highPriority: false, isBrowser: true);

                    Assert.True(submitted);
                }

                Assert.True(allCapStarted.Wait(TimeSpan.FromSeconds(5)), "Browser slots did not saturate");

                // Submit ping, health, and control/Cancel as high-priority MTA commands while all browser slots are held.
                var priorityDone = new CountdownEvent(3);
                var sw = Stopwatch.StartNew();
                foreach (string cmd in new[] { "ping", "health", "control/Cancel" })
                {
                    bool submitted = executor.TrySubmit(() => priorityDone.Signal(), highPriority: true);
                    Assert.True(submitted, $"Failed to submit {cmd}");
                }

                Assert.True(priorityDone.Wait(TimeSpan.FromMilliseconds(500)),
                    "High-priority MTA commands (ping/health/control/Cancel) were starved by browser burst");
                sw.Stop();
                Assert.True(sw.ElapsedMilliseconds < 250,
                    $"High-priority MTA commands took {sw.ElapsedMilliseconds} ms under browser burst");

                releaseBrowsers.Set();
                Assert.True(Volatile.Read(ref maxConcurrentBrowsers) <= executor.BrowserConcurrency,
                    $"Browser concurrency {maxConcurrentBrowsers} exceeded cap {executor.BrowserConcurrency}");
            }
        }

        [Fact]
        public async Task ConcurrentMtaPreviews_SynchronizeSharedConfigAndCliCache()
        {
            var dir = TempDir();
            var runner = new BlockingFakeRunner(sleepMs: 0);
            var svc = new PreviewService(
                objectService: null,
                buildService: null,
                runner: runner,
                configPath: Path.Combine(dir, "preview.config.json"),
                baselineRootOverride: dir);

            var tasks = Enumerable.Range(0, 8)
                .Select(i => Task.Run(() => svc.PreviewAsync("Panel" + i, null, "auto", false, 0, new[] { "html" }, false, false)))
                .ToArray();

            var results = await Task.WhenAll(tasks);
            Assert.All(results, r => Assert.Equal("ok", r["status"]?.ToString()));
            Assert.Equal(1, runner.WhichCalls);
            Assert.Equal(1, runner.VersionCalls);
        }
    }
}
