using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Threading;
using GxMcp.TestSupport;
using GxMcp.Worker.Services;
using Newtonsoft.Json.Linq;
using Xunit;

namespace GxMcp.Worker.Tests
{
    // genexus_lifecycle action=reorg_script from the moment the Worker starts MSBuild to the task's ending.
    // A batch file stands in for MSBuild.exe: it prints what a run prints and leaves the files a run leaves,
    // in a synthetic Knowledge Base layout under the test's own temporary directory. Nothing here opens a
    // Knowledge Base or starts GeneXus.
    public class ReorgScriptRunTests : IDisposable
    {
        private const string StartLine = "  [GXMCP-REORG-SCRIPT] phase=reorganize-start";
        private const string SectionLine = "  >SReorganize Task:-:Reorganize Task";
        private const string SectionEndLine = "  >E0Reorganize Task";
        private const string FailIfReorgLine = "  >RReorganization not executed because FailIfReorg was set.";

        private static string EnvironmentLine(string name) => "  [GXMCP-REORG-SCRIPT] environment=" + name;
        private static string GeneratorLine(string name) => "  [GXMCP-REORG-SCRIPT] reorganization-generator=" + name;

        private const string SampleScript =
            "CREATE TABLE [Invoice] ([InvoiceId] INT NOT NULL, [InvoiceDate] DATETIME NOT NULL, PRIMARY KEY([InvoiceId]))\r\n"
            + "CREATE NONCLUSTERED INDEX [IINVOICE1] ON [Invoice] ([InvoiceDate])\r\n";

        // Where the stand-in writes, from the folder it runs in (a sibling of the Knowledge Base folder).
        private const string ScriptUnderRoot = @"SampleKb\NetModel\web\ReorganizationScript.txt";
        private const string ImpactUnderRoot = @"SampleKb\user01\MDL002\GEN41\";

        // About one second, and far longer than any limit a test here sets.
        private const string Pause = "ping -n 2 127.0.0.1 >nul";
        private const string Hang = "ping -n 21 127.0.0.1 >nul";

        private static readonly Encoding Ascii = new ASCIIEncoding();

        private readonly string _root;
        private readonly string _kb;
        private readonly string _scriptPath;
        private readonly string _impactFolder;
        private readonly string _tools;
        private readonly string _export;
        private readonly string _previousLogDirectory;
        private readonly int _previousOutputDrain;
        private readonly int _previousWatchdogSettle;
        private readonly List<string> _projectFiles = new List<string>();

        public ReorgScriptRunTests()
        {
            string root = Path.Combine(Path.GetTempPath(), "gxmcp-reorg-run-" + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(root);
            _root = Path.GetFullPath(root);
            _kb = Path.Combine(_root, "SampleKb");
            _scriptPath = Path.Combine(_root, ScriptUnderRoot);
            _impactFolder = Path.Combine(_root, ImpactUnderRoot);
            _tools = Path.Combine(_root, "tools");
            _export = Path.Combine(_root, "export");
            Directory.CreateDirectory(Path.GetDirectoryName(_scriptPath));
            Directory.CreateDirectory(_impactFolder);
            Directory.CreateDirectory(_tools);

            // The run's full output goes where GXMCP_LOG_DIR says. The Worker's own log keeps the folder it
            // resolved before this test changed the variable.
            GC.KeepAlive(GxMcp.Worker.Helpers.Logger.LogDirectory);
            _previousLogDirectory = Environment.GetEnvironmentVariable("GXMCP_LOG_DIR");
            Environment.SetEnvironmentVariable("GXMCP_LOG_DIR", Path.Combine(_root, "logs"));

            // Both waits end as soon as what they wait for happens; the generous limits only keep a busy
            // machine from turning a slow start into another verdict.
            _previousOutputDrain = BuildService.ReorgScriptOutputDrainMs;
            _previousWatchdogSettle = BuildService.ReorgScriptWatchdogSettleMs;
            BuildService.ReorgScriptOutputDrainMs = 30000;
            BuildService.ReorgScriptWatchdogSettleMs = 30000;
        }

        public void Dispose()
        {
            BuildService.ReorgScriptOutputDrainMs = _previousOutputDrain;
            BuildService.ReorgScriptWatchdogSettleMs = _previousWatchdogSettle;
            Environment.SetEnvironmentVariable("GXMCP_LOG_DIR", _previousLogDirectory);
            // A failed assertion must not leave the gate held for the tests that follow.
            if (ImpactAnalysisGate.Holder != null) ImpactAnalysisGate.Exit();
            foreach (string project in _projectFiles)
            {
                try { File.Delete(project); } catch { }
            }
            try { File.WriteAllText(Path.Combine(_tools, "go.txt"), "go"); } catch { }
            try { Directory.Delete(_root, true); } catch { }
        }

        // ---------- helpers ----------

        // The stand-in for MSBuild.exe. It ignores its arguments and says, through a file, that it started.
        private string StandIn(params string[] body)
        {
            string path = Path.Combine(_tools, "msbuild-" + Guid.NewGuid().ToString("N").Substring(0, 8) + ".cmd");
            var lines = new List<string> { "@echo off", "echo started> \"%~dp0started.txt\"" };
            lines.AddRange(body);
            File.WriteAllText(path, string.Join("\r\n", lines) + "\r\n", Ascii);
            return path;
        }

        // A step that prints these lines. They hold '>' and brackets, so they are typed from a file, not echoed.
        private string Printed(string name, params string[] lines)
        {
            File.WriteAllText(Path.Combine(_tools, name), string.Join("\r\n", lines) + "\r\n", Ascii);
            return "type \"%~dp0" + name + "\"";
        }

        // A step that writes a file as the run would: created by the stand-in, at the moment it runs.
        private string Writes(string sourceName, string content, string destinationUnderRoot)
        {
            File.WriteAllText(Path.Combine(_tools, sourceName), content, Ascii);
            return "type \"%~dp0" + sourceName + "\" > \"%~dp0..\\" + destinationUnderRoot + "\"";
        }

        private string Head(string environment = "NetModel") =>
            Printed("head.txt", EnvironmentLine(environment), GeneratorLine("Default"), StartLine, SectionLine);

        private string Tail() => Printed("tail.txt", FailIfReorgLine, SectionEndLine);

        private string WritesScript() => Writes("script.src", SampleScript, ScriptUnderRoot);

        private static string ConversionXml(string table) =>
            "<ReorgSpec><Table><TableName>" + table + "</TableName></Table><ReorgCode>new</ReorgCode><ReorgMsg>"
            + table + " is new</ReorgMsg><Statements /><Warnings /><Errors /></ReorgSpec>\r\n";

        private static BuildService.BuildTaskStatus NewTask(string outputDirectory = null)
        {
            return new BuildService.BuildTaskStatus
            {
                TaskId = "reorg-run-" + Guid.NewGuid().ToString("N").Substring(0, 12),
                Action = ReorgScriptExport.WorkerAction,
                Status = "Running",
                Phase = "Starting",
                StartedAt = DateTime.UtcNow,
                Environment = "NetModel",
                ReorgScriptRequest = new ReorgScriptRequest { OutputDirectory = outputDirectory }
            };
        }

        private void RunPhase(BuildService.BuildTaskStatus status, string standIn, int timeoutSec = 60)
        {
            var service = new BuildService();
            service.SetMsBuildForTest(standIn, _tools);
            string project = null;
            try
            {
                service.RunReorgScriptPhase(
                    status, ReorgScriptExport.WorkerAction, new List<string>(), _kb, timeoutSec,
                    out project, out int _, out DateTime _);
            }
            finally
            {
                if (project != null) _projectFiles.Add(project);
            }
        }

        private static bool WaitFor(Func<bool> condition, int milliseconds)
        {
            var waited = Stopwatch.StartNew();
            while (waited.ElapsedMilliseconds < milliseconds)
            {
                if (condition()) return true;
                Thread.Sleep(25);
            }
            return condition();
        }

        private bool StandInStarted() => File.Exists(Path.Combine(_tools, "started.txt"));

        // ---------- a run that ends on its own ----------

        [Fact]
        public void A_run_that_stops_at_FailIfReorg_ends_the_task_with_its_script_its_tables_and_the_export()
        {
            // An impact file an earlier analysis left a moment ago: by its time alone it would pass for this run's.
            File.WriteAllText(Path.Combine(_impactFolder, "LeftoverConversion.xml"), ConversionXml("Leftover"), Ascii);
            string standIn = StandIn(
                Head("DiskModel"),
                WritesScript(),
                Writes("conversion.src", ConversionXml("Invoice"), ImpactUnderRoot + "InvoiceConversion.xml"),
                Tail(),
                "exit /b 1");
            var status = NewTask(_export);

            RunPhase(status, standIn);

            // The script exists, so the task succeeded, whatever MSBuild returned.
            Assert.Equal("Succeeded", status.Status);
            Assert.Equal(0, status.ExitCode);
            Assert.Equal(1, status.MsBuildExitCode);
            Assert.Null(status.FailureOrigin);
            Assert.Null(status.PhaseFailure);

            JObject report = status.ReorgScript;
            Assert.Equal(ReorgScriptStatus.ScriptGenerated, (string)report["status"]);
            Assert.Null(report["code"]);
            Assert.Equal(1, (int)report["msBuildExitCode"]);
            Assert.Equal("FailIfReorg", (string)report["stoppedBy"]);
            Assert.Equal("Default", (string)report["reorganizationGenerator"]);
            // The environment is the one the run found active, not the one this session had.
            Assert.Equal("DiskModel", (string)report["environment"]);
            Assert.Equal("NetModel", (string)report["sessionEnvironment"]);
            Assert.Equal(_scriptPath, (string)report["script"]["path"], ignoreCase: true);
            Assert.Equal(SampleScript, (string)report["script"]["text"]);

            // Only what the run wrote is its impact: the file that was already there is not.
            JToken table = Assert.Single((JArray)report["tables"]);
            Assert.Equal("Invoice", (string)table["table"]);
            Assert.False((bool)report["tablesIncomplete"]);

            string copy = (string)report["export"]["script"];
            Assert.Equal(_export, Path.GetDirectoryName(copy), ignoreCase: true);
            Assert.Matches(@"^SampleKb_DiskModel_\d{8}-\d{6}_reorganization\.sql$", Path.GetFileName(copy));
            Assert.Equal(File.ReadAllBytes(_scriptPath), File.ReadAllBytes(copy));
            Assert.True(File.Exists((string)report["export"]["impact"]));

            // The gate the run held is free again, and the whole output is on disk for the hints that point at it.
            Assert.Null(ImpactAnalysisGate.Holder);
            Assert.Equal(Path.Combine(_root, "logs"), Path.GetDirectoryName(status.FullLogPath), ignoreCase: true);
            Assert.Contains(StartLine.Trim(), File.ReadAllText(status.FullLogPath));
        }

        [Fact]
        public void The_last_lines_of_a_run_are_read_before_the_verdict_even_when_they_come_after_the_process_ended()
        {
            // The process the Worker started ends at once; something it started still holds its output and
            // only then writes the script and prints the lines the verdict is read from.
            File.WriteAllText(
                Path.Combine(_tools, "late.cmd"),
                string.Join("\r\n", "@echo off", Pause, WritesScript(), Tail()) + "\r\n",
                Ascii);
            string standIn = StandIn(
                Head(),
                "start \"\" /b cmd /c \"\"%~dp0late.cmd\"\"",
                "exit /b 1");
            var status = NewTask();

            RunPhase(status, standIn);

            Assert.Equal(ReorgScriptStatus.ScriptGenerated, (string)status.ReorgScript["status"]);
            Assert.Equal("FailIfReorg", (string)status.ReorgScript["stoppedBy"]);
            Assert.Equal("Succeeded", status.Status);
        }

        // ---------- a run that is stopped ----------

        [Fact]
        public void A_run_that_outlives_the_build_timeout_is_stopped_and_what_it_left_is_not_reported()
        {
            string standIn = StandIn(Head(), WritesScript(), Hang, Tail(), "exit /b 1");
            var status = NewTask(_export);

            RunPhase(status, standIn, timeoutSec: 2);

            Assert.Equal("Failed", status.Status);
            Assert.Equal("reorg_script_failed", status.FailureOrigin);
            Assert.Equal("terminated", status.ChildProcessState);
            Assert.Null(status.WatchdogTriggered);
            Assert.Equal(ReorgScriptStatus.Failed, (string)status.ReorgScript["status"]);
            Assert.Equal(ReorgScriptCodes.TimedOut, (string)status.ReorgScript["code"]);
            Assert.Equal((string)status.ReorgScript["message"], status.Error);
            // The script the run had already written is there, and is not handed over as a result.
            Assert.True(File.Exists(_scriptPath));
            Assert.Null(status.ReorgScript["script"]);
            Assert.Null(status.ReorgScript["export"]);
            Assert.False(Directory.Exists(_export));
            Assert.Null(ImpactAnalysisGate.Holder);
        }

        [Fact]
        public void A_run_the_wall_clock_watchdog_stops_keeps_the_watchdogs_diagnosis_and_reports_no_script()
        {
            string standIn = StandIn(Head(), WritesScript(), Hang, Tail(), "exit /b 1");
            var status = NewTask(_export);

            using (BuildService.StartWallClockWatchdogTimer(status, 2))
                RunPhase(status, standIn);

            Assert.Equal("Failed", status.Status);
            Assert.True(status.WatchdogTriggered);
            Assert.Equal("wall-clock", status.WatchdogType);
            Assert.StartsWith("watchdog", status.FailureOrigin);
            Assert.StartsWith("Build timed out after 2s", status.Error);
            // The task's error is the watchdog's; the report says what that means for the script.
            Assert.Equal(ReorgScriptStatus.Failed, (string)status.ReorgScript["status"]);
            Assert.Equal(ReorgScriptCodes.TimedOut, (string)status.ReorgScript["code"]);
            Assert.True(File.Exists(_scriptPath));
            Assert.Null(status.ReorgScript["script"]);
            Assert.Null(status.ReorgScript["export"]);
            Assert.False(Directory.Exists(_export));
        }

        [Fact]
        public void A_watchdog_that_stopped_the_run_writes_the_tasks_ending_before_the_verdict_is_read()
        {
            string standIn = StandIn(Head(), WritesScript(), Hang, Tail(), "exit /b 1");
            var status = NewTask(_export);
            // A watchdog that takes its time between stopping the process and writing the task's ending:
            // the run's own thread sees the process gone long before.
            var watchdog = new Thread(() =>
            {
                if (!WaitFor(() => StandInStarted() && File.Exists(_scriptPath) && status.Process != null, 30000)) return;
                status.WatchdogKillRequested = true;
                BuildService.KillProcessTree(status.Process);
                Thread.Sleep(1500);
                BuildService.TrySetWatchdogFailure(
                    status, phase => "Stopped by the test's watchdog at phase '" + phase + "'.", killRequested: true);
            });
            watchdog.Start();

            RunPhase(status, standIn);
            Assert.True(watchdog.Join(30000), "the test's watchdog did not finish");

            Assert.Equal("Failed", status.Status);
            Assert.True(status.WatchdogTriggered);
            Assert.StartsWith("watchdog", status.FailureOrigin);
            Assert.StartsWith("Stopped by the test's watchdog", status.Error);
            Assert.Equal(ReorgScriptCodes.TimedOut, (string)status.ReorgScript["code"]);
            Assert.Null(status.ReorgScript["script"]);
            Assert.False(Directory.Exists(_export));
        }

        [Fact]
        public void A_run_a_watchdog_stopped_is_cut_short_even_if_the_watchdog_never_wrote_the_tasks_ending()
        {
            // The run printed everything a clean stop prints and wrote its script, then went on working. A
            // watchdog says it is stopping the process, stops it, and never gets to write the task's ending.
            string standIn = StandIn(
                Head(), WritesScript(), Tail(), "echo printed> \"%~dp0printed.txt\"", Hang, "exit /b 1");
            var status = NewTask(_export);
            BuildService.ReorgScriptWatchdogSettleMs = 300;
            var watchdog = new Thread(() =>
            {
                if (!WaitFor(() => File.Exists(Path.Combine(_tools, "printed.txt")) && status.Process != null, 30000)) return;
                status.WatchdogKillRequested = true;
                BuildService.KillProcessTree(status.Process);
            });
            watchdog.Start();

            RunPhase(status, standIn);
            Assert.True(watchdog.Join(30000), "the test's watchdog did not finish");

            // What the run left looks like a clean stop; it is still a run that was cut short.
            Assert.True(status.WatchdogKillRequested);
            Assert.Equal("Failed", status.Status);
            Assert.Equal("reorg_script_failed", status.FailureOrigin);
            Assert.Equal(ReorgScriptCodes.TimedOut, (string)status.ReorgScript["code"]);
            Assert.True(File.Exists(_scriptPath));
            Assert.Null(status.ReorgScript["script"]);
            Assert.Null(status.ReorgScript["export"]);
            Assert.False(Directory.Exists(_export));
        }

        [Fact]
        public void A_watchdog_says_it_is_stopping_the_process_before_it_does()
        {
            // The run's own thread tells a watchdog's stop from the process ending on its own by this flag,
            // so it has to be up before the process can be seen gone.
            string source = RepoSource.WithoutComments("src", "GxMcp.Worker", "Services", "BuildService.cs");
            string[] watchdogs =
            {
                "internal static System.Threading.Timer StartWallClockWatchdogTimer(BuildTaskStatus status, int timeoutSec)",
                "internal static System.Threading.Timer StartNoProgressWatchdogTimer(BuildTaskStatus status)"
            };
            foreach (string watchdog in watchdogs)
            {
                string body = SourceAssert.MethodBody(source, watchdog);
                Assert.Equal(1, SourceAssert.Count(body, "KillProcessTree("));
                Assert.Matches(@"status\.WatchdogKillRequested = true;\s+KillProcessTree\(p\);", body);
            }
        }

        // ---------- one impact analysis at a time ----------

        [Fact]
        public void A_request_that_meets_another_impact_analysis_ends_at_once_and_starts_no_process()
        {
            string standIn = StandIn("exit /b 0");
            var status = NewTask(_export);
            Assert.True(ImpactAnalysisGate.TryEnter("reorg_preview", 0), "the gate was left held by something else");
            try
            {
                var waited = Stopwatch.StartNew();
                RunPhase(status, standIn);

                // It has no process a cancel could stop, so it does not wait for the other analysis.
                Assert.True(waited.ElapsedMilliseconds < 5000, "the request waited " + waited.ElapsedMilliseconds + " ms for the other analysis");
                Assert.Equal("Failed", status.Status);
                Assert.Equal(ReorgScriptCodes.Busy, (string)status.ReorgScript["code"]);
                Assert.Equal("reorg_script_failed", status.FailureOrigin);
                Assert.Equal((string)status.ReorgScript["message"], status.Error);
                Assert.Equal(1, status.ExitCode);
                Assert.Null(status.MsBuildExitCode);
                Assert.Equal("none", status.ChildProcessState);
                Assert.Equal("Done", status.Phase);
                // Nothing ran: no stage is confirmed, no project was written, no process was started.
                Assert.Empty(status.ConfirmedStages);
                Assert.Empty(_projectFiles);
                Assert.False(StandInStarted());
                Assert.False(Directory.Exists(_export));
                // The analysis that was under way still holds the gate: the refused request did not release it.
                Assert.Equal("reorg_preview", ImpactAnalysisGate.Holder);
            }
            finally
            {
                if (ImpactAnalysisGate.Holder == "reorg_preview") ImpactAnalysisGate.Exit();
            }
        }

        [Fact]
        public void A_task_that_already_ended_keeps_its_ending_when_another_analysis_is_under_way()
        {
            // A cancel that reached the task before it got to the gate.
            string standIn = StandIn("exit /b 0");
            var status = NewTask(_export);
            status.Status = "Cancelled";
            status.Phase = "Done";
            status.Error = "Cancelled by the caller.";
            Assert.True(ImpactAnalysisGate.TryEnter("reorg_preview", 0), "the gate was left held by something else");
            try
            {
                RunPhase(status, standIn);

                Assert.Equal("Cancelled", status.Status);
                Assert.Equal("Cancelled by the caller.", status.Error);
                Assert.Null(status.ReorgScript);
                Assert.Null(status.FailureOrigin);
                Assert.Null(status.ExitCode);
                Assert.False(StandInStarted());
            }
            finally
            {
                if (ImpactAnalysisGate.Holder == "reorg_preview") ImpactAnalysisGate.Exit();
            }
        }

        [Fact]
        public void A_run_that_could_not_be_started_leaves_the_gate_free()
        {
            var status = NewTask();

            Assert.ThrowsAny<Exception>(() => RunPhase(status, Path.Combine(_tools, "no-such-msbuild.exe")));

            Assert.Null(ImpactAnalysisGate.Holder);
            Assert.True(ImpactAnalysisGate.TryEnter("reorg_preview", 0));
            ImpactAnalysisGate.Exit();
        }

        [Fact]
        public void While_the_run_is_under_way_an_impact_analysis_of_this_Worker_is_turned_away()
        {
            // The stand-in works until it is told to go on (or gives up after about forty seconds).
            string standIn = StandIn(
                Head(),
                "set n=0",
                ":wait",
                "if exist \"%~dp0go.txt\" goto go",
                "set /a n+=1",
                "if %n% geq 40 exit /b 9",
                Pause,
                "goto wait",
                ":go",
                WritesScript(),
                Tail(),
                "exit /b 1");
            var status = NewTask();
            Exception failure = null;
            var run = new Thread(() =>
            {
                try { RunPhase(status, standIn); }
                catch (Exception ex) { failure = ex; }
            });
            run.Start();
            try
            {
                Assert.True(WaitFor(StandInStarted, 30000), "the stand-in did not start");

                Assert.Equal("reorg_script", ImpactAnalysisGate.Holder);
                var refused = Assert.Throws<ImpactAnalysisBusyException>(() => ImpactAnalysisGate.Run("reorg_preview", () => 0));
                Assert.Equal("reorg_script", refused.Holder);
                Assert.Contains("(reorg_script)", refused.Message);
                // Being turned away took nothing from the run.
                Assert.Equal("reorg_script", ImpactAnalysisGate.Holder);
            }
            finally
            {
                File.WriteAllText(Path.Combine(_tools, "go.txt"), "go");
                run.Join(60000);
            }

            Assert.Null(failure);
            Assert.Equal("Succeeded", status.Status);
            Assert.Equal(ReorgScriptStatus.ScriptGenerated, (string)status.ReorgScript["status"]);
            Assert.Null(ImpactAnalysisGate.Holder);
        }

        [Fact]
        public void A_reorg_script_task_reaches_MSBuild_only_through_the_gate()
        {
            string source = RepoSource.WithoutComments("src", "GxMcp.Worker", "Services", "BuildService.cs");

            string runBuild = SourceAssert.MethodBody(
                source, "private void RunBuild(BuildTaskStatus status, string action, List<string> targets)");
            Assert.Matches(
                @"if \(!handledInProcess && ReorgScriptExport\.IsAction\(action\)\)\s+RunReorgScriptPhase\(status, action, targets, kbPath, timeoutSec, out tempFile, out reapPid, out reapStart\);\s+else if \(!handledInProcess\)\s+RunExternalMsBuildPhase\(",
                runBuild);
            Assert.Equal(1, SourceAssert.Count(runBuild, "RunExternalMsBuildPhase("));
        }
    }
}
