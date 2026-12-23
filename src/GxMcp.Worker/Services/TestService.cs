using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Text;
using System.Threading.Tasks;
using Artech.Architecture.Common.Objects;
using Artech.Genexus.Common.Objects;
using Artech.Genexus.Common.Parts;
using GxMcp.Shared;
using GxMcp.Worker.Helpers;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;

namespace GxMcp.Worker.Services
{
    public class TestService
    {
        private readonly KbService _kbService;
        private readonly BuildService _buildService;

        public TestService(KbService kbService, BuildService buildService)
        {
            _kbService = kbService;
            _buildService = buildService;
        }

        // Security: `target` is LLM-controlled and flows into an MSBuild XML
        // document. Unescaped, an attacker could inject arbitrary MSBuild
        // tasks (e.g. <Exec Command="calc"/>) and achieve RCE under the
        // worker's privileges. Validate first, then XML-escape on the way in.
        // The same goes for the KB path — it's derived from the SDK but we
        // still escape to be defensive in depth.
        internal static bool IsSafeTestTarget(string target)
        {
            return GxTestSupport.IsSafeTestTarget(target);
        }

        public string RunTest(string target)
        {
            return RunTests(target, null);
        }

        public string RunTests(string target, IEnumerable<string> targets)
        {
            try
            {
                if (!GxTestSupport.TryNormalizeTargets(target, targets, out var normalizedTargets, out var validationError))
                {
                    return "{\"status\":\"Error\",\"code\":\"InvalidTarget\"," +
                        "\"error\":\"" + CommandDispatcher.EscapeJsonString(validationError ?? "Invalid test target.") + "\"}";
                }

                string targetSummary = string.Join(";", normalizedTargets);
                var kb = _kbService.GetKB();
                Logger.Info(string.Format("Preparing to run tests: {0}", targetSummary));

                string kbPath = _buildService.GetKBPath();
                string gxPath = GeneXusInstallPath.Resolve();
                string gxTestProject = ResolveGxTestProject(gxPath);
                if (gxTestProject == null)
                {
                    return Models.McpResponse.Err(
                        code: "GXtestNotInstalled",
                        message: "GXtest is not installed in " + (gxPath ?? "the GeneXus installation") + " (no GXtest.msbuild), so there is nothing to run the tests with.",
                        hint: "Install GXtest for this GeneXus version. GeneXus X Evolution 3 does not ship it.",
                        target: targetSummary);
                }
                string msbuildPath = _buildService.MsBuildPath;
                if (string.IsNullOrEmpty(msbuildPath) || !File.Exists(msbuildPath))
                {
                    return Models.McpResponse.Err(
                        code: "MsBuildNotFound",
                        message: "No MSBuild.exe was found to run GXtest.",
                        hint: "Install the .NET Framework 4.x MSBuild or Visual Studio Build Tools.",
                        target: targetSummary);
                }

                var batches = GxTestSupport.BuildTestBatches(normalizedTargets);
                var allResults = new List<GxTestResultEntry>();
                var combinedStdout = new StringBuilder();
                var combinedStderr = new StringBuilder();
                var totalStopwatch = Stopwatch.StartNew();

                foreach (var batch in batches)
                {
                    string batchTargetArg = string.Join(";", batch);
                    // GXtest's own project opens the KB and runs RunTests with its defaults; each
                    // batch target list is validated by IsSafeTestTarget, so it is safe as a property.
                    Logger.Info(string.Format("Running GXtest via MSBuild for {0}...", batchTargetArg));

                    DateTime batchStartUtc = DateTime.UtcNow;
                    var batchStopwatch = Stopwatch.StartNew();

                    var startInfo = new ProcessStartInfo
                    {
                        FileName = msbuildPath,
                        Arguments = BuildGxTestArguments(gxTestProject, kbPath, batchTargetArg),
                        WorkingDirectory = gxPath,
                        RedirectStandardOutput = true,
                        RedirectStandardError = true,
                        UseShellExecute = false,
                        CreateNoWindow = true
                    };

                    string stdout;
                    string stderr;
                    int exitCode;
                    using (var process = Process.Start(startInfo))
                    {
                        var stderrTask = Task.Run(() => process.StandardError.ReadToEnd());
                        stdout = process.StandardOutput.ReadToEnd();
                        stderr = stderrTask.GetAwaiter().GetResult();
                        process.WaitForExit();
                        exitCode = process.ExitCode;
                    }

                    batchStopwatch.Stop();

                    if (combinedStdout.Length > 0 && !string.IsNullOrEmpty(stdout)) combinedStdout.AppendLine();
                    combinedStdout.Append(stdout);

                    if (combinedStderr.Length > 0 && !string.IsNullOrEmpty(stderr)) combinedStderr.AppendLine();
                    combinedStderr.Append(stderr);

                    var reportFiles = DiscoverRecentReportFiles(kbPath, batchStartUtc);
                    var batchResults = GxTestSupport.ParseResults(
                        batch,
                        stdout,
                        stderr,
                        exitCode,
                        batchStopwatch.ElapsedMilliseconds,
                        reportFiles);
                    allResults.AddRange(batchResults);
                }

                totalStopwatch.Stop();

                var response = GxTestSupport.BuildStructuredResponse(
                    allResults,
                    combinedStdout.ToString(),
                    combinedStderr.ToString(),
                    batches.Count,
                    totalStopwatch.ElapsedMilliseconds);

                return response.ToString(Formatting.None);
            }
            catch (Exception ex)
            {
                Logger.Error(string.Format("Test execution error: {0}", ex.Message));
                return "{\"status\":\"Error\",\"message\":\"" + CommandDispatcher.EscapeJsonString(ex.Message) + "\"}";
            }
        }

        private static IReadOnlyList<string> DiscoverRecentReportFiles(string kbPath, DateTime sinceUtc)
        {
            var found = new List<string>();
            if (string.IsNullOrWhiteSpace(kbPath)) return found;

            try
            {
                string resultsDir = Path.Combine(kbPath, "TestResults");
                if (!Directory.Exists(resultsDir)) return found;

                DateTime threshold = sinceUtc.AddSeconds(-2);
                foreach (var file in Directory.EnumerateFiles(resultsDir, "*.*", SearchOption.AllDirectories))
                {
                    string ext = Path.GetExtension(file) ?? string.Empty;
                    if (!ext.Equals(".xml", StringComparison.OrdinalIgnoreCase)
                        && !ext.Equals(".json", StringComparison.OrdinalIgnoreCase))
                    {
                        continue;
                    }

                    DateTime lastWriteUtc = File.GetLastWriteTimeUtc(file);
                    if (lastWriteUtc >= threshold)
                    {
                        found.Add(file);
                    }
                }
            }
            catch
            {
                // Defensive: report discovery must never fail the test run.
            }

            return found;
        }

        /// <summary>The GXtest project a GeneXus install ships, or null when GXtest is not installed.</summary>
        internal static string ResolveGxTestProject(string gxPath)
        {
            if (string.IsNullOrWhiteSpace(gxPath)) return null;
            string project = Path.Combine(gxPath, "GXtest.msbuild");
            return File.Exists(project) ? project : null;
        }

        internal static string BuildGxTestArguments(string gxTestProject, string kbPath, string target)
        {
            return GxTestSupport.BuildGxTestArguments(gxTestProject, kbPath, target);
        }
    }
}
