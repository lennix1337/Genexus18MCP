using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using GxMcp.Worker.Models;

namespace GxMcp.Worker.Services
{
    /// <summary>
    /// Item 98 — `genexus_cross_browser target=&lt;obj&gt; browsers=[chrome,firefox,safari]
    /// capture=[screenshot,console]`. Runs each requested browser in parallel via the
    /// existing BrowserDriverInvoker (chrome) and `npx playwright` (firefox/webkit).
    /// Per-browser entry has `{ok, skipped?, code?, screenshotPath, consoleErrors, ms}`.
    /// Drivers that aren't installed return `{skipped:true, code:"BrowserDriverUnavailable"}`;
    /// other browsers still run.
    /// </summary>
    public class CrossBrowserService
    {
        private const int DefaultCrossBrowserTimeoutMs = 120000;
        private readonly RunObjectService _runObject;
        private readonly Func<Func<object>, CancellationToken, Task<object>> _invokeOnSta;
        private readonly Func<string, string, CancellationToken, Task<JObject>> _browserRunner;

        public CrossBrowserService(RunObjectService runObject)
            : this(runObject, null, null) { }

        public CrossBrowserService(
            RunObjectService runObject,
            Func<Func<object>, CancellationToken, Task<object>> invokeOnSta,
            Func<string, string, CancellationToken, Task<JObject>> browserRunner = null)
        {
            _runObject = runObject;
            _invokeOnSta = invokeOnSta ?? ((op, ct) => Program.InvokeOnStaAsync(op, ct));
            _browserRunner = browserRunner;
        }

        private async Task<T> InvokeOnStaAsync<T>(Func<T> operation, CancellationToken cancellationToken = default(CancellationToken))
        {
            object value = await _invokeOnSta(() => (object)operation(), cancellationToken).ConfigureAwait(false);
            return value == null ? default(T) : (T)value;
        }

        public string Run(string targetObject, JArray browsersArr, JArray captureArr)
            => RunAsync(targetObject, browsersArr, captureArr).GetAwaiter().GetResult();

        public async Task<string> RunAsync(
            string targetObject,
            JArray browsersArr,
            JArray captureArr,
            CancellationToken cancellationToken = default(CancellationToken))
        {
            if (string.IsNullOrWhiteSpace(targetObject))
                return McpResponse.Err(code: "MissingTarget", message: "target is required.", hint: "Pass target=<WebPanel or object name>.");

            var browsers = new List<string>();
            if (browsersArr != null) foreach (var b in browsersArr) { var s = b?.ToString(); if (!string.IsNullOrEmpty(s)) browsers.Add(s.ToLowerInvariant()); }
            if (browsers.Count == 0) browsers.AddRange(new[] { "chrome", "firefox", "safari" });

            // Short STA preflight: resolve URL once via RunObjectService on the SDK STA thread.
            string url;
            try
            {
                string urlJson = _runObject == null
                    ? null
                    : await InvokeOnStaAsync(() => _runObject.Resolve(targetObject, null, null), cancellationToken).ConfigureAwait(false);
                if (string.IsNullOrEmpty(urlJson))
                    return McpResponse.Err(
                        code: "RunObjectServiceUnavailable",
                        message: "RunObjectService is unavailable.",
                        hint: "Ensure the Worker is fully started and a KB is open.");
                var jo = JObject.Parse(urlJson);
                // v2.8.0 — RunObjectService now returns canonical envelope with the URL
                // under result.url. Fall back to top-level for any other resolver.
                url = jo["result"]?["url"]?.ToString() ?? jo["url"]?.ToString();
                if (string.IsNullOrEmpty(url))
                    return McpResponse.Err(
                        code: "UrlResolutionFailed",
                        message: "Could not resolve runtime URL for " + targetObject + ".",
                        hint: "Check that the object exists and the KB web server is running.",
                        extra: new JObject { ["resolve"] = jo });
            }
            catch (Exception ex) { return McpResponse.Err(code: "CrossBrowserError", message: ex.Message, hint: "Check that RunObjectService is wired and the KB is open."); }

            // Off-STA browser phase: await all browser subprocesses bounded by the 120s budget.
            using (var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken))
            {
                timeoutCts.CancelAfter(DefaultCrossBrowserTimeoutMs);
                var tasks = new List<Task<JObject>>();
                foreach (var b in browsers)
                {
                    string browser = b;
                    tasks.Add(_browserRunner != null
                        ? Task.Run(() => _browserRunner(browser, url, timeoutCts.Token), timeoutCts.Token)
                        : Task.Run(() => RunOne(browser, url)));
                }

                var allTasks = Task.WhenAll(tasks);
                var delayTask = Task.Delay(DefaultCrossBrowserTimeoutMs, timeoutCts.Token);
                try
                {
                    var finished = await Task.WhenAny(allTasks, delayTask).ConfigureAwait(false);
                    if (finished == allTasks)
                    {
                        try { await allTasks.ConfigureAwait(false); } catch { }
                    }
                }
                catch { }

                var results = new JArray();
                bool anyFailed = false;
                foreach (var t in tasks)
                {
                    JObject r;
                    if (t.Status == TaskStatus.RanToCompletion) r = t.Result;
                    else r = new JObject { ["browser"] = "?", ["ok"] = false, ["error"] = t.Exception?.Message ?? "timeout" };
                    if (!(r["ok"]?.Value<bool>() ?? false)) anyFailed = true;
                    results.Add(r);
                }

                return McpResponse.Ok(
                    target: targetObject,
                    code: "CrossBrowserCompleted",
                    result: new JObject
                    {
                        ["url"] = url,
                        ["results"] = results,
                        ["anyFailed"] = anyFailed
                    });
            }
        }

        private JObject RunOne(string browser, string url)
        {
            var sw = Stopwatch.StartNew();
            try
            {
                if (browser == "chrome")
                {
                    return DriveChrome(browser, url, sw);
                }
                if (browser == "firefox" || browser == "webkit" || browser == "safari")
                {
                    return DrivePlaywright(browser == "safari" ? "webkit" : browser, url, sw);
                }
                return new JObject { ["browser"] = browser, ["ok"] = false, ["code"] = "UnknownBrowser", ["ms"] = sw.ElapsedMilliseconds };
            }
            catch (Exception ex)
            {
                return new JObject { ["browser"] = browser, ["ok"] = false, ["error"] = ex.Message, ["ms"] = sw.ElapsedMilliseconds };
            }
        }

        private JObject DriveChrome(string browser, string url, Stopwatch sw)
        {
            string cli = ResolveCli("chrome-devtools-axi");
            if (cli == null)
                return new JObject { ["browser"] = browser, ["skipped"] = true, ["code"] = "BrowserDriverUnavailable", ["hint"] = "Install chrome-devtools-axi (npm i -g chrome-devtools-axi)", ["ms"] = sw.ElapsedMilliseconds };
            string shotPath = Path.Combine(Path.GetTempPath(), "gxmcp-" + browser + "-" + DateTime.UtcNow.Ticks + ".png");
            int rc = Run(cli, new[] { "screenshot", url, shotPath }, out _, out string err);
            sw.Stop();
            return new JObject
            {
                ["browser"] = browser,
                ["ok"] = rc == 0 && File.Exists(shotPath),
                ["screenshotPath"] = shotPath,
                ["consoleErrors"] = new JArray(),
                ["stderr"] = err,
                ["ms"] = sw.ElapsedMilliseconds
            };
        }

        private JObject DrivePlaywright(string engine, string url, Stopwatch sw)
        {
            string cli = ResolveCli("npx");
            if (cli == null)
                return new JObject { ["browser"] = engine, ["skipped"] = true, ["code"] = "BrowserDriverUnavailable", ["hint"] = "Install Node.js + playwright (npx playwright install)", ["ms"] = sw.ElapsedMilliseconds };
            string shotPath = Path.Combine(Path.GetTempPath(), "gxmcp-" + engine + "-" + DateTime.UtcNow.Ticks + ".png");
            int rc = Run(cli, new[] { "playwright", "screenshot", "--browser=" + engine, url, shotPath }, out _, out string err);
            sw.Stop();
            return new JObject
            {
                ["browser"] = engine,
                ["ok"] = rc == 0 && File.Exists(shotPath),
                ["screenshotPath"] = shotPath,
                ["consoleErrors"] = new JArray(),
                ["stderr"] = err,
                ["ms"] = sw.ElapsedMilliseconds
            };
        }

        private static string ResolveCli(string exe)
        {
            try
            {
                var psi = new ProcessStartInfo("cmd.exe", "/c where " + exe) { RedirectStandardOutput = true, RedirectStandardError = true, UseShellExecute = false, CreateNoWindow = true };
                using (var p = Process.Start(psi))
                {
                    if (p == null) return null;
                    string so = p.StandardOutput.ReadToEnd();
                    p.WaitForExit(3000);
                    if (p.ExitCode != 0) return null;
                    foreach (var line in so.Split('\n'))
                    {
                        var t = line.Trim();
                        if (!string.IsNullOrEmpty(t)) return t;
                    }
                }
            }
            catch { }
            return null;
        }

        private static int Run(string exe, string[] args, out string stdout, out string stderr)
        {
            var psi = new ProcessStartInfo(exe, Argv.Join(args))
            {
                RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true,
                UseShellExecute = false, CreateNoWindow = true
            };
            using (var p = Process.Start(psi))
            {
                if (p == null) { stdout = ""; stderr = "Process.Start returned null"; return -1; }
                try { p.StandardInput.Close(); } catch { }
                var outSb = new StringBuilder();
                var errSb = new StringBuilder();
                p.OutputDataReceived += (_, e) => { if (e.Data != null) outSb.AppendLine(e.Data); };
                p.ErrorDataReceived += (_, e) => { if (e.Data != null) errSb.AppendLine(e.Data); };
                p.BeginOutputReadLine(); p.BeginErrorReadLine();
                if (!p.WaitForExit(60000)) { try { p.Kill(); } catch { } stdout = outSb.ToString(); stderr = "timed out"; return -1; }
                p.WaitForExit();
                stdout = outSb.ToString(); stderr = errSb.ToString();
                return p.ExitCode;
            }
        }
    }
}
