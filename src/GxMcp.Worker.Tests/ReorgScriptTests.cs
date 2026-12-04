using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Text;
using System.Xml.Linq;
using GxMcp.Worker.Services;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using Xunit;

namespace GxMcp.Worker.Tests
{
    // genexus_lifecycle action=reorg_script on the Worker side: the MSBuild project it runs, the verdict it
    // reads from what the run left behind, the export, and the refusals that keep it from running at all.
    // Every folder here is a synthetic Knowledge Base layout under the test's own temporary directory.
    public class ReorgScriptTests : IDisposable
    {
        private static readonly XNamespace Ms = "http://schemas.microsoft.com/developer/msbuild/2003";

        private const string StartLine = "  [GXMCP-REORG-SCRIPT] phase=reorganize-start";
        private const string SucceededLine = "  [GXMCP-REORG-SCRIPT] phase=reorganize-succeeded";
        private const string SectionLine = "  >SReorganize Task:-:Reorganize Task";
        private const string FailIfReorgLine = "  >RReorganization not executed because FailIfReorg was set.";
        private const string CloudRefusalLine =
            @"C:\work\reorg.proj(9,5): error : [GXMCP-REORG-SCRIPT] refused=deploy-to-cloud [C:\work\reorg.proj]";
        private const string VersionRefusalLine =
            @"C:\work\reorg.proj(5,5): error : [GXMCP-REORG-SCRIPT] refused=unsupported-version [C:\work\reorg.proj]";

        private const string SampleScript =
            "CREATE TABLE [Invoice] ([InvoiceId] INT NOT NULL, [InvoiceDate] DATETIME NOT NULL, PRIMARY KEY([InvoiceId]))\r\n"
            + "ALTER TABLE [Customer] ADD [CustomerNote] NVARCHAR(40) NOT NULL CONSTRAINT CustomerNoteDEFAULT DEFAULT ''\r\n"
            + "CREATE NONCLUSTERED INDEX [IINVOICE1] ON [Invoice] ([InvoiceDate])\r\n";

        private readonly string _root;
        private readonly string _kb;
        private readonly string _webFolder;
        private readonly DateTime _started;

        public ReorgScriptTests()
        {
            string root = Path.Combine(Path.GetTempPath(), "gxmcp-reorg-script-" + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(root);
            // The temporary folder can come in its short (8.3) form; the paths the code reports are the full ones.
            _root = Path.GetFullPath(root);
            _kb = Path.Combine(_root, "SampleKb");
            _webFolder = Path.Combine(_kb, "NetModel", "web");
            Directory.CreateDirectory(_webFolder);
            // The run "started" a minute ago, so a file written now is unmistakably this run's.
            _started = DateTime.UtcNow.AddMinutes(-1);
        }

        public void Dispose()
        {
            try { Directory.Delete(_root, true); } catch { }
        }

        // ---------- helpers ----------

        private static string Lines(params string[] lines) => string.Join("\r\n", lines) + "\r\n";

        private string WriteScript(string folder, string text = SampleScript, DateTime? writtenUtc = null)
        {
            Directory.CreateDirectory(folder);
            string path = Path.Combine(folder, ReorgScriptExport.ScriptFileName);
            File.WriteAllText(path, text, new UTF8Encoding(false));
            if (writtenUtc.HasValue) File.SetLastWriteTimeUtc(path, writtenUtc.Value);
            return path;
        }

        private static string ConversionXml(
            string table, string code = "new", string message = null, string needsProgram = null,
            IEnumerable<string> statements = null, IEnumerable<string> warnings = null, IEnumerable<string> errors = null)
        {
            var root = new XElement("ReorgSpec",
                new XElement("Table", new XElement("TableName", table)),
                new XElement("ReorgCode", code),
                new XElement("ReorgMsg", message ?? (table + " is new")));
            if (needsProgram != null) root.Add(new XElement("NeedReorganizationProgram", needsProgram));
            root.Add(new XElement("Statements", (statements ?? new string[0]).Select(s => new XElement("Statement", s))));
            root.Add(new XElement("Warnings", (warnings ?? new string[0]).Select(w => new XElement("Warning", w))));
            root.Add(new XElement("Errors", (errors ?? new string[0]).Select(e => new XElement("Error", e))));
            return root.ToString();
        }

        private string WriteConversion(string table, string xml = null, DateTime? writtenUtc = null)
        {
            string folder = Path.Combine(_kb, "user01", "MDL002", "GEN41");
            Directory.CreateDirectory(folder);
            string path = Path.Combine(folder, table + "Conversion.xml");
            File.WriteAllText(path, xml ?? ConversionXml(table), new UTF8Encoding(false));
            if (writtenUtc.HasValue) File.SetLastWriteTimeUtc(path, writtenUtc.Value);
            return path;
        }

        private ReorgScriptEvaluation Run(string output, int? exitCode = 1, string outputDirectory = null)
        {
            return new ReorgScriptEvaluation
            {
                Output = output,
                ExitCode = exitCode,
                KbPath = _kb,
                Environment = "NetModel",
                GeneratorOutputPath = _webFolder,
                RunStartedUtc = _started,
                NowLocal = new DateTime(2026, 12, 4, 15, 30, 45),
                Request = new ReorgScriptRequest { OutputDirectory = outputDirectory }
            };
        }

        private static string StoppedOutput(params string[] extra)
            => Lines(new[] { StartLine, SectionLine }.Concat(extra).Concat(new[] { FailIfReorgLine, "  >E0Reorganize Task" }).ToArray());

        private static string SucceededOutput() => Lines(StartLine, SectionLine, "  >E1Reorganize Task", SucceededLine);

        private static XDocument Project(bool evolution3 = false) =>
            XDocument.Parse(BuildService.BuildExternalProjectXml(
                @"C:\GX\Genexus.Tasks.targets", @"C:\KB\Sample", ReorgScriptExport.WorkerAction, new List<string>(), null, evolution3));

        private static List<XElement> ExecuteTasks(XDocument project) =>
            project.Descendants(Ms + "Target").First(t => (string)t.Attribute("Name") == "Execute").Elements().ToList();

        // ---------- the project MSBuild runs ----------

        [Fact]
        public void The_project_runs_one_task_that_does_work_and_it_cannot_execute_the_reorganization()
        {
            var tasks = ExecuteTasks(Project());

            var reorganize = Assert.Single(tasks, t => t.Name.LocalName == "Reorganize");
            Assert.Equal("true", (string)reorganize.Attribute("FailIfReorg"));
            Assert.Equal("true", (string)reorganize.Attribute("DoNotExecuteReorg"));
            Assert.Equal("IDE", (string)reorganize.Attribute("Output"));

            // Nothing that builds, deploys, installs the database or specifies objects belongs in this project.
            string[] allowed = { "OpenKnowledgeBase", "GetGeneratorProperty", "Error", "Message", "Reorganize", "CloseKnowledgeBase", "OnError" };
            Assert.All(tasks, t => Assert.Contains(t.Name.LocalName, allowed));
            Assert.DoesNotContain(Project().Descendants(), e => e.Name.LocalName is "CheckAndInstallDatabase" or "BuildAll"
                or "BuildOne" or "RebuildAll" or "IdeWebBuildAndDeploy" or "SpecifyOneOnly" or "SpecifyAll" or "Run" or "GxMcpBuildNoReorg");
        }

        [Fact]
        public void The_project_reads_Deploy_to_cloud_first_and_stops_unless_it_is_No()
        {
            var tasks = ExecuteTasks(Project());
            var names = tasks.Select(t => t.Name.LocalName).ToList();

            int read = names.IndexOf("GetGeneratorProperty");
            int stop = names.IndexOf("Error");
            int reorganize = names.IndexOf("Reorganize");
            Assert.True(read >= 0 && stop > read && reorganize > stop, "Deploy to cloud must be read and judged before Reorganize: " + string.Join(",", names));

            Assert.Equal("DEPLOY_CLOUD", (string)tasks[read].Attribute("Name"));
            var output = Assert.Single(tasks[read].Elements());
            Assert.Equal("PropertyValue", (string)output.Attribute("TaskParameter"));
            Assert.Equal(ReorgScriptExport.DeployToCloudProperty, (string)output.Attribute("PropertyName"));

            // The guard lets the run go on only for the literal value No; an unread value is not No.
            Assert.Equal("'$(" + ReorgScriptExport.DeployToCloudProperty + ")' != 'No'", (string)tasks[stop].Attribute("Condition"));
            Assert.Equal("[GXMCP-REORG-SCRIPT] refused=deploy-to-cloud", (string)tasks[stop].Attribute("Text"));
        }

        [Fact]
        public void The_project_brackets_Reorganize_with_the_two_markers_the_verdict_reads()
        {
            var tasks = ExecuteTasks(Project());
            int reorganize = tasks.FindIndex(t => t.Name.LocalName == "Reorganize");

            Assert.Equal("Message", tasks[reorganize - 1].Name.LocalName);
            Assert.Equal("[GXMCP-REORG-SCRIPT] phase=reorganize-start", (string)tasks[reorganize - 1].Attribute("Text"));
            Assert.Equal("Message", tasks[reorganize + 1].Name.LocalName);
            Assert.Equal("[GXMCP-REORG-SCRIPT] phase=reorganize-succeeded", (string)tasks[reorganize + 1].Attribute("Text"));
            // The Knowledge Base is released whether the task ends well or in error.
            Assert.Equal("CloseKnowledgeBase", tasks[reorganize + 2].Name.LocalName);
            Assert.Equal("OnError", tasks.Last().Name.LocalName);
        }

        [Fact]
        public void On_Evolution_3_the_project_only_refuses_because_its_Reorganize_cannot_be_held_back()
        {
            var project = Project(evolution3: true);
            var tasks = ExecuteTasks(project);

            Assert.DoesNotContain(project.Descendants(), e => e.Name.LocalName is "Reorganize" or "GetGeneratorProperty" or "GxMcpBuildNoReorg");
            var refusal = Assert.Single(tasks, t => t.Name.LocalName == "Error");
            Assert.Null(refusal.Attribute("Condition"));
            Assert.Equal("[GXMCP-REORG-SCRIPT] refused=unsupported-version", (string)refusal.Attribute("Text"));
            Assert.DoesNotContain(project.Root!.Elements(), e => e.Name.LocalName == "UsingTask");
        }

        [Fact]
        public void MSBuild_runs_the_project_on_a_single_node()
        {
            Assert.Contains(" /m:1 ", BuildService.BuildMsBuildArguments(ReorgScriptExport.WorkerAction, @"C:\work\reorg.proj"));
            Assert.Contains(" /m ", BuildService.BuildMsBuildArguments("Build", @"C:\work\build.proj"));
        }

        // ---------- the verdict ----------

        [Fact]
        public void A_script_generated_and_stopped_by_FailIfReorg_is_reported_as_pending_and_never_executed()
        {
            string script = WriteScript(_webFolder);
            WriteConversion("Invoice", ConversionXml("Invoice", needsProgram: "False",
                statements: new[] { "CREATE TABLE [Invoice] ([InvoiceId] INT NOT NULL)" }));

            var outcome = ReorgScriptExport.Evaluate(Run(StoppedOutput()));

            Assert.True(outcome.Succeeded);
            Assert.Equal(ReorgScriptStatus.ScriptGenerated, outcome.Status);
            Assert.Null(outcome.Code);
            JObject report = outcome.Report;
            Assert.Equal("ScriptGenerated", (string)report["status"]);
            Assert.False((bool)report["reorganizationExecuted"]);
            Assert.True((bool)report["reorganizationPending"]);
            Assert.Equal("FailIfReorg", (string)report["stoppedBy"]);
            Assert.True((bool)report["programCompiled"]);
            Assert.Equal("NetModel", (string)report["environment"]);
            Assert.Equal(1, (int)report["msbuildExitCode"]);
            Assert.Null(report["code"]);
            Assert.Null(report["export"]);

            JObject described = (JObject)report["script"];
            byte[] bytes = File.ReadAllBytes(script);
            Assert.Equal(script, (string)described["path"]);
            Assert.Equal(bytes.Length, (int)described["bytes"]);
            Assert.Equal(ReorgScriptExport.Sha256(bytes), (string)described["sha256"]);
            Assert.Equal(3, (int)described["lines"]);
            Assert.Equal(SampleScript, (string)described["text"]);
            Assert.False((bool)described["textTruncated"]);
            Assert.Equal(1, (int)described["statements"]["createTable"]);
            Assert.Equal(1, (int)described["statements"]["alterTable"]);
            Assert.Equal(1, (int)described["statements"]["createIndex"]);

            JObject table = (JObject)Assert.Single((JArray)report["tables"]);
            Assert.Equal("Invoice", (string)table["table"]);
            Assert.False((bool)table["needsConversionProgram"]);
            Assert.Equal(1, (int)table["statementCount"]);
            Assert.Equal(1, (int)report["tablesTotal"]);
        }

        [Fact]
        public void Without_the_FailIfReorg_line_the_script_is_reported_but_compilation_is_not_claimed()
        {
            WriteScript(_webFolder);
            string output = Lines(StartLine, SectionLine, "  >RError in reorganization", "  >E0Reorganize Task");

            var outcome = ReorgScriptExport.Evaluate(Run(output));

            Assert.Equal(ReorgScriptStatus.ScriptGenerated, outcome.Status);
            Assert.True((bool)outcome.Report["reorganizationPending"]);
            Assert.Equal(JTokenType.Null, outcome.Report["stoppedBy"].Type);
            Assert.Equal(JTokenType.Null, outcome.Report["programCompiled"].Type);
            Assert.Contains("before the reorganization programs were confirmed to compile", outcome.Message);
        }

        [Fact]
        public void A_run_stopped_by_the_timeout_reports_no_script_even_if_one_is_on_disk()
        {
            WriteScript(_webFolder);
            var run = Run(StoppedOutput());
            run.TimedOut = true;

            var outcome = ReorgScriptExport.Evaluate(run);

            Assert.False(outcome.Succeeded);
            Assert.Equal(ReorgScriptStatus.Failed, outcome.Status);
            Assert.Equal(ReorgScriptCodes.TimedOut, outcome.Code);
            Assert.Null(outcome.Report["script"]);
            Assert.Equal(JTokenType.Null, outcome.Report["reorganizationPending"].Type);
            Assert.False((bool)outcome.Report["reorganizationExecuted"]);
        }

        [Fact]
        public void The_Deploy_to_cloud_stop_is_a_refusal_and_reports_no_script()
        {
            WriteScript(_webFolder);

            var outcome = ReorgScriptExport.Evaluate(Run(Lines("  >SOpen Knowledge Base Task:-:Open", CloudRefusalLine)));

            Assert.False(outcome.Succeeded);
            Assert.Equal(ReorgScriptStatus.Refused, outcome.Status);
            Assert.Equal(ReorgScriptCodes.DeployToCloud, outcome.Code);
            Assert.Equal("ReorgScriptDeployToCloud", (string)outcome.Report["code"]);
            Assert.Contains("Deploy to cloud", outcome.Hint);
            Assert.Null(outcome.Report["script"]);
        }

        [Fact]
        public void The_unsupported_version_stop_is_a_refusal()
        {
            var outcome = ReorgScriptExport.Evaluate(Run(Lines(VersionRefusalLine)));

            Assert.Equal(ReorgScriptStatus.Refused, outcome.Status);
            Assert.Equal(ReorgScriptCodes.NotSupported, outcome.Code);
            Assert.Contains("reorg_preview", outcome.Hint);
        }

        [Fact]
        public void A_run_that_never_reached_the_analysis_is_NotStarted_whatever_is_on_disk()
        {
            WriteScript(_webFolder);
            WriteConversion("Invoice");

            var outcome = ReorgScriptExport.Evaluate(Run(Lines("  >SOpen Knowledge Base Task:-:Open", "  >E0Open Knowledge Base Task")));

            Assert.Equal(ReorgScriptStatus.Failed, outcome.Status);
            Assert.Equal(ReorgScriptCodes.NotStarted, outcome.Code);
            Assert.Null(outcome.Report["script"]);
            Assert.Null(outcome.Report["tables"]);
        }

        [Theory]
        // The marker inside another line (a quoted project line, a log excerpt) is not the marker.
        [InlineData("  >LMessage text: [GXMCP-REORG-SCRIPT] phase=reorganize-start")]
        [InlineData("  [GXMCP-REORG-SCRIPT] phase=reorganize-started")]
        // A refusal is only what MSBuild reports as an error, not the text of the project.
        [InlineData("  Text=\"[GXMCP-REORG-SCRIPT] refused=deploy-to-cloud\"")]
        public void Only_the_exact_marker_lines_count(string line)
        {
            WriteScript(_webFolder);

            var outcome = ReorgScriptExport.Evaluate(Run(Lines(line, SectionLine, FailIfReorgLine)));

            Assert.Equal(ReorgScriptCodes.NotStarted, outcome.Code);
        }

        [Theory]
        // The task succeeded only when MSBuild printed the project's last Message as a line of its own:
        // the same text inside another line (an echo of the project, a longer phase name) is not it.
        [InlineData("  >LMessage text: [GXMCP-REORG-SCRIPT] phase=reorganize-succeeded")]
        [InlineData("  [GXMCP-REORG-SCRIPT] phase=reorganize-succeeded-with-warnings")]
        public void Only_the_exact_success_line_means_the_task_succeeded(string line)
        {
            // Neither a script nor an impact file: taken as success, this run would answer "nothing to reorganize".
            var outcome = ReorgScriptExport.Evaluate(Run(Lines(StartLine, SectionLine, "  >E0Reorganize Task", line)));

            Assert.False(outcome.Succeeded);
            Assert.Equal(ReorgScriptStatus.Failed, outcome.Status);
            Assert.Equal(ReorgScriptCodes.NotGenerated, outcome.Code);
            Assert.Equal(JTokenType.Null, outcome.Report["reorganizationPending"].Type);
        }

        [Fact]
        public void Success_with_no_table_listed_means_nothing_to_reorganize()
        {
            // An impact file and a script left by an earlier analysis do not belong to this run.
            DateTime before = _started.AddMinutes(-30);
            WriteConversion("Invoice", writtenUtc: before);
            WriteScript(_webFolder, writtenUtc: before);

            var outcome = ReorgScriptExport.Evaluate(Run(SucceededOutput(), exitCode: 0));

            Assert.True(outcome.Succeeded);
            Assert.Equal(ReorgScriptStatus.NoReorganizationNeeded, outcome.Status);
            Assert.False((bool)outcome.Report["reorganizationPending"]);
            Assert.False((bool)outcome.Report["reorganizationExecuted"]);
            Assert.Equal(0, (int)outcome.Report["tablesTotal"]);
            Assert.Empty((JArray)outcome.Report["tables"]);
            Assert.Null(outcome.Report["script"]);
            Assert.Equal(0, (int)outcome.Report["msbuildExitCode"]);
        }

        [Fact]
        public void Success_with_tables_listed_is_not_reported_as_nothing_to_reorganize()
        {
            WriteConversion("Invoice", ConversionXml("Invoice", code: "upd", message: "Invoice has a new description",
                needsProgram: "False", statements: new[] { "sp_rename 'Invoice.InvoiceNote', 'InvoiceRemark'" }));

            var outcome = ReorgScriptExport.Evaluate(Run(SucceededOutput(), exitCode: 0));

            Assert.True(outcome.Succeeded);
            Assert.Equal(ReorgScriptStatus.ImpactWithoutReorganization, outcome.Status);
            Assert.False((bool)outcome.Report["reorganizationPending"]);
            Assert.Null(outcome.Report["script"]);
            Assert.Null(outcome.Report["export"]);
            Assert.Equal("Invoice", (string)outcome.Report["tables"][0]["table"]);
            Assert.Contains("listed 1 table(s)", outcome.Message);
            Assert.Contains("no script", outcome.Message);
        }

        [Fact]
        public void An_impact_without_reorganization_exports_only_the_impact_report()
        {
            string exportFolder = Path.Combine(_root, "release");
            WriteConversion("Invoice", ConversionXml("Invoice", code: "upd",
                statements: new[] { "sp_rename 'Invoice.InvoiceNote', 'InvoiceRemark'" }));

            var outcome = ReorgScriptExport.Evaluate(Run(SucceededOutput(), exitCode: 0, outputDirectory: exportFolder));

            Assert.True(outcome.Succeeded);
            Assert.Equal(ReorgScriptStatus.ImpactWithoutReorganization, outcome.Status);
            JObject export = (JObject)outcome.Report["export"];
            Assert.Equal(JTokenType.Null, export["script"].Type);
            string impactPath = (string)export["impact"];
            Assert.Equal(Path.Combine(exportFolder, "SampleKb_NetModel_20261204-153045_impact.json"), impactPath);
            Assert.Equal(new[] { impactPath }, Directory.GetFiles(exportFolder));

            JObject impact = JObject.Parse(File.ReadAllText(impactPath));
            Assert.Equal(JTokenType.Null, impact["script"].Type);
            Assert.False((bool)impact["reorganizationPending"]);
            Assert.Equal("sp_rename 'Invoice.InvoiceNote', 'InvoiceRemark'", (string)impact["tables"][0]["statements"][0]);
        }

        [Fact]
        public void Success_without_any_sign_of_the_analysis_is_not_taken_as_an_answer()
        {
            var outcome = ReorgScriptExport.Evaluate(Run(Lines(StartLine, SucceededLine), exitCode: 0));

            Assert.False(outcome.Succeeded);
            Assert.Equal(ReorgScriptStatus.Failed, outcome.Status);
            Assert.Equal(ReorgScriptCodes.Unverified, outcome.Code);
            Assert.Equal(JTokenType.Null, outcome.Report["reorganizationPending"].Type);
        }

        [Fact]
        public void A_failed_analysis_with_no_script_says_how_many_tables_carry_errors()
        {
            WriteConversion("Invoice", ConversionXml("Invoice", errors: new[] { "Attribute InvoiceTotal cannot be converted." }));
            WriteConversion("Customer");
            string output = Lines(StartLine, SectionLine, "  >RError in some table", "  >E0Reorganize Task");

            var outcome = ReorgScriptExport.Evaluate(Run(output));

            Assert.False(outcome.Succeeded);
            Assert.Equal(ReorgScriptStatus.Failed, outcome.Status);
            Assert.Equal(ReorgScriptCodes.NotGenerated, outcome.Code);
            Assert.Contains("1 table(s) carry errors", outcome.Message);
            JObject first = (JObject)outcome.Report["tableMessages"][0];
            Assert.Equal("Invoice", (string)first["table"]);
            Assert.Equal("error", (string)first["severity"]);
            Assert.Equal(JTokenType.Null, outcome.Report["reorganizationPending"].Type);
        }

        [Fact]
        public void A_missing_run_is_a_failure_not_an_exception()
        {
            var outcome = ReorgScriptExport.Evaluate(null);

            Assert.False(outcome.Succeeded);
            Assert.Equal(ReorgScriptCodes.NotStarted, outcome.Code);
        }

        [Fact]
        public void An_evaluation_that_could_not_read_the_run_is_a_failure()
        {
            var outcome = ReorgScriptExport.EvaluationFailed(1, "access denied");

            Assert.False(outcome.Succeeded);
            Assert.Equal(ReorgScriptStatus.Failed, outcome.Status);
            Assert.Equal(ReorgScriptCodes.Unverified, outcome.Code);
            Assert.Contains("access denied", outcome.Message);
            Assert.False((bool)outcome.Report["reorganizationExecuted"]);
        }

        // ---------- which script is this run's ----------

        [Theory]
        [InlineData(-1, true)]    // inside the tolerance for coarse timestamps
        [InlineData(-30, false)]  // left by an earlier run
        public void Only_a_script_written_since_the_run_started_is_this_runs_script(int secondsFromStart, bool expected)
        {
            WriteScript(_webFolder, writtenUtc: _started.AddSeconds(secondsFromStart));

            var outcome = ReorgScriptExport.Evaluate(Run(StoppedOutput()));

            Assert.Equal(expected, outcome.Succeeded);
            Assert.Equal(expected ? null : ReorgScriptCodes.NotGenerated, outcome.Code);
        }

        [Fact]
        public void The_path_this_runs_output_names_wins_over_a_newer_script_elsewhere()
        {
            string named = WriteScript(Path.Combine(_kb, "OtherModel", "web"), "CREATE TABLE [Named] ([Id] INT NOT NULL)\r\n", _started.AddSeconds(5));
            WriteScript(_webFolder, writtenUtc: _started.AddSeconds(40));
            // The SDK prints the path with doubled backslashes.
            string logged = "  >LGenerating reorganization script " + named.Replace(@"\", @"\\") + " ...";

            string found = ReorgScriptExport.FindFreshScript(StoppedOutput(logged), _kb, _webFolder, _started);

            Assert.Equal(named, found);
        }

        [Theory]
        // The line the SDK prints: relative to the Knowledge Base folder, every backslash doubled.
        [InlineData(@"  >L[13700] Generating to OtherModel\\web\\ReorganizationScript.txt")]
        [InlineData(@"  >LWriting OtherModel\web\ReorganizationScript.txt")]
        public void A_relative_path_in_the_output_is_read_from_the_Knowledge_Base_folder(string logged)
        {
            string named = WriteScript(Path.Combine(_kb, "OtherModel", "web"), writtenUtc: _started.AddSeconds(5));
            WriteScript(_webFolder, writtenUtc: _started.AddSeconds(40));

            string found = ReorgScriptExport.FindFreshScript(StoppedOutput(logged), _kb, _webFolder, _started);

            Assert.Equal(named, found);
        }

        [Theory]
        [InlineData(@"  >L[13700] Generating to NetModel\\web\\ReorganizationScript.txt", @"NetModel\web\ReorganizationScript.txt")]
        // A network path keeps the two backslashes that open it once the doubling is undone.
        [InlineData(@"  >LGenerating reorganization script \\\\fileserver\\kbs\\Sample\\NetModel\\web\\ReorganizationScript.txt ...",
            @"\\fileserver\kbs\Sample\NetModel\web\ReorganizationScript.txt")]
        [InlineData(@"  >LSaved ""D:\\kbs\\Sample\\NetModel\\web\\ReorganizationScript.txt"".", @"D:\kbs\Sample\NetModel\web\ReorganizationScript.txt")]
        public void The_script_path_is_taken_from_its_output_line_with_the_doubled_backslashes_undone(string line, string expected)
        {
            string output = Lines(SectionLine, "  >LCreating reorganization programs", line, "  >E0Reorganize Task");

            Assert.Equal(new[] { expected }, ReorgScriptExport.ScriptPathsInOutput(output).ToArray());
        }

        [Fact]
        public void The_active_environments_output_folder_wins_over_a_newer_script_found_by_scanning()
        {
            string own = WriteScript(_webFolder, writtenUtc: _started.AddSeconds(5));
            WriteScript(Path.Combine(_kb, "OtherModel", "web"), writtenUtc: _started.AddSeconds(40));

            Assert.Equal(own, ReorgScriptExport.FindFreshScript(StoppedOutput(), _kb, _webFolder, _started));
        }

        [Fact]
        public void With_nothing_naming_it_the_script_is_found_by_a_shallow_scan_of_the_Knowledge_Base()
        {
            string scanned = WriteScript(Path.Combine(_kb, "OtherModel", "web"));

            Assert.Equal(scanned, ReorgScriptExport.FindFreshScript(StoppedOutput(), _kb, null, _started));
            Assert.Null(ReorgScriptExport.FindFreshScript(StoppedOutput(), null, null, _started));
        }

        [Fact]
        public void A_stale_script_named_in_the_output_does_not_hide_the_fresh_one()
        {
            string stale = WriteScript(Path.Combine(_kb, "OtherModel", "web"), writtenUtc: _started.AddMinutes(-30));
            string fresh = WriteScript(_webFolder);

            string found = ReorgScriptExport.FindFreshScript(
                StoppedOutput("  >LSee " + stale.Replace(@"\", @"\\")), _kb, _webFolder, _started);

            Assert.Equal(fresh, found);
        }

        // ---------- the export ----------

        [Fact]
        public void The_export_is_a_byte_copy_of_the_script_plus_the_complete_impact_report()
        {
            // Bytes that are not valid UTF-8 (an ANSI-encoded comment) must survive the copy untouched.
            byte[] scriptBytes = Encoding.ASCII.GetBytes("/* cria").Concat(new byte[] { 0xE7, 0xE3 })
                .Concat(Encoding.ASCII.GetBytes("o */\r\nCREATE TABLE [Invoice] ([InvoiceId] INT NOT NULL)\r\n")).ToArray();
            string script = Path.Combine(_webFolder, ReorgScriptExport.ScriptFileName);
            File.WriteAllBytes(script, scriptBytes);
            string longStatement = "ALTER TABLE [Invoice] ADD " + string.Join(", ", Enumerable.Range(1, 60).Select(i => "[InvoiceExtra" + i + "] NVARCHAR(40)"));
            WriteConversion("Invoice", ConversionXml("Invoice", needsProgram: "True", statements: new[] { longStatement },
                warnings: new[] { new string('w', 900) }));
            string exportFolder = Path.Combine(_root, "release", "2026-12");

            var outcome = ReorgScriptExport.Evaluate(Run(StoppedOutput(), outputDirectory: exportFolder));

            Assert.True(outcome.Succeeded);
            JObject export = (JObject)outcome.Report["export"];
            string scriptCopy = (string)export["script"];
            string impactPath = (string)export["impact"];
            Assert.Equal(exportFolder, (string)export["directory"]);
            Assert.Equal(Path.Combine(exportFolder, "SampleKb_NetModel_20261204-153045_reorganization.sql"), scriptCopy);
            Assert.Equal(Path.Combine(exportFolder, "SampleKb_NetModel_20261204-153045_impact.json"), impactPath);
            Assert.Equal(scriptBytes, File.ReadAllBytes(scriptCopy));
            Assert.Equal(scriptBytes, File.ReadAllBytes(script));

            JObject impact = JObject.Parse(File.ReadAllText(impactPath));
            Assert.Equal("SampleKb", (string)impact["knowledgeBase"]);
            Assert.Equal("NetModel", (string)impact["environment"]);
            Assert.False((bool)impact["reorganizationExecuted"]);
            Assert.True((bool)impact["reorganizationPending"]);
            Assert.Equal("FailIfReorg", (string)impact["stoppedBy"]);
            Assert.Equal(Path.GetFileName(scriptCopy), (string)impact["script"]["file"]);
            Assert.Equal(ReorgScriptExport.Sha256(scriptBytes), (string)impact["script"]["sha256"]);
            Assert.Equal(scriptBytes.Length, (int)impact["script"]["bytes"]);
            // The file carries every statement and message in full; the inline report only counts and shortens.
            Assert.Equal(longStatement, (string)impact["tables"][0]["statements"][0]);
            Assert.Equal(900, ((string)impact["tables"][0]["warnings"][0]).Length);
            Assert.True((bool)impact["tables"][0]["needsConversionProgram"]);
            Assert.Null(outcome.Report["tables"][0]["statements"]);
            Assert.Equal(ReorgScriptExport.InlineMessageLength, ((string)outcome.Report["tableMessages"][0]["message"]).Length);
        }

        [Fact]
        public void A_second_export_in_the_same_second_never_overwrites_the_first()
        {
            WriteScript(_webFolder, "CREATE TABLE [First] ([Id] INT NOT NULL)\r\n");
            string exportFolder = Path.Combine(_root, "release");
            var first = ReorgScriptExport.Evaluate(Run(StoppedOutput(), outputDirectory: exportFolder));
            string firstCopy = (string)first.Report["export"]["script"];
            byte[] firstBytes = File.ReadAllBytes(firstCopy);

            WriteScript(_webFolder, "CREATE TABLE [Second] ([Id] INT NOT NULL)\r\n");
            var second = ReorgScriptExport.Evaluate(Run(StoppedOutput(), outputDirectory: exportFolder));

            Assert.True(second.Succeeded);
            string secondCopy = (string)second.Report["export"]["script"];
            Assert.Equal(Path.Combine(exportFolder, "SampleKb_NetModel_20261204-153045-2_reorganization.sql"), secondCopy);
            Assert.Equal(Path.Combine(exportFolder, "SampleKb_NetModel_20261204-153045-2_impact.json"), (string)second.Report["export"]["impact"]);
            Assert.Equal(firstBytes, File.ReadAllBytes(firstCopy));
            Assert.Contains("[Second]", File.ReadAllText(secondCopy));
            Assert.Equal(4, Directory.GetFiles(exportFolder).Length);
        }

        [Fact]
        public void A_script_rewritten_while_it_is_exported_is_not_left_behind_as_the_reported_one()
        {
            string script = WriteScript(_webFolder, "CREATE TABLE [First] ([Id] INT NOT NULL)\r\n");
            JObject described = ReorgScriptExport.DescribeScript(script);
            // The file changes after the report described it and before the copy is made.
            File.WriteAllText(script, "CREATE TABLE [Second] ([Id] INT NOT NULL)\r\n", new UTF8Encoding(false));
            string exportFolder = Path.Combine(_root, "release");

            var failure = Assert.Throws<IOException>(() => ReorgScriptExport.Export(
                script, described, new JObject(), new List<ReorgScriptTable>(), Run(StoppedOutput(), outputDirectory: exportFolder)));

            Assert.Contains("does not match the generated script", failure.Message);
            Assert.Contains("the copy was removed", failure.Message);
            // Neither the mismatched copy nor an impact report that would describe it stays in the folder.
            Assert.Empty(Directory.GetFiles(exportFolder));
        }

        [Fact]
        public void An_export_that_cannot_be_written_fails_the_task_and_still_says_where_the_script_is()
        {
            string script = WriteScript(_webFolder);
            // A file where a folder is needed: the export folder cannot be created.
            string blocker = Path.Combine(_root, "blocker");
            File.WriteAllText(blocker, "x");

            var outcome = ReorgScriptExport.Evaluate(Run(StoppedOutput(), outputDirectory: Path.Combine(blocker, "release")));

            Assert.False(outcome.Succeeded);
            Assert.Equal(ReorgScriptStatus.ScriptGenerated, outcome.Status);
            Assert.Equal(ReorgScriptCodes.ExportFailed, outcome.Code);
            Assert.Equal(script, (string)outcome.Report["script"]["path"]);
            Assert.False(string.IsNullOrWhiteSpace((string)outcome.Report["export"]["error"]));
            Assert.Contains("script.path", outcome.Hint);
        }

        [Theory]
        [InlineData("Sample KB", "Sample-KB")]
        [InlineData("a/b:c*d", "a-b-c-d")]
        [InlineData("  ", "kb")]
        [InlineData(null, "kb")]
        [InlineData("...", "kb")]
        public void Names_become_safe_file_name_parts(string value, string expected)
        {
            Assert.Equal(expected, ReorgScriptExport.FileNamePart(value, "kb"));
        }

        // ---------- what the report carries inline ----------

        [Theory]
        [InlineData("CREATE TABLE [A] ([Id] INT)", "createTable", 1)]
        [InlineData("create table a (id int)", "createTable", 1)]
        [InlineData("  ALTER TABLE [A] ADD [B] INT", "alterTable", 1)]
        [InlineData("ALTER TABLE [A] DROP COLUMN [B]", "dropColumn", 1)]
        [InlineData("ALTER TABLE [A] DROP COLUMN [B]", "alterTable", 1)]
        [InlineData("DROP TABLE [A]", "dropTable", 1)]
        [InlineData("CREATE UNIQUE INDEX [I] ON [A] ([B])", "createIndex", 1)]
        [InlineData("CREATE NONCLUSTERED INDEX [I] ON [A] ([B])", "createIndex", 1)]
        [InlineData("CREATE UNIQUE CLUSTERED INDEX [I] ON [A] ([B])", "createIndex", 1)]
        [InlineData("DROP INDEX [I] ON [A]", "dropIndex", 1)]
        [InlineData("INSERT INTO [A] ([B]) SELECT [B] FROM [C]", "insert", 1)]
        [InlineData("UPDATE [A] SET [B] = 0", "update", 1)]
        [InlineData("DELETE FROM [A]", "delete", 1)]
        // A statement named inside a comment or another statement does not open a line.
        [InlineData("/* then CREATE TABLE [A] */", "createTable", 0)]
        [InlineData("CREATE TABLE [A] ([Id] INT)\r\nCREATE TABLE [B] ([Id] INT)", "createTable", 2)]
        [InlineData("", "createTable", 0)]
        public void Statements_are_counted_by_the_keyword_that_opens_them(string script, string kind, int expected)
        {
            Assert.Equal(expected, (int)ReorgScriptExport.CountStatements(script)[kind]);
        }

        [Fact]
        public void An_impact_file_is_read_into_its_table()
        {
            var table = ReorgScriptExport.ParseConversion(ConversionXml("Invoice", code: "conv", message: "  Invoice needs conversion ",
                needsProgram: "True", statements: new[] { " ALTER TABLE [Invoice] ADD [X] INT ", "  " },
                warnings: new[] { "line one\r\n   line two" }, errors: new[] { "cannot convert" }));

            Assert.Equal("Invoice", table.Table);
            Assert.Equal("conv", table.Code);
            Assert.Equal("Invoice needs conversion", table.Message);
            Assert.True(table.NeedsConversionProgram);
            Assert.Equal(new[] { "ALTER TABLE [Invoice] ADD [X] INT" }, table.Statements);
            Assert.Equal(new[] { "line one line two" }, table.Warnings);
            Assert.Equal(new[] { "cannot convert" }, table.Errors);
        }

        [Theory]
        [InlineData("False", false)]
        [InlineData("true", true)]
        [InlineData("maybe", null)]
        [InlineData(null, null)]
        public void The_conversion_program_flag_is_only_what_the_file_says(string value, bool? expected)
        {
            Assert.Equal(expected, ReorgScriptExport.ParseConversion(ConversionXml("Invoice", needsProgram: value)).NeedsConversionProgram);
        }

        [Theory]
        [InlineData("")]
        [InlineData("not xml at all")]
        [InlineData("<Other><Table><TableName>Invoice</TableName></Table></Other>")]
        [InlineData("<ReorgSpec><ReorgCode>new</ReorgCode></ReorgSpec>")]
        public void Text_that_is_not_a_tables_reorganization_specification_is_ignored(string xml)
        {
            Assert.Null(ReorgScriptExport.ParseConversion(xml));
        }

        [Fact]
        public void A_message_list_written_as_plain_text_is_kept_as_one_message()
        {
            var table = ReorgScriptExport.ParseConversion(
                "<ReorgSpec><Table><TableName>Invoice</TableName></Table><Warnings>data may be truncated</Warnings><Errors /></ReorgSpec>");

            Assert.Equal(new[] { "data may be truncated" }, table.Warnings);
            Assert.Empty(table.Errors);
        }

        [Fact]
        public void The_inline_report_stays_bounded_whatever_the_size_of_the_reorganization()
        {
            // 130 tables with the longest names a DBMS takes, every one converted by a program and carrying
            // long messages, plus a script far above the inline limit. (The file name is not the table name.)
            string longName = new string('T', 125);
            for (int i = 0; i < 130; i++)
            {
                string name = longName + i.ToString("000");
                WriteConversion("T" + i.ToString("000"), ConversionXml(name, message: new string('m', 900), needsProgram: "True",
                    statements: Enumerable.Range(0, 5).Select(s => "ALTER TABLE [" + name + "] ADD [C" + s + "] INT"),
                    warnings: new[] { new string('w', 900) }, errors: new[] { new string('e', 900) }));
            }
            string bigScript = string.Concat(Enumerable.Range(0, 2000).Select(i => "ALTER TABLE [T" + i + "] ADD [C] INT\r\n"));
            string script = WriteScript(_webFolder, bigScript);

            var outcome = ReorgScriptExport.Evaluate(Run(StoppedOutput()));

            JObject report = outcome.Report;
            Assert.Equal(ReorgScriptExport.InlineTableLimit, ((JArray)report["tables"]).Count);
            Assert.Equal(130, (int)report["tablesTotal"]);
            Assert.True((bool)report["tablesTruncated"]);
            Assert.All((JArray)report["tables"], t => Assert.Equal(ReorgScriptExport.InlineTableMessageLength, ((string)t["message"]).Length));
            Assert.Equal(5, (int)report["tables"][0]["statementCount"]);
            Assert.Equal(1, (int)report["tables"][0]["warningCount"]);
            Assert.Equal(1, (int)report["tables"][0]["errorCount"]);

            Assert.Equal(ReorgScriptExport.InlineNameLimit, ((JArray)report["conversionProgramTables"]).Count);
            Assert.Equal(130, (int)report["conversionProgramTablesTotal"]);

            var messages = (JArray)report["tableMessages"];
            Assert.Equal(ReorgScriptExport.InlineMessageLimit, messages.Count);
            Assert.Equal(260, (int)report["tableMessagesTotal"]);
            Assert.True((bool)report["tableMessagesTruncated"]);
            // Errors come before warnings, so a cut list never hides an error behind warnings.
            Assert.All(messages, m => Assert.Equal("error", (string)m["severity"]));
            Assert.All(messages, m => Assert.Equal(ReorgScriptExport.InlineMessageLength, ((string)m["message"]).Length));

            JObject described = (JObject)report["script"];
            Assert.Equal(ReorgScriptExport.InlineTextLimit, ((string)described["text"]).Length);
            Assert.True((bool)described["textTruncated"]);
            // What identifies the script describes the whole file, not the excerpt.
            byte[] bytes = File.ReadAllBytes(script);
            Assert.Equal(bytes.Length, (int)described["bytes"]);
            Assert.Equal(ReorgScriptExport.Sha256(bytes), (string)described["sha256"]);
            Assert.Equal(2000, (int)described["lines"]);
            Assert.Equal(2000, (int)described["statements"]["alterTable"]);

            // The Gateway starts cutting a response at 60,000 characters; the report leaves room for its envelope.
            Assert.InRange(report.ToString(Formatting.None).Length, 1, 50000);
        }

        [Fact]
        public void Warnings_are_listed_when_no_error_takes_their_place()
        {
            WriteScript(_webFolder);
            WriteConversion("Invoice", ConversionXml("Invoice", warnings: new[] { "InvoiceNote may be truncated." }));

            var outcome = ReorgScriptExport.Evaluate(Run(StoppedOutput()));

            JObject message = (JObject)Assert.Single((JArray)outcome.Report["tableMessages"]);
            Assert.Equal("warning", (string)message["severity"]);
            Assert.Equal("Invoice", (string)message["table"]);
            Assert.False((bool)outcome.Report["tableMessagesTruncated"]);
            Assert.Empty((JArray)outcome.Report["conversionProgramTables"]);
        }

        // ---------- what is refused before anything runs ----------

        [Fact]
        public void A_target_is_refused_because_the_script_covers_the_whole_Knowledge_Base()
        {
            var service = new BuildService();

            foreach (bool dryRun in new[] { false, true })
            {
                var json = JObject.Parse(service.ReorgScript("Customer", null, dryRun, queueLifecycle: true, evolution3: false));
                Assert.Equal("error", (string)json["status"]);
                Assert.Equal("TargetNotSupported", (string)json["error"]["code"]);
                Assert.Contains("does not accept a target", (string)json["error"]["message"]);
                Assert.Contains("reorg_preview", (string)json["error"]["hint"]);
            }
            Assert.Null(BuildService.RejectGlobalActionWithTarget(ReorgScriptExport.WorkerAction, "  "));
            Assert.NotNull(BuildService.RejectGlobalActionWithTarget("reorg_script", "Customer"));
        }

        [Fact]
        public void Evolution_3_is_refused_before_anything_runs()
        {
            var json = JObject.Parse(new BuildService().ReorgScript(null, null, dryRun: false, queueLifecycle: true, evolution3: true));

            Assert.Equal("ReorgScriptNotSupported", (string)json["error"]["code"]);
            Assert.Contains("FailIfReorg", (string)json["error"]["message"]);
        }

        [Theory]
        [InlineData("exports")]
        [InlineData(@".\exports")]
        [InlineData(@"C:exports")]
        [InlineData(@"\exports")]
        public void An_export_folder_that_is_not_an_absolute_path_is_refused(string requested)
        {
            var json = JObject.Parse(new BuildService().ReorgScript(null, requested, dryRun: true, queueLifecycle: true, evolution3: false));

            Assert.Equal("ReorgScriptOutputInvalid", (string)json["error"]["code"]);
            Assert.Contains("absolute", (string)json["error"]["message"]);
        }

        [Fact]
        public void An_export_folder_inside_the_Knowledge_Base_is_refused()
        {
            foreach (string inside in new[] { _kb, _kb + @"\", _kb.ToUpperInvariant(), Path.Combine(_kb, "exports"), Path.Combine(_kb, "NetModel", "..", "exports") })
            {
                var refusal = ReorgScriptExport.CheckRequest(false, inside, _kb, out string accepted);
                Assert.NotNull(refusal);
                Assert.Equal(ReorgScriptCodes.OutputInvalid, refusal.Code);
                Assert.Contains("outside the Knowledge Base", refusal.Message);
                Assert.Null(accepted);
            }
        }

        [Fact]
        public void A_sibling_folder_whose_name_starts_like_the_Knowledge_Base_is_outside_it()
        {
            string sibling = _kb + "-exports";

            Assert.Null(ReorgScriptExport.CheckRequest(false, "\"" + sibling + "\\\" ", _kb, out string accepted));
            Assert.Equal(sibling, accepted?.TrimEnd('\\'));
            Assert.False(ReorgScriptExport.IsSameOrInside(sibling, _kb));
            Assert.True(ReorgScriptExport.IsSameOrInside(Path.Combine(_kb, "a", "b"), _kb + @"\"));
        }

        [Fact]
        public void An_export_folder_that_is_an_existing_file_is_refused()
        {
            string file = Path.Combine(_root, "report.txt");
            File.WriteAllText(file, "x");

            var refusal = ReorgScriptExport.CheckRequest(false, file, _kb, out string accepted);

            Assert.Equal(ReorgScriptCodes.OutputInvalid, refusal.Code);
            Assert.Contains("existing file", refusal.Message);
            Assert.Null(accepted);
        }

        [Fact]
        public void No_export_folder_is_a_valid_request()
        {
            Assert.Null(ReorgScriptExport.CheckRequest(false, "   ", _kb, out string none));
            Assert.Null(none);
            Assert.Null(ReorgScriptExport.CheckRequest(false, null, _kb, out none));
            Assert.Null(none);
        }

        [Theory]
        [InlineData(@"D:\releases\2026-12", @"D:\releases\2026-12")]
        [InlineData("D:/releases/2026-12", @"D:\releases\2026-12")]
        [InlineData(@"  ""D:\releases\a\..\2026-12""  ", @"D:\releases\2026-12")]
        [InlineData(@"\\fileserver\releases\2026-12", @"\\fileserver\releases\2026-12")]
        [InlineData("releases", null)]
        [InlineData(@"D:releases", null)]
        [InlineData(@"\\", null)]
        [InlineData(@"D:\releases\a|b", null)]
        [InlineData("", null)]
        public void An_export_folder_is_a_drive_or_network_path_in_its_full_form(string requested, string expected)
        {
            Assert.Equal(expected, ReorgScriptExport.NormalizeOutputDirectory(requested));
        }

        // ---------- the plan ----------

        [Fact]
        public void A_dry_run_returns_the_plan_and_starts_nothing()
        {
            string exportFolder = Path.Combine(_root, "release");
            var service = new BuildService();

            var json = JObject.Parse(service.ReorgScript(null, exportFolder, dryRun: true, queueLifecycle: true, evolution3: false));

            Assert.Equal("ok", (string)json["status"]);
            Assert.Equal("DryRun", (string)json["code"]);
            Assert.True((bool)json["result"]["dryRun"]);
            JObject plan = (JObject)json["result"]["reorgScript"];
            Assert.Equal("Planned", (string)plan["status"]);
            Assert.False((bool)plan["reorganizationExecuted"]);
            Assert.Equal(exportFolder, (string)plan["outputDir"]);
            Assert.Contains("FailIfReorg and DoNotExecuteReorg", plan["steps"].ToString());
            Assert.Contains("export folder", (string)plan["steps"].Last);
            Assert.False(Directory.Exists(exportFolder));
            // No task was created for the plan.
            var registry = (System.Collections.IDictionary)typeof(BuildService)
                .GetField("_tasks", BindingFlags.Static | BindingFlags.NonPublic)!.GetValue(null)!;
            Assert.DoesNotContain(registry.Values.Cast<BuildService.BuildTaskStatus>(), t => ReorgScriptExport.IsAction(t.Action));
        }

        [Fact]
        public void The_plan_without_an_export_folder_says_nothing_is_exported()
        {
            JObject plan = ReorgScriptExport.DescribePlan(null);

            Assert.Equal(JTokenType.Null, plan["outputDir"].Type);
            Assert.Contains("no export requested", (string)plan["steps"].Last);
        }

        // ---------- the command the Worker receives ----------

        private sealed class FakeEnvironmentManager : IEnvironmentManager
        {
            public string Active = "Default";
            public readonly List<string> Switched = new List<string>();
            public string GetActiveEnvironmentName() => Active;
            public void SetActiveEnvironment(string name) { Switched.Add(name); Active = name; }
        }

        [Fact]
        public void A_request_for_another_environment_is_refused_without_switching()
        {
            var manager = new FakeEnvironmentManager();
            var pipeline = new CompilationPipeline(new BuildService(), manager);

            var json = JObject.Parse(pipeline.ExecuteBuild(ReorgScriptExport.WorkerAction, null, new JObject
            {
                ["environment"] = "Other", ["dryRun"] = true
            }));

            Assert.Equal("ReorgScriptEnvironmentNotSupported", (string)json["error"]["code"]);
            Assert.Contains("'Default'", (string)json["error"]["message"]);
            Assert.Empty(manager.Switched);
        }

        [Fact]
        public void The_command_reaches_the_service_with_its_export_folder_and_never_switches_environment()
        {
            var manager = new FakeEnvironmentManager();
            var pipeline = new CompilationPipeline(new BuildService(), manager);
            string exportFolder = Path.Combine(_root, "release");

            // What the Gateway sends for a caller that named the active environment in another case and left
            // the target out: an explicit JSON null.
            var json = JObject.Parse(pipeline.ExecuteBuild(ReorgScriptExport.WorkerAction, null, new JObject
            {
                ["environment"] = "DEFAULT", ["outputDir"] = exportFolder, ["dryRun"] = true, ["target"] = JValue.CreateNull()
            }));

            Assert.Equal("DryRun", (string)json["code"]);
            Assert.Equal(exportFolder, (string)json["result"]["reorgScript"]["outputDir"]);
            Assert.Empty(manager.Switched);
        }

        [Fact]
        public void A_target_sent_with_the_command_is_refused_by_the_service()
        {
            var pipeline = new CompilationPipeline(new BuildService(), new FakeEnvironmentManager());

            var json = JObject.Parse(pipeline.ExecuteBuild(ReorgScriptExport.WorkerAction, "Customer", new JObject { ["dryRun"] = true }));

            Assert.Equal("TargetNotSupported", (string)json["error"]["code"]);
        }

        // ---------- the task status ----------

        [Fact]
        public void A_generated_script_ends_the_task_as_succeeded_and_keeps_what_MSBuild_returned()
        {
            WriteScript(_webFolder);
            var status = new BuildService.BuildTaskStatus
            {
                Action = ReorgScriptExport.WorkerAction, Status = "Running", ExitCode = 1,
                FailureOrigin = "msbuild", PhaseFailure = new BuildService.PhaseFailureInfo { Name = "Reorganize Task" }
            };

            BuildService.ApplyReorgScriptOutcome(status, ReorgScriptExport.Evaluate(Run(StoppedOutput())));

            Assert.Equal("Succeeded", status.Status);
            Assert.Equal(0, status.ExitCode);
            Assert.Equal(1, status.MsBuildExitCode);
            Assert.Null(status.FailureOrigin);
            Assert.Null(status.PhaseFailure);
            Assert.Equal("ScriptGenerated", (string)status.ReorgScript["status"]);
            Assert.Equal(1, (int)status.ReorgScript["msbuildExitCode"]);
        }

        [Theory]
        [InlineData(CloudRefusalLine, 1, "reorg_script_refused", "ReorgScriptDeployToCloud")]
        [InlineData("  >E0Open Knowledge Base Task", 1, "reorg_script_failed", "ReorgScriptNotStarted")]
        // A failed verdict never ends as exit code 0, even when MSBuild itself returned 0.
        [InlineData(StartLine + "\r\n" + SucceededLine, 0, "reorg_script_failed", "ReorgScriptUnverified")]
        public void A_refusal_or_failure_ends_the_task_as_failed_with_its_origin(string output, int msbuildExit, string origin, string code)
        {
            var status = new BuildService.BuildTaskStatus { Action = ReorgScriptExport.WorkerAction, Status = "Running", ExitCode = msbuildExit };
            var outcome = ReorgScriptExport.Evaluate(Run(Lines(output), exitCode: msbuildExit));

            BuildService.ApplyReorgScriptOutcome(status, outcome);

            Assert.Equal("Failed", status.Status);
            Assert.Equal(1, status.ExitCode);
            Assert.Equal(msbuildExit, status.MsBuildExitCode);
            Assert.Equal(origin, status.FailureOrigin);
            Assert.Equal(outcome.Message, status.Error);
            Assert.Equal(outcome.Hint, status.Hint);
            Assert.Equal(code, (string)status.ReorgScript["code"]);
        }

        [Fact]
        public void The_report_travels_with_the_task_status_and_the_request_does_not()
        {
            WriteScript(_webFolder);
            var status = new BuildService.BuildTaskStatus
            {
                Action = ReorgScriptExport.WorkerAction, Status = "Running", ExitCode = 1,
                ReorgScriptRequest = new ReorgScriptRequest { OutputDirectory = @"D:\releases" }
            };
            BuildService.ApplyReorgScriptOutcome(status, ReorgScriptExport.Evaluate(Run(StoppedOutput())));

            var json = JObject.FromObject(status, new JsonSerializer { NullValueHandling = NullValueHandling.Ignore });

            Assert.Equal("ScriptGenerated", (string)json["reorgScript"]["status"]);
            Assert.Equal(1, (int)json["msBuildExitCode"]);
            Assert.DoesNotContain(json.Properties(), p => p.Name.IndexOf("ReorgScriptRequest", StringComparison.OrdinalIgnoreCase) >= 0);
            Assert.DoesNotContain(@"D:\\releases", json.ToString(Formatting.None));
            // A task of another kind carries no report at all.
            var build = JObject.FromObject(new BuildService.BuildTaskStatus { Action = "Build", Status = "Succeeded" },
                new JsonSerializer { NullValueHandling = NullValueHandling.Ignore });
            Assert.Null(build["reorgScript"]);
        }

        [Fact]
        public void The_reorganization_wording_of_its_own_output_never_turns_the_task_into_ReorgRequired()
        {
            var status = new BuildService.BuildTaskStatus { Action = ReorgScriptExport.WorkerAction, Status = "Running" };
            var sink = typeof(BuildService).GetMethod("HandleLine", BindingFlags.Instance | BindingFlags.NonPublic);
            sink!.Invoke(new BuildService(), new object[] { status, "Reorganization required by the KB", true });
            status.Status = "Succeeded";

            BuildService.FinalizeBuildAllStatus(status, "Reorganization required by the KB");

            Assert.Equal("Succeeded", status.Status);
            Assert.NotEqual(true, status.ReorgRequired);
            Assert.Null(status.FailureOrigin);
        }

        // ---------- admission ----------

        [Fact]
        public void Two_requests_are_the_same_work_only_when_they_export_to_the_same_folder()
        {
            string none = ReorgScriptExport.AdmissionVariant(new ReorgScriptRequest());
            string first = ReorgScriptExport.AdmissionVariant(new ReorgScriptRequest { OutputDirectory = @"D:\Releases\A" });
            string sameInAnotherCase = ReorgScriptExport.AdmissionVariant(new ReorgScriptRequest { OutputDirectory = @"d:\releases\a" });
            string other = ReorgScriptExport.AdmissionVariant(new ReorgScriptRequest { OutputDirectory = @"D:\Releases\B" });

            Assert.Null(ReorgScriptExport.AdmissionVariant(null));
            Assert.StartsWith("reorg_script:", none);
            Assert.Equal(first, sameInAnotherCase);
            Assert.NotEqual(first, other);
            Assert.NotEqual(first, none);
        }

        [Fact]
        public void The_admission_of_a_build_takes_the_export_folder_into_account()
        {
            string source = GxMcp.TestSupport.RepoSource.WithoutComments("src", "GxMcp.Worker", "Services", "BuildService.cs")
                .Replace("\r\n", "\n");
            int admit = source.IndexOf("var admission = AdmitBuildRequest(", StringComparison.Ordinal);
            Assert.True(admit > 0, "Build no longer admits through AdmitBuildRequest");
            Assert.Contains("ReorgScriptExport.AdmissionVariant(reorgScriptRequest)", source.Substring(admit, 600));
        }
    }
}
