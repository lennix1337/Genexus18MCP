using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Text;
using System.Text.RegularExpressions;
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
        private const string EnvironmentRefusalLine =
            @"C:\work\reorg.proj(7,5): error : [GXMCP-REORG-SCRIPT] refused=environment [C:\work\reorg.proj]";
        private const string GeneratorRefusalLine =
            @"C:\work\reorg.proj(15,5): error : [GXMCP-REORG-SCRIPT] refused=reorganization-generator [C:\work\reorg.proj]";
        // What the SDK prints when another impact analysis holds a file this one needs.
        private const string FileInUseLine =
            @"  >R[4321] The process cannot access the file 'C:\\KB\\Sample\\iar_objs.xml' because it is being used by another process.";

        private static string EnvironmentLine(string name) => "  [GXMCP-REORG-SCRIPT] environment=" + name;
        private static string GeneratorLine(string name) => "  [GXMCP-REORG-SCRIPT] reorganization-generator=" + name;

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

        private string WriteConversion(string table, string xml = null, DateTime? writtenUtc = null, string model = "MDL002", string generator = "GEN41")
        {
            string folder = Path.Combine(_kb, "user01", model, generator);
            Directory.CreateDirectory(folder);
            string path = Path.Combine(folder, table + "Conversion.xml");
            File.WriteAllText(path, xml ?? ConversionXml(table), new UTF8Encoding(false));
            if (writtenUtc.HasValue) File.SetLastWriteTimeUtc(path, writtenUtc.Value);
            return path;
        }

        private ReorgScriptEvaluation Run(
            string output, int? exitCode = 1, string outputDirectory = null,
            string requestedEnvironment = null, ReorgScriptBaseline baseline = null)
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
                Request = new ReorgScriptRequest { OutputDirectory = outputDirectory, Environment = requestedEnvironment },
                Baseline = baseline
            };
        }

        private static string StoppedOutput(params string[] extra)
            => Lines(new[] { StartLine, SectionLine }.Concat(extra).Concat(new[] { FailIfReorgLine, "  >E0Reorganize Task" }).ToArray());

        private static string SucceededOutput() => Lines(StartLine, SectionLine, "  >E1Reorganize Task", SucceededLine);

        // The project of a request that named an environment, when one is given.
        private static XDocument Project(bool evolution3 = false, string environment = null) =>
            XDocument.Parse(BuildService.BuildExternalProjectXml(
                @"C:\GX\Genexus.Tasks.targets", @"C:\KB\Sample", ReorgScriptExport.WorkerAction, new List<string>(),
                environment == null
                    ? null
                    : new BuildService.BuildTaskStatus { ReorgScriptRequest = new ReorgScriptRequest { Environment = environment } },
                evolution3));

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

            // Nothing that builds, deploys, installs the database or specifies objects belongs in this project:
            // besides Reorganize, every task only reads a property or prints a line.
            string[] allowed =
            {
                "OpenKnowledgeBase", "GetActiveEnvironment", "GetEnvironmentProperty", "GetGeneratorProperty",
                "Error", "Message", "Reorganize", "CloseKnowledgeBase", "OnError"
            };
            Assert.All(tasks, t => Assert.Contains(t.Name.LocalName, allowed));
            Assert.All(ExecuteTasks(Project(environment: "NetModel")), t => Assert.Contains(t.Name.LocalName, allowed));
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
        public void The_project_first_says_which_environment_it_found_active_in_the_Knowledge_Base()
        {
            var tasks = ExecuteTasks(Project());

            Assert.Equal("OpenKnowledgeBase", tasks[0].Name.LocalName);
            Assert.Equal("GetActiveEnvironment", tasks[1].Name.LocalName);
            var output = Assert.Single(tasks[1].Elements());
            Assert.Equal("EnvironmentName", (string)output.Attribute("TaskParameter"));
            Assert.Equal(ReorgScriptExport.EnvironmentProperty, (string)output.Attribute("PropertyName"));
            Assert.Equal("Message", tasks[2].Name.LocalName);
            Assert.Equal("[GXMCP-REORG-SCRIPT] environment=$(" + ReorgScriptExport.EnvironmentProperty + ")", (string)tasks[2].Attribute("Text"));
            // Without a named environment nothing compares it: the run answers for whichever is active.
            Assert.DoesNotContain(tasks, t => ((string)t.Attribute("Text") ?? string.Empty).Contains("refused=environment"));
        }

        [Fact]
        public void A_named_environment_is_checked_by_the_project_before_anything_else_is_read_or_run()
        {
            var tasks = ExecuteTasks(Project(environment: "  NetModel "));

            var check = Assert.Single(tasks, t => (string)t.Attribute("Text") == "[GXMCP-REORG-SCRIPT] refused=environment");
            Assert.Equal("Error", check.Name.LocalName);
            Assert.Equal("'$(" + ReorgScriptExport.EnvironmentProperty + ")' != 'NetModel'", (string)check.Attribute("Condition"));
            // Right after the line that names the active environment: before any property is read and before Reorganize.
            Assert.Equal(3, tasks.IndexOf(check));
            Assert.True(tasks.IndexOf(check) < tasks.FindIndex(t => t.Name.LocalName == "GetGeneratorProperty"));
            Assert.True(tasks.IndexOf(check) < tasks.FindIndex(t => t.Name.LocalName == "Reorganize"));
        }

        [Theory]
        // A name that would mean something to XML or to MSBuild is never written into the project; the same
        // check is then made on what the run printed.
        [InlineData("Net Model")]
        [InlineData("Net'Model")]
        [InlineData("$(Configuration)")]
        [InlineData("Net;Model")]
        [InlineData("Net\"Model")]
        [InlineData("   ")]
        public void A_named_environment_that_is_not_a_plain_name_is_not_written_into_the_project(string name)
        {
            var tasks = ExecuteTasks(Project(environment: name));

            Assert.DoesNotContain(tasks, t => ((string)t.Attribute("Text") ?? string.Empty).Contains("refused=environment"));
            Assert.Single(tasks, t => t.Name.LocalName == "Reorganize");
        }

        [Fact]
        public void The_project_runs_only_when_the_generator_that_runs_the_reorganization_says_Deploy_to_cloud_is_No()
        {
            var tasks = ExecuteTasks(Project());
            int reorganize = tasks.FindIndex(t => t.Name.LocalName == "Reorganize");
            int nameRead = tasks.FindIndex(t => t.Name.LocalName == "GetEnvironmentProperty");
            Assert.True(nameRead > 0 && nameRead < reorganize);

            // Which generator runs the reorganization is read from the environment and printed.
            Assert.Equal("ReorgEnvironment", (string)tasks[nameRead].Attribute("Name"));
            Assert.Equal("true", (string)tasks[nameRead].Attribute("ContinueOnError"));
            var nameOutput = Assert.Single(tasks[nameRead].Elements());
            Assert.Equal("PropertyValue", (string)nameOutput.Attribute("TaskParameter"));
            Assert.Equal(ReorgScriptExport.GeneratorProperty, (string)nameOutput.Attribute("PropertyName"));
            Assert.Equal("Message", tasks[nameRead + 1].Name.LocalName);
            Assert.Equal("[GXMCP-REORG-SCRIPT] reorganization-generator=$(" + ReorgScriptExport.GeneratorProperty + ")",
                (string)tasks[nameRead + 1].Attribute("Text"));

            // An empty name would make the next read fall back to the default generator: it stops here instead.
            Assert.Equal("Error", tasks[nameRead + 2].Name.LocalName);
            Assert.Equal("'$(" + ReorgScriptExport.GeneratorProperty + ")' == ''", (string)tasks[nameRead + 2].Attribute("Condition"));
            Assert.Equal("[GXMCP-REORG-SCRIPT] refused=reorganization-generator", (string)tasks[nameRead + 2].Attribute("Text"));

            // That generator's own Deploy to cloud is read by name...
            var read = tasks[nameRead + 3];
            Assert.Equal("GetGeneratorProperty", read.Name.LocalName);
            Assert.Equal("$(" + ReorgScriptExport.GeneratorProperty + ")", (string)read.Attribute("Generator"));
            Assert.Equal("DEPLOY_CLOUD", (string)read.Attribute("Name"));
            Assert.Equal("true", (string)read.Attribute("ContinueOnError"));
            Assert.Equal(ReorgScriptExport.GeneratorDeployToCloudProperty, (string)Assert.Single(read.Elements()).Attribute("PropertyName"));

            // ...a generator without the property is not known to stop at FailIfReorg, and any value but No stops too.
            Assert.Equal("Error", tasks[nameRead + 4].Name.LocalName);
            Assert.Equal("'$(" + ReorgScriptExport.GeneratorDeployToCloudProperty + ")' == ''", (string)tasks[nameRead + 4].Attribute("Condition"));
            Assert.Equal("[GXMCP-REORG-SCRIPT] refused=reorganization-generator", (string)tasks[nameRead + 4].Attribute("Text"));
            Assert.Equal("Error", tasks[nameRead + 5].Name.LocalName);
            Assert.Equal("'$(" + ReorgScriptExport.GeneratorDeployToCloudProperty + ")' != 'No'", (string)tasks[nameRead + 5].Attribute("Condition"));
            Assert.Equal("[GXMCP-REORG-SCRIPT] refused=deploy-to-cloud", (string)tasks[nameRead + 5].Attribute("Text"));

            // Nothing stands between the last guard and the start marker of Reorganize.
            Assert.Equal(reorganize - 1, nameRead + 6);
        }

        [Fact]
        public void On_Evolution_3_the_project_only_refuses_because_its_Reorganize_cannot_be_held_back()
        {
            var project = Project(evolution3: true, environment: "NetModel");
            var tasks = ExecuteTasks(project);

            Assert.DoesNotContain(project.Descendants(), e => e.Name.LocalName is "Reorganize" or "GetGeneratorProperty"
                or "GetActiveEnvironment" or "GetEnvironmentProperty" or "GxMcpBuildNoReorg");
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
            // Spelled as the task status spells it, and never under another name.
            Assert.Equal(1, (int)report["msBuildExitCode"]);
            Assert.DoesNotContain(report.Properties(), p => p.Name != "msBuildExitCode"
                && string.Equals(p.Name, "msBuildExitCode", StringComparison.OrdinalIgnoreCase));
            Assert.Null(report["code"]);
            Assert.Null(report["export"]);
            // A clean stop carries no error list: the stop itself is not an error of the analysis.
            Assert.Null(report["outputErrors"]);
            Assert.Null(report["sessionEnvironment"]);
            Assert.False((bool)report["tablesIncomplete"]);
            Assert.Null(report["tablesIncompleteReason"]);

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
            // What ended the run instead of the stop FailIfReorg asks for is in the report.
            Assert.Equal("Error in reorganization", (string)Assert.Single((JArray)outcome.Report["outputErrors"]));
            Assert.Equal(1, (int)outcome.Report["outputErrorsTotal"]);
        }

        [Fact]
        public void The_report_names_the_environment_the_run_itself_found_active()
        {
            WriteScript(_webFolder);
            string exportFolder = Path.Combine(_root, "release");
            // This Worker's session has NetModel active; the Knowledge Base MSBuild opened has DiskModel.
            string output = Lines(EnvironmentLine("DiskModel")) + StoppedOutput();

            var outcome = ReorgScriptExport.Evaluate(Run(output, outputDirectory: exportFolder));

            Assert.True(outcome.Succeeded);
            Assert.Equal("DiskModel", (string)outcome.Report["environment"]);
            Assert.Equal("NetModel", (string)outcome.Report["sessionEnvironment"]);
            Assert.Contains("The analysis ran for 'DiskModel'", outcome.Message);
            Assert.Contains("this session still has 'NetModel' active", outcome.Message);
            // The export is named after the environment the script belongs to, and says so inside.
            Assert.Equal(Path.Combine(exportFolder, "SampleKb_DiskModel_20261204-153045_reorganization.sql"), (string)outcome.Report["export"]["script"]);
            JObject impact = JObject.Parse(File.ReadAllText((string)outcome.Report["export"]["impact"]));
            Assert.Equal("DiskModel", (string)impact["environment"]);
        }

        [Theory]
        [InlineData("NetModel")]
        [InlineData("NETMODEL")]
        [InlineData("netmodel   ")]
        public void The_same_environment_under_another_spelling_is_not_reported_as_another_one(string printed)
        {
            WriteScript(_webFolder);

            var outcome = ReorgScriptExport.Evaluate(Run(Lines(EnvironmentLine(printed)) + StoppedOutput()));

            Assert.True(outcome.Succeeded);
            Assert.Equal(printed.Trim(), (string)outcome.Report["environment"]);
            Assert.Null(outcome.Report["sessionEnvironment"]);
            Assert.DoesNotContain("this session still has", outcome.Message);
        }

        [Fact]
        public void A_named_environment_the_project_found_inactive_is_a_refusal_and_nothing_was_analysed()
        {
            // Whatever an earlier run left is not this request's answer.
            WriteScript(_webFolder);
            WriteConversion("Invoice");
            string exportFolder = Path.Combine(_root, "release");
            string output = Lines("  >SOpen Knowledge Base Task:-:Open", EnvironmentLine("DiskModel"), EnvironmentRefusalLine);

            var outcome = ReorgScriptExport.Evaluate(Run(output, outputDirectory: exportFolder, requestedEnvironment: " NetModel "));

            Assert.False(outcome.Succeeded);
            Assert.Equal(ReorgScriptStatus.Refused, outcome.Status);
            Assert.Equal(ReorgScriptCodes.EnvironmentNotSupported, outcome.Code);
            Assert.Equal("DiskModel", (string)outcome.Report["environment"]);
            Assert.Contains("has 'DiskModel' as its active environment, not 'NetModel'", outcome.Message);
            Assert.Contains("so nothing was analysed", outcome.Message);
            Assert.Contains("genexus_kb action=set_environment", outcome.Hint);
            Assert.Contains("'NetModel'", outcome.Hint);
            Assert.Null(outcome.Report["script"]);
            Assert.Null(outcome.Report["tables"]);
            Assert.Null(outcome.Report["export"]);
            Assert.False(Directory.Exists(exportFolder));
        }

        [Fact]
        public void The_environment_refusal_does_not_invent_a_name_the_run_did_not_print()
        {
            var outcome = ReorgScriptExport.Evaluate(Run(Lines(EnvironmentLine(string.Empty), EnvironmentRefusalLine), requestedEnvironment: "Other"));

            Assert.Equal(ReorgScriptStatus.Refused, outcome.Status);
            Assert.Equal(ReorgScriptCodes.EnvironmentNotSupported, outcome.Code);
            Assert.Contains("has another environment as its active environment, not 'Other'", outcome.Message);
        }

        [Fact]
        public void A_named_environment_the_project_could_not_carry_is_checked_against_what_the_run_printed()
        {
            WriteScript(_webFolder);
            WriteConversion("Invoice");
            string exportFolder = Path.Combine(_root, "release");
            string output = Lines(EnvironmentLine("DiskModel")) + StoppedOutput();

            var outcome = ReorgScriptExport.Evaluate(Run(output, outputDirectory: exportFolder, requestedEnvironment: "Net Model"));

            Assert.False(outcome.Succeeded);
            Assert.Equal(ReorgScriptStatus.Refused, outcome.Status);
            Assert.Equal(ReorgScriptCodes.EnvironmentNotSupported, outcome.Code);
            Assert.Contains("the analysis ran for 'DiskModel', and its result is not handed over as the answer for 'Net Model'", outcome.Message);
            // The script exists, but it is another environment's: it is neither reported nor exported.
            Assert.Null(outcome.Report["script"]);
            Assert.Null(outcome.Report["tables"]);
            Assert.Null(outcome.Report["export"]);
            Assert.False(Directory.Exists(exportFolder));
        }

        [Theory]
        [InlineData("diskmodel")]
        [InlineData("  DiskModel  ")]
        public void A_named_environment_that_is_the_analysed_one_is_answered(string requested)
        {
            WriteScript(_webFolder);

            var outcome = ReorgScriptExport.Evaluate(
                Run(Lines(EnvironmentLine("DiskModel")) + StoppedOutput(), requestedEnvironment: requested));

            Assert.True(outcome.Succeeded);
            Assert.Equal(ReorgScriptStatus.ScriptGenerated, outcome.Status);
            Assert.Equal("DiskModel", (string)outcome.Report["environment"]);
        }

        [Fact]
        public void The_report_names_the_generator_that_runs_the_reorganization()
        {
            WriteScript(_webFolder);

            var named = ReorgScriptExport.Evaluate(Run(Lines(EnvironmentLine("NetModel"), GeneratorLine("Default (C#)")) + StoppedOutput()));
            var unnamed = ReorgScriptExport.Evaluate(Run(StoppedOutput()));

            Assert.True(named.Succeeded);
            Assert.Equal("Default (C#)", (string)named.Report["reorganizationGenerator"]);
            Assert.Null(unnamed.Report["reorganizationGenerator"]);
        }

        [Fact]
        public void A_reorganization_generator_without_Deploy_to_cloud_is_a_refusal_that_names_it()
        {
            WriteScript(_webFolder);
            string output = Lines(EnvironmentLine("NetModel"), GeneratorLine("RpgGenerator"), GeneratorRefusalLine);

            var outcome = ReorgScriptExport.Evaluate(Run(output));

            Assert.False(outcome.Succeeded);
            Assert.Equal(ReorgScriptStatus.Refused, outcome.Status);
            Assert.Equal(ReorgScriptCodes.GeneratorNotSupported, outcome.Code);
            Assert.Equal("RpgGenerator", (string)outcome.Report["reorganizationGenerator"]);
            Assert.Contains("is run by generator 'RpgGenerator'", outcome.Message);
            Assert.Contains("reorg_preview", outcome.Hint);
            Assert.Null(outcome.Report["script"]);
        }

        [Fact]
        public void A_reorganization_generator_that_could_not_be_identified_is_a_refusal()
        {
            string output = Lines(EnvironmentLine("NetModel"), GeneratorLine(string.Empty), GeneratorRefusalLine);

            var outcome = ReorgScriptExport.Evaluate(Run(output));

            Assert.Equal(ReorgScriptStatus.Refused, outcome.Status);
            Assert.Equal(ReorgScriptCodes.GeneratorNotSupported, outcome.Code);
            Assert.Null(outcome.Report["reorganizationGenerator"]);
            Assert.Contains("could not be identified", outcome.Message);
        }

        [Fact]
        public void A_run_that_ended_while_Reorganize_was_working_is_Interrupted_whatever_it_left()
        {
            // A script and an impact file the half-finished run (or the analysis it collided with) wrote are on disk.
            WriteScript(_webFolder);
            WriteConversion("Invoice");
            string exportFolder = Path.Combine(_root, "release");
            string output = Lines(StartLine, SectionLine, FileInUseLine);

            var outcome = ReorgScriptExport.Evaluate(Run(output, outputDirectory: exportFolder));

            Assert.False(outcome.Succeeded);
            Assert.Equal(ReorgScriptStatus.Failed, outcome.Status);
            Assert.Equal(ReorgScriptCodes.Interrupted, outcome.Code);
            Assert.Null(outcome.Report["script"]);
            Assert.Null(outcome.Report["tables"]);
            Assert.Null(outcome.Report["export"]);
            Assert.False(Directory.Exists(exportFolder));
            Assert.Equal(JTokenType.Null, outcome.Report["reorganizationPending"].Type);
            Assert.Contains("iar_objs.xml", (string)Assert.Single((JArray)outcome.Report["outputErrors"]));
            Assert.Equal(1, (int)outcome.Report["outputErrorsTotal"]);
            Assert.Contains("iar_objs.xml", outcome.Message);
            Assert.Contains("Another impact analysis", outcome.Hint);
        }

        [Theory]
        // The task closes its section with 1 or 0 whenever it returned.
        [InlineData("  >E0Reorganize Task", false)]
        [InlineData("  >E1Reorganize Task", false)]
        [InlineData("  >E0Reorganize Task:-:Reorganize Task", false)]
        // Another section's end, a longer name or the text inside another line is not the end of this one.
        [InlineData("  >E0Open Knowledge Base Task", true)]
        [InlineData("  >E0Reorganize Tasks", true)]
        [InlineData("  >E2Reorganize Task", true)]
        [InlineData("  >LLog: >E0Reorganize Task", true)]
        public void Only_the_end_of_the_Reorganize_section_shows_that_the_task_returned(string line, bool interrupted)
        {
            var outcome = ReorgScriptExport.Evaluate(Run(Lines(StartLine, SectionLine, line)));

            Assert.Equal(interrupted ? ReorgScriptCodes.Interrupted : ReorgScriptCodes.NotGenerated, outcome.Code);
        }

        [Fact]
        public void The_error_lines_of_the_output_are_listed_up_to_a_limit_and_counted_in_full()
        {
            string[] errors = Enumerable.Range(1, 12).Select(i => "  >RError " + i.ToString("00") + " " + new string('x', 400)).ToArray();

            var outcome = ReorgScriptExport.Evaluate(Run(StoppedOutput(errors)));

            Assert.Equal(ReorgScriptCodes.NotGenerated, outcome.Code);
            var listed = (JArray)outcome.Report["outputErrors"];
            Assert.Equal(ReorgScriptExport.InlineOutputErrorLimit, listed.Count);
            Assert.Equal(12, (int)outcome.Report["outputErrorsTotal"]);
            Assert.All(listed, e => Assert.Equal(ReorgScriptExport.InlineMessageLength, ((string)e).Length));
            Assert.StartsWith("Error 01 ", (string)listed[0]);
            // The stop FailIfReorg asks for is not one of the errors.
            Assert.DoesNotContain(listed, e => ((string)e).Contains("FailIfReorg"));
            Assert.Contains("The run's output reported: \"Error 01 ", outcome.Message);
        }

        [Fact]
        public void Only_the_error_lines_of_the_SDK_protocol_are_output_errors()
        {
            string output = Lines("  >LJust a log line", "  >R  first error  ", "  >R", "text >Rnot at the start", FailIfReorgLine, "\t>Rsecond error");

            Assert.Equal(new[] { "first error", "second error" }, ReorgScriptExport.OutputErrors(output));
            Assert.Empty(ReorgScriptExport.OutputErrors(null));
        }

        [Fact]
        public void A_run_stopped_by_the_timeout_says_what_its_output_reported()
        {
            var run = Run(Lines(StartLine, SectionLine, FileInUseLine));
            run.TimedOut = true;

            var outcome = ReorgScriptExport.Evaluate(run);

            Assert.Equal(ReorgScriptCodes.TimedOut, outcome.Code);
            Assert.Contains("iar_objs.xml", (string)Assert.Single((JArray)outcome.Report["outputErrors"]));
            Assert.Contains("The run's output reported:", outcome.Message);
            Assert.Contains("GXMCP_BUILD_NOPROGRESS_SEC", outcome.Hint);
        }

        [Fact]
        public void A_run_that_never_started_the_analysis_says_what_its_output_reported()
        {
            var outcome = ReorgScriptExport.Evaluate(Run(Lines(
                "  >SOpen Knowledge Base Task:-:Open", "  >RThe Knowledge Base could not be opened.", "  >E0Open Knowledge Base Task")));

            Assert.Equal(ReorgScriptCodes.NotStarted, outcome.Code);
            Assert.Equal("The Knowledge Base could not be opened.", (string)Assert.Single((JArray)outcome.Report["outputErrors"]));
            Assert.Contains("The run's output reported: \"The Knowledge Base could not be opened.\".", outcome.Message);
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
            Assert.Equal(0, (int)outcome.Report["msBuildExitCode"]);
            // What the answer rests on is said: the schema GeneXus has on record, not a read of the database.
            Assert.Contains("the database itself is not read", outcome.Message);
            Assert.Null(outcome.Report["export"]);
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

        [Fact]
        public void A_run_refused_because_another_analysis_is_under_way_reports_that_nothing_ran()
        {
            var outcome = ReorgScriptExport.Busy("  NetModel ");

            Assert.False(outcome.Succeeded);
            Assert.Equal(ReorgScriptStatus.Failed, outcome.Status);
            Assert.Equal(ReorgScriptCodes.Busy, outcome.Code);
            Assert.Equal("ReorgScriptBusy", (string)outcome.Report["code"]);
            Assert.False((bool)outcome.Report["reorganizationExecuted"]);
            Assert.Equal(JTokenType.Null, outcome.Report["reorganizationPending"].Type);
            Assert.Equal("NetModel", (string)outcome.Report["environment"]);
            Assert.Equal(JTokenType.Null, outcome.Report["msBuildExitCode"].Type);
            Assert.Contains("was not started", outcome.Message);
            Assert.Contains("when that analysis has ended", outcome.Hint);
            Assert.Equal(JTokenType.Null, ReorgScriptExport.Busy(null).Report["environment"].Type);
        }

        // ---------- how much of the impact could be read ----------

        [Fact]
        public void Success_is_not_nothing_to_reorganize_when_the_impact_folders_could_not_be_listed()
        {
            var run = Run(SucceededOutput(), exitCode: 0);
            run.KbPath = Path.Combine(_root, "missing-kb");

            var outcome = ReorgScriptExport.Evaluate(run);

            Assert.False(outcome.Succeeded);
            Assert.Equal(ReorgScriptStatus.Failed, outcome.Status);
            Assert.Equal(ReorgScriptCodes.Unverified, outcome.Code);
            Assert.Contains("could not be listed", outcome.Message);
            Assert.True((bool)outcome.Report["tablesIncomplete"]);
            Assert.Equal("part of the Knowledge Base folder could not be listed", (string)outcome.Report["tablesIncompleteReason"]);
        }

        [Fact]
        public void An_impact_file_that_cannot_be_read_as_a_table_makes_the_list_incomplete_not_empty()
        {
            WriteConversion("Invoice", "this is not a table's specification");

            var outcome = ReorgScriptExport.Evaluate(Run(SucceededOutput(), exitCode: 0));

            // The run did write an impact file: that is never "nothing to reorganize".
            Assert.True(outcome.Succeeded);
            Assert.Equal(ReorgScriptStatus.ImpactWithoutReorganization, outcome.Status);
            Assert.Equal(0, (int)outcome.Report["tablesTotal"]);
            Assert.True((bool)outcome.Report["tablesIncomplete"]);
            Assert.Equal("1 impact file(s) of this run could not be read as a table's specification", (string)outcome.Report["tablesIncompleteReason"]);
            Assert.Contains("listed 1 table(s)", outcome.Message);
            Assert.Contains("The table list is incomplete: 1 impact file(s) of this run could not be read as a table's specification.", outcome.Message);
        }

        [Fact]
        public void A_generated_script_says_when_its_table_list_is_incomplete()
        {
            WriteScript(_webFolder);
            WriteConversion("Invoice");
            WriteConversion("Broken", "<ReorgSpec><ReorgCode>new</ReorgCode></ReorgSpec>");
            string exportFolder = Path.Combine(_root, "release");

            var outcome = ReorgScriptExport.Evaluate(Run(StoppedOutput(), outputDirectory: exportFolder));

            Assert.True(outcome.Succeeded);
            Assert.Equal(1, (int)outcome.Report["tablesTotal"]);
            Assert.True((bool)outcome.Report["tablesIncomplete"]);
            Assert.Contains("The table list is incomplete", outcome.Message);
            // The exported report carries the same warning: it is the file that travels with the script.
            JObject impact = JObject.Parse(File.ReadAllText((string)outcome.Report["export"]["impact"]));
            Assert.True((bool)impact["tablesIncomplete"]);
        }

        [Fact]
        public void More_impact_files_than_the_reader_takes_are_reported_as_an_incomplete_list()
        {
            // Leftovers of an earlier analysis are listed first and never use up the limit: only this run's
            // files count against it.
            DateTime before = _started.AddMinutes(-30);
            for (int i = 0; i < 6; i++) WriteConversion("Aged" + i, writtenUtc: before);
            for (int i = 0; i < 5; i++) WriteConversion("New" + i);

            ReorgScriptImpact atLimit = ReorgScriptExport.ReadImpact(_kb, _started, fileLimit: 5);
            ReorgScriptImpact overLimit = ReorgScriptExport.ReadImpact(_kb, _started, fileLimit: 3);

            Assert.Equal(5, atLimit.Files);
            Assert.False(atLimit.LimitReached);
            Assert.False(atLimit.Incomplete);
            Assert.All(atLimit.Tables, t => Assert.StartsWith("New", t.Table));

            Assert.Equal(3, overLimit.Files);
            Assert.Equal(3, overLimit.Tables.Count);
            Assert.True(overLimit.LimitReached);
            Assert.True(overLimit.Incomplete);
            Assert.Equal(3, overLimit.FileLimit);
        }

        [Fact]
        public void The_reason_a_table_list_is_incomplete_names_every_cause()
        {
            var impact = new ReorgScriptImpact { Unreadable = 2, LimitReached = true, FileLimit = 3, ListingFailed = true };

            Assert.Equal(
                "2 impact file(s) of this run could not be read as a table's specification; "
                + "the run wrote more than 3 impact files and the rest was not read; "
                + "part of the Knowledge Base folder could not be listed",
                ReorgScriptExport.IncompleteReason(impact));
            Assert.Equal(string.Empty, ReorgScriptExport.IncompleteReason(new ReorgScriptImpact()));
            Assert.Equal(ReorgScriptExport.ImpactFileLimit, new ReorgScriptImpact().FileLimit);
        }

        // ---------- what was already there before the run ----------

        [Fact]
        public void The_snapshot_records_the_scripts_and_impact_files_that_exist_before_the_run()
        {
            string script = WriteScript(_webFolder);
            string scanned = WriteScript(Path.Combine(_kb, "OtherModel", "web"));
            string conversion = WriteConversion("Invoice");

            ReorgScriptBaseline baseline = ReorgScriptExport.CaptureBaseline(_kb, _webFolder);

            Assert.Equal(3, baseline.Count);
            Assert.True(baseline.Knows(script));
            Assert.True(baseline.Knows(scanned.ToUpperInvariant()));
            DateTime written = File.GetLastWriteTimeUtc(conversion);
            Assert.True(baseline.Unchanged(conversion, written));
            Assert.False(baseline.Unchanged(conversion, written.AddTicks(1)));
            Assert.False(baseline.Knows(Path.Combine(_webFolder, "other.txt")));
            // The environment's output folder is recorded wherever it is, also where the scan does not reach.
            string deepFolder = Path.Combine(_root, "elsewhere", "a", "b");
            string deep = WriteScript(deepFolder);
            Assert.False(baseline.Knows(deep));
            Assert.True(ReorgScriptExport.CaptureBaseline(_kb, deepFolder).Knows(deep));
            // Nothing to look at is an empty snapshot, not an error.
            Assert.Equal(0, ReorgScriptExport.CaptureBaseline(null, null).Count);
            Assert.Equal(0, ReorgScriptExport.CaptureBaseline(Path.Combine(_root, "missing-kb"), null).Count);
        }

        [Fact]
        public void An_impact_file_that_is_as_it_was_before_the_run_is_not_this_runs_however_recent_it_is()
        {
            // An analysis that ended a moment before this run started left these two; by their time both are fresh.
            string leftover = WriteConversion("Leftover");
            string rewritten = WriteConversion("Rewritten", writtenUtc: DateTime.UtcNow.AddSeconds(-20));
            ReorgScriptBaseline baseline = ReorgScriptExport.CaptureBaseline(_kb, _webFolder);
            // The run rewrites one of them and writes a new one.
            File.SetLastWriteTimeUtc(rewritten, DateTime.UtcNow);
            WriteConversion("Created");

            ReorgScriptImpact impact = ReorgScriptExport.ReadImpact(_kb, _started, baseline);

            Assert.Equal(new[] { "Created", "Rewritten" }, impact.Tables.Select(t => t.Table).ToArray());
            Assert.Equal(2, impact.Files);
            Assert.False(impact.Incomplete);
            // Without the snapshot, time alone would take the leftover for this run's.
            Assert.Equal(3, ReorgScriptExport.ReadImpact(_kb, _started).Files);
            Assert.True(File.Exists(leftover));
        }

        [Fact]
        public void A_script_left_by_an_analysis_that_ended_just_before_is_not_this_runs_script()
        {
            // Written seconds ago: by its time alone it would pass for this run's.
            WriteScript(_webFolder);
            ReorgScriptBaseline baseline = ReorgScriptExport.CaptureBaseline(_kb, _webFolder);

            var outcome = ReorgScriptExport.Evaluate(Run(StoppedOutput(), baseline: baseline));

            Assert.False(outcome.Succeeded);
            Assert.Equal(ReorgScriptCodes.NotGenerated, outcome.Code);
            Assert.Null(outcome.Report["script"]);
        }

        [Fact]
        public void A_leftover_script_is_not_this_runs_script_even_when_the_output_names_it()
        {
            string script = WriteScript(_webFolder);
            ReorgScriptBaseline baseline = ReorgScriptExport.CaptureBaseline(_kb, _webFolder);
            // The SDK prints the path with doubled backslashes.
            string logged = "  >LGenerating reorganization script " + script.Replace(@"\", @"\\") + " ...";

            var outcome = ReorgScriptExport.Evaluate(Run(StoppedOutput(logged), baseline: baseline));

            Assert.False(outcome.Succeeded);
            Assert.Equal(ReorgScriptCodes.NotGenerated, outcome.Code);
            Assert.Null(outcome.Report["script"]);
            // The same line with no snapshot: by its time alone the leftover would be handed over.
            Assert.True(ReorgScriptExport.Evaluate(Run(StoppedOutput(logged))).Succeeded);
        }

        [Fact]
        public void A_script_the_run_wrote_over_an_older_one_is_this_runs_script()
        {
            string script = WriteScript(_webFolder, "CREATE TABLE [Old] ([Id] INT NOT NULL)\r\n", DateTime.UtcNow.AddSeconds(-20));
            ReorgScriptBaseline baseline = ReorgScriptExport.CaptureBaseline(_kb, _webFolder);
            WriteScript(_webFolder);

            var outcome = ReorgScriptExport.Evaluate(Run(StoppedOutput(), baseline: baseline));

            Assert.True(outcome.Succeeded);
            Assert.Equal(script, (string)outcome.Report["script"]["path"]);
            Assert.Equal(SampleScript, (string)outcome.Report["script"]["text"]);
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

            // The shortest reading of the line comes first: the path as it would be with no space in it.
            Assert.Equal(expected, ReorgScriptExport.ScriptPathsInOutput(output).First());
        }

        [Fact]
        public void A_path_with_spaces_is_among_the_readings_of_its_line_and_no_line_gives_more_than_six()
        {
            string line = @"  >LNow generating the reorganization script to C:\\My KBs\\Sample KB\\NetModel\\web\\ReorganizationScript.txt ...";

            string[] readings = ReorgScriptExport.ScriptPathsInOutput(Lines(line)).ToArray();

            // Every place a path could begin, the shortest reading first; the words further left are not tried.
            Assert.Equal(new[]
            {
                @"KB\NetModel\web\ReorganizationScript.txt",
                @"KBs\Sample KB\NetModel\web\ReorganizationScript.txt",
                @"C:\My KBs\Sample KB\NetModel\web\ReorganizationScript.txt",
                @"to C:\My KBs\Sample KB\NetModel\web\ReorganizationScript.txt",
                @"script to C:\My KBs\Sample KB\NetModel\web\ReorganizationScript.txt",
                @"reorganization script to C:\My KBs\Sample KB\NetModel\web\ReorganizationScript.txt"
            }, readings);
        }

        [Fact]
        public void A_script_in_a_folder_with_spaces_is_found_through_the_line_that_names_it()
        {
            string spaced = Path.Combine(_root, "My KBs", "Sample KB");
            string named = WriteScript(Path.Combine(spaced, "NetModel", "web"), "CREATE TABLE [Spaced] ([Id] INT NOT NULL)\r\n", _started.AddSeconds(5));
            string logged = "  >LGenerating reorganization script " + named.Replace(@"\", @"\\") + " ...";

            // Nothing else points at it: the Knowledge Base of this run is another folder, with no script of its own.
            string found = ReorgScriptExport.FindFreshScript(StoppedOutput(logged), _kb, null, _started);

            Assert.Equal(named, found);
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
            Assert.Contains("nothing of this export was left in the folder", failure.Message);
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

        [Fact]
        public void An_export_never_takes_a_name_whose_script_file_is_already_there()
        {
            WriteScript(_webFolder);
            string exportFolder = Path.Combine(_root, "release");
            Directory.CreateDirectory(exportFolder);
            // Left by an earlier export: only the script, under the name this export would take first.
            string taken = Path.Combine(exportFolder, "SampleKb_NetModel_20261204-153045_reorganization.sql");
            File.WriteAllText(taken, "-- an earlier export");

            var outcome = ReorgScriptExport.Evaluate(Run(StoppedOutput(), outputDirectory: exportFolder));

            Assert.True(outcome.Succeeded);
            Assert.Equal(Path.Combine(exportFolder, "SampleKb_NetModel_20261204-153045-2_reorganization.sql"), (string)outcome.Report["export"]["script"]);
            Assert.Equal(Path.Combine(exportFolder, "SampleKb_NetModel_20261204-153045-2_impact.json"), (string)outcome.Report["export"]["impact"]);
            // The earlier file is untouched, and nothing of this export stays under the first name.
            Assert.Equal("-- an earlier export", File.ReadAllText(taken));
            Assert.False(File.Exists(Path.Combine(exportFolder, "SampleKb_NetModel_20261204-153045_impact.json")));
            Assert.Equal(3, Directory.GetFiles(exportFolder).Length);
        }

        [Fact]
        public void An_impact_only_export_never_lands_next_to_a_script_another_export_left()
        {
            WriteConversion("Invoice", ConversionXml("Invoice", code: "upd"));
            string exportFolder = Path.Combine(_root, "release");
            Directory.CreateDirectory(exportFolder);
            string strayScript = Path.Combine(exportFolder, "SampleKb_NetModel_20261204-153045_reorganization.sql");
            File.WriteAllText(strayScript, "-- an earlier export");

            var outcome = ReorgScriptExport.Evaluate(Run(SucceededOutput(), exitCode: 0, outputDirectory: exportFolder));

            Assert.True(outcome.Succeeded);
            Assert.Equal(ReorgScriptStatus.ImpactWithoutReorganization, outcome.Status);
            // Under the first name the report would sit beside a script that is not its own.
            Assert.Equal(Path.Combine(exportFolder, "SampleKb_NetModel_20261204-153045-2_impact.json"), (string)outcome.Report["export"]["impact"]);
            Assert.Equal(JTokenType.Null, outcome.Report["export"]["script"].Type);
            Assert.False(File.Exists(Path.Combine(exportFolder, "SampleKb_NetModel_20261204-153045_impact.json")));
            Assert.False(File.Exists(Path.Combine(exportFolder, "SampleKb_NetModel_20261204-153045-2_reorganization.sql")));
            Assert.Equal("-- an earlier export", File.ReadAllText(strayScript));
        }

        [Fact]
        public void Nothing_to_reorganize_is_exported_as_a_report_that_says_so()
        {
            string exportFolder = Path.Combine(_root, "release");

            var outcome = ReorgScriptExport.Evaluate(Run(SucceededOutput(), exitCode: 0, outputDirectory: exportFolder));

            Assert.True(outcome.Succeeded);
            Assert.Equal(ReorgScriptStatus.NoReorganizationNeeded, outcome.Status);
            string impactPath = (string)outcome.Report["export"]["impact"];
            Assert.Equal(new[] { impactPath }, Directory.GetFiles(exportFolder));
            JObject impact = JObject.Parse(File.ReadAllText(impactPath));
            Assert.Equal(JTokenType.Null, impact["script"].Type);
            Assert.False((bool)impact["reorganizationPending"]);
            Assert.False((bool)impact["reorganizationExecuted"]);
            Assert.False((bool)impact["tablesIncomplete"]);
            Assert.Empty((JArray)impact["tables"]);
        }

        [Fact]
        public void An_impact_report_that_cannot_be_exported_fails_the_task_and_keeps_the_verdict()
        {
            WriteConversion("Invoice", ConversionXml("Invoice", code: "upd"));
            string blocker = Path.Combine(_root, "blocker");
            File.WriteAllText(blocker, "x");
            string exportFolder = Path.Combine(blocker, "release");

            var outcome = ReorgScriptExport.Evaluate(Run(SucceededOutput(), exitCode: 0, outputDirectory: exportFolder));

            Assert.False(outcome.Succeeded);
            Assert.Equal(ReorgScriptStatus.ImpactWithoutReorganization, outcome.Status);
            Assert.Equal(ReorgScriptCodes.ExportFailed, outcome.Code);
            Assert.Contains("listed 1 table(s)", outcome.Message);
            Assert.Contains("The impact report could not be exported to '" + exportFolder + "'", outcome.Message);
            Assert.False(string.IsNullOrWhiteSpace((string)outcome.Report["export"]["error"]));
            Assert.Contains("impact files stay in the Knowledge Base folder", outcome.Hint);
        }

        [Fact]
        public void An_export_gives_up_when_no_name_is_free_instead_of_overwriting()
        {
            string script = WriteScript(_webFolder);
            string exportFolder = Path.Combine(_root, "release");
            Directory.CreateDirectory(exportFolder);
            const string stem = "SampleKb_NetModel_20261204-153045";
            for (int attempt = 1; attempt <= 100; attempt++)
                File.WriteAllText(Path.Combine(exportFolder, (attempt == 1 ? stem : stem + "-" + attempt) + "_impact.json"), "{}");

            var outcome = ReorgScriptExport.Evaluate(Run(StoppedOutput(), outputDirectory: exportFolder));

            Assert.False(outcome.Succeeded);
            Assert.Equal(ReorgScriptCodes.ExportFailed, outcome.Code);
            Assert.Contains("no free file name was found for this export", (string)outcome.Report["export"]["error"]);
            Assert.Equal(script, (string)outcome.Report["script"]["path"]);
            // Nothing was added to the folder and nothing in it was replaced.
            Assert.Equal(100, Directory.GetFiles(exportFolder).Length);
            Assert.All(Directory.GetFiles(exportFolder), f => Assert.Equal("{}", File.ReadAllText(f)));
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

        [Theory]
        [InlineData("abcdef", 3, "abc")]
        [InlineData("abc", 3, "abc")]
        [InlineData("abc", 10, "abc")]
        [InlineData(null, 3, null)]
        // A cut that would fall inside a surrogate pair moves back one character: half a pair is not valid JSON text.
        [InlineData("ab\U0001F600cd", 3, "ab")]
        [InlineData("ab\U0001F600cd", 4, "ab\U0001F600")]
        public void A_cut_text_never_ends_in_half_of_a_surrogate_pair(string text, int limit, string expected)
        {
            Assert.Equal(expected, ReorgScriptExport.Head(text, limit));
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
            // Accepted under its one spelling: no quotes, no separator at the end.
            Assert.Equal(sibling, accepted);
            Assert.False(ReorgScriptExport.IsSameOrInside(sibling, _kb));
            Assert.True(ReorgScriptExport.IsSameOrInside(Path.Combine(_kb, "a", "b"), _kb + @"\"));
        }

        [Fact]
        public void The_extended_length_spelling_of_a_folder_is_judged_as_the_plain_one()
        {
            var refusal = ReorgScriptExport.CheckRequest(false, @"\\?\" + Path.Combine(_kb, "exports"), _kb, out string accepted);

            Assert.NotNull(refusal);
            Assert.Equal(ReorgScriptCodes.OutputInvalid, refusal.Code);
            Assert.Contains("outside the Knowledge Base", refusal.Message);
            Assert.Null(accepted);
            // The same spelling of a folder outside the Knowledge Base is taken, as the plain path.
            Assert.Null(ReorgScriptExport.CheckRequest(false, @"\\?\" + Path.Combine(_root, "release"), _kb, out accepted));
            Assert.Equal(Path.Combine(_root, "release"), accepted);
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
        // One folder has one spelling: the separator at the end goes, except the root's own.
        [InlineData(@"D:\releases\2026-12\", @"D:\releases\2026-12")]
        [InlineData("D:/releases/2026-12//", @"D:\releases\2026-12")]
        [InlineData(@"\\fileserver\releases\2026-12\", @"\\fileserver\releases\2026-12")]
        [InlineData(@"D:\", @"D:\")]
        [InlineData("D:/", @"D:\")]
        // The extended-length spelling names the same folder as the plain one.
        [InlineData(@"\\?\D:\releases\2026-12", @"D:\releases\2026-12")]
        [InlineData(@"\\?\UNC\fileserver\releases\2026-12", @"\\fileserver\releases\2026-12")]
        [InlineData(@"\\?\unc\fileserver\releases\2026-12", @"\\fileserver\releases\2026-12")]
        // Any other device path is not a folder path this action takes.
        [InlineData(@"\\.\D:\releases", null)]
        [InlineData(@"\\?\Volume{b75e2c83-0000-0000-0000-602f00000000}\releases", null)]
        [InlineData(@"\\?\", null)]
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
            int tasksBefore = Registry("_tasks").Values.Count(t => ReorgScriptExport.IsAction(t.Action));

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
            Assert.Equal(tasksBefore, Registry("_tasks").Values.Count(t => ReorgScriptExport.IsAction(t.Action)));
        }

        [Fact]
        public void The_plan_without_an_export_folder_says_nothing_is_exported()
        {
            JObject plan = ReorgScriptExport.DescribePlan(null);

            Assert.Equal(JTokenType.Null, plan["outputDir"].Type);
            Assert.Contains("no export requested", (string)plan["steps"].Last);
            // The plan says what the run checks before it does any work, and what it leaves behind.
            string steps = plan["steps"].ToString();
            Assert.Contains("which environment is active in it", steps);
            // A request that names no environment is answered for whichever is active.
            Assert.Equal(JTokenType.Null, plan["environment"].Type);
            Assert.DoesNotContain("This request names", steps);
            Assert.Contains("the generator that runs its reorganization", steps);
            Assert.Contains("The database is not touched", (string)plan["effects"]);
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
            // The name the caller gave goes along with the command, as written: the run is what checks it
            // against the environment that is active in the Knowledge Base on disk.
            Assert.Equal("DEFAULT", (string)json["result"]["reorgScript"]["environment"]);
            Assert.Contains(
                "This request names 'DEFAULT': the run is refused when another one is active.",
                (string)json["result"]["reorgScript"]["steps"].First);
        }

        [Theory]
        [InlineData("  Prod  ", "Prod")]
        [InlineData("Prod", "Prod")]
        [InlineData("   ", null)]
        [InlineData(null, null)]
        public void The_plan_names_the_environment_the_request_names(string named, string expected)
        {
            var json = JObject.Parse(new BuildService().ReorgScript(
                null, null, dryRun: true, queueLifecycle: true, evolution3: false, environment: named));

            JObject plan = (JObject)json["result"]["reorgScript"];
            Assert.Equal(expected, (string)plan["environment"]);
            Assert.Equal(expected != null, ((string)plan["steps"].First).Contains("This request names '" + expected + "'"));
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
            Assert.Equal(1, (int)status.ReorgScript["msBuildExitCode"]);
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

        private static ConcurrentDictionary<string, BuildService.BuildTaskStatus> Registry(string field) =>
            (ConcurrentDictionary<string, BuildService.BuildTaskStatus>)typeof(BuildService)
                .GetField(field, BindingFlags.Static | BindingFlags.NonPublic)!.GetValue(null)!;

        private static ReorgScriptRequest Asked(JObject answer)
        {
            Assert.True(BuildService.TryGetBuildTaskForTest((string)answer["operationId"], out BuildService.BuildTaskStatus status));
            return status.ReorgScriptRequest;
        }

        [Fact]
        public void Two_requests_are_the_same_work_only_when_they_export_to_the_same_folder_and_name_the_same_environment()
        {
            string none = ReorgScriptExport.AdmissionVariant(new ReorgScriptRequest());
            string first = ReorgScriptExport.AdmissionVariant(new ReorgScriptRequest { OutputDirectory = @"D:\Releases\A" });
            string sameInAnotherCase = ReorgScriptExport.AdmissionVariant(new ReorgScriptRequest { OutputDirectory = @"d:\releases\a" });
            string other = ReorgScriptExport.AdmissionVariant(new ReorgScriptRequest { OutputDirectory = @"D:\Releases\B" });
            string named = ReorgScriptExport.AdmissionVariant(new ReorgScriptRequest { OutputDirectory = @"D:\Releases\A", Environment = " NetModel " });
            string namedInAnotherCase = ReorgScriptExport.AdmissionVariant(new ReorgScriptRequest { OutputDirectory = @"D:\Releases\A", Environment = "netmodel" });
            string namedOther = ReorgScriptExport.AdmissionVariant(new ReorgScriptRequest { OutputDirectory = @"D:\Releases\A", Environment = "Other" });

            Assert.Null(ReorgScriptExport.AdmissionVariant(null));
            Assert.StartsWith("reorg_script:", none);
            Assert.Equal(first, sameInAnotherCase);
            Assert.NotEqual(first, other);
            Assert.NotEqual(first, none);
            // A request that names an environment is refused when another one is active: it is not the
            // same work as one that takes whichever is active.
            Assert.Equal(named, namedInAnotherCase);
            Assert.NotEqual(named, first);
            Assert.NotEqual(named, namedOther);
        }

        [Fact]
        public void Requests_waiting_behind_a_build_are_told_apart_and_already_carry_what_was_asked()
        {
            string folderA = Path.Combine(_root, "release-a");
            string folderB = Path.Combine(_root, "release-b");
            var created = new List<string>();
            string runningId = "seed" + Guid.NewGuid().ToString("N").Substring(0, 4);
            string previousConcurrent = Environment.GetEnvironmentVariable("GXMCP_ALLOW_CONCURRENT_BUILDS");
            string previousKb = Environment.GetEnvironmentVariable("GX_KB_PATH");
            Environment.SetEnvironmentVariable("GXMCP_ALLOW_CONCURRENT_BUILDS", null);
            Environment.SetEnvironmentVariable("GX_KB_PATH", _kb);
            BuildService.ResetBuildAdmissionForTest();
            // A build is under way in this Worker, so every request below waits behind it and nothing runs.
            Registry("_inFlightBuilds")[runningId] = new BuildService.BuildTaskStatus
            {
                TaskId = runningId, Action = "Build", Target = "Customer", Status = "Running", Phase = "Compiling", StartedAt = DateTime.UtcNow
            };
            try
            {
                var service = new BuildService();
                JObject Ask(string folder, string environment = null)
                {
                    JObject answer = JObject.Parse(service.ReorgScript(
                        null, folder, dryRun: false, queueLifecycle: true, evolution3: false, environment: environment));
                    created.Add((string)answer["operationId"]);
                    return answer;
                }

                JObject first = Ask(folderA);
                JObject sameFolder = Ask(folderA.ToUpperInvariant() + @"\");
                JObject otherFolder = Ask(folderB);
                JObject noFolder = Ask(null);
                JObject named = Ask(folderA, " NetModel ");
                JObject namedAgain = Ask(folderA, "netmodel");

                Assert.Equal("Queued", (string)first["status"]);
                Assert.NotEqual(runningId, (string)first["operationId"]);
                // The same folder under another spelling is the same work, and so is the same environment...
                Assert.True((bool)sameFolder["coalesced"]);
                Assert.Equal((string)first["operationId"], (string)sameFolder["operationId"]);
                Assert.True((bool)namedAgain["coalesced"]);
                Assert.Equal((string)named["operationId"], (string)namedAgain["operationId"]);
                // ...another folder, no folder at all or a named environment is other work, with a task of its own.
                JObject[] separate = { first, otherFolder, noFolder, named };
                Assert.All(separate, answer => Assert.False((bool)answer["coalesced"]));
                Assert.Equal(new[] { 1, 2, 3, 4 }, separate.Select(answer => (int)answer["queuePosition"]).ToArray());
                Assert.Equal(4, separate.Select(answer => (string)answer["operationId"]).Distinct().Count());

                // Each waiting task carries its own request.
                Assert.Equal(folderA, Asked(first).OutputDirectory);
                Assert.Null(Asked(first).Environment);
                Assert.Equal(folderB, Asked(otherFolder).OutputDirectory);
                Assert.Null(Asked(noFolder).OutputDirectory);
                Assert.Equal(folderA, Asked(named).OutputDirectory);
                Assert.Equal("NetModel", Asked(named).Environment);
            }
            finally
            {
                BuildService.ResetBuildAdmissionForTest();
                Registry("_inFlightBuilds").TryRemove(runningId, out _);
                foreach (string id in created.Where(id => id != null).Distinct()) Registry("_tasks").TryRemove(id, out _);
                Environment.SetEnvironmentVariable("GXMCP_ALLOW_CONCURRENT_BUILDS", previousConcurrent);
                Environment.SetEnvironmentVariable("GX_KB_PATH", previousKb);
            }
        }

        [Fact]
        public void A_task_knows_what_it_was_asked_from_the_moment_it_is_admitted()
        {
            var request = new ReorgScriptRequest { OutputDirectory = @"D:\releases\2026-12", Environment = "NetModel" };

            var queued = BuildService.CreateAdmissionStatus("adm00001", ReorgScriptExport.WorkerAction, null,
                new List<string>(), "kb", queued: true, queuePosition: 1, reorgScriptRequest: request);
            var running = BuildService.CreateAdmissionStatus("adm00002", "reorgscript", null,
                new List<string>(), "kb", queued: false, queuePosition: 0, reorgScriptRequest: request);
            var build = BuildService.CreateAdmissionStatus("adm00003", "Build", "SampleProc",
                new List<string> { "SampleProc" }, "kb", queued: true, queuePosition: 1, reorgScriptRequest: request);

            // A queued task is started by whoever ends the active build, which can be before the request
            // that queued it has finished filling its status in.
            Assert.Equal("Queued", queued.Status);
            Assert.Same(request, queued.ReorgScriptRequest);
            Assert.Same(request, running.ReorgScriptRequest);
            // A task of another kind never carries it.
            Assert.Null(build.ReorgScriptRequest);
        }

        [Theory]
        [InlineData(false, false)]  // admitted to run at once
        [InlineData(false, true)]   // queued behind a build
        [InlineData(true, false)]   // concurrent builds allowed: there is no queue
        public void Every_way_a_request_is_admitted_hands_the_task_what_was_asked(bool concurrentAllowed, bool behindABuild)
        {
            var request = new ReorgScriptRequest { OutputDirectory = @"D:\releases\2026-12", Environment = "NetModel" };
            // A Knowledge Base path of this test's own, so no other admission shares its queue.
            string kbPath = Path.Combine(_root, "admission-kb");
            string runningId = "seed" + Guid.NewGuid().ToString("N").Substring(0, 4);
            string admittedId = null;
            string previousConcurrent = Environment.GetEnvironmentVariable("GXMCP_ALLOW_CONCURRENT_BUILDS");
            Environment.SetEnvironmentVariable("GXMCP_ALLOW_CONCURRENT_BUILDS", concurrentAllowed ? "1" : null);
            BuildService.ResetBuildAdmissionForTest();
            if (behindABuild)
            {
                Registry("_inFlightBuilds")[runningId] = new BuildService.BuildTaskStatus
                {
                    TaskId = runningId, Action = "Build", Target = "Customer", KbPath = kbPath,
                    Status = "Running", Phase = "Compiling", StartedAt = DateTime.UtcNow
                };
            }
            try
            {
                MethodInfo admit = typeof(BuildService).GetMethod("AdmitBuildRequest", BindingFlags.Static | BindingFlags.NonPublic);
                Assert.True(admit != null, "BuildService no longer admits through AdmitBuildRequest");
                object decision = admit.Invoke(null, new object[]
                {
                    kbPath, ReorgScriptExport.WorkerAction, null, "none", 200, false, false, false, false, false,
                    null, true, ReorgScriptExport.AdmissionVariant(request), null, request
                });
                object entry = decision.GetType().GetField("Entry")!.GetValue(decision);
                var status = (BuildService.BuildTaskStatus)entry.GetType().GetField("Status")!.GetValue(entry);
                admittedId = status.TaskId;

                if (behindABuild) Assert.Equal("Queued", status.Status);
                Assert.Same(request, status.ReorgScriptRequest);
            }
            finally
            {
                BuildService.ResetBuildAdmissionForTest();
                Registry("_inFlightBuilds").TryRemove(runningId, out _);
                if (admittedId != null) Registry("_tasks").TryRemove(admittedId, out _);
                Environment.SetEnvironmentVariable("GXMCP_ALLOW_CONCURRENT_BUILDS", previousConcurrent);
            }
        }

        [Fact]
        public void Build_hands_the_admission_both_the_variant_and_the_request()
        {
            string source = GxMcp.TestSupport.RepoSource.WithoutComments("src", "GxMcp.Worker", "Services", "BuildService.cs")
                .Replace("\r\n", "\n");
            int admit = source.IndexOf("var admission = AdmitBuildRequest(", StringComparison.Ordinal);
            Assert.True(admit > 0, "Build no longer admits through AdmitBuildRequest");
            string call = source.Substring(admit, source.IndexOf(");", admit, StringComparison.Ordinal) - admit);
            Assert.Contains("ReorgScriptExport.AdmissionVariant(reorgScriptRequest)", call);
            Assert.Contains("reorgScriptRequest: reorgScriptRequest", call);
        }

        // ---------- one impact analysis at a time ----------

        [Fact]
        public void The_gate_lets_one_impact_analysis_in_and_says_who_holds_it()
        {
            Assert.Equal(42, ImpactAnalysisGate.Run("first", () => 42));
            // It is free again after an analysis, also after one that threw.
            Assert.Throws<FormatException>(() => ImpactAnalysisGate.Run<int>("failing", () => throw new FormatException("analysis failed")));
            Assert.Null(ImpactAnalysisGate.Holder);

            Assert.True(ImpactAnalysisGate.TryEnter("reorg_script", 0));
            try
            {
                Assert.Equal("reorg_script", ImpactAnalysisGate.Holder);
                Assert.False(ImpactAnalysisGate.TryEnter("another", 0));
                bool ran = false;
                // Its own exception: who asked tells an analysis that did not run from one that failed.
                var refused = Assert.Throws<ImpactAnalysisBusyException>(() => ImpactAnalysisGate.Run("reorg_preview", () => ran = true));
                Assert.False(ran);
                Assert.Equal("reorg_script", refused.Holder);
                Assert.Contains("(reorg_script)", refused.Message);
                Assert.Contains("Run this one again when it ends", refused.Message);
                // Being refused did not take the holder's place.
                Assert.Equal("reorg_script", ImpactAnalysisGate.Holder);
            }
            finally { ImpactAnalysisGate.Exit(); }

            Assert.Null(ImpactAnalysisGate.Holder);
            Assert.True(ImpactAnalysisGate.Run("after", () => true));
        }

        [Fact]
        public void Every_deep_impact_analysis_of_the_Worker_goes_through_the_gate()
        {
            string source = GxMcp.TestSupport.RepoSource.WithoutComments("src", "GxMcp.Worker", "Services", "ReorgImpactService.cs");

            int calls = Regex.Matches(source, @"\.ImpactDatabase\(").Count;
            int gated = Regex.Matches(source, @"ImpactAnalysisGate\.Run\(\s*""[^""]+""\s*,\s*\(\)\s*=>\s*\w+\.ImpactDatabase\(").Count;

            Assert.True(calls > 0, "the deep impact analysis is no longer in ReorgImpactService");
            Assert.Equal(calls, gated);
        }

        [Fact]
        public void An_analysis_the_gate_turned_away_is_answered_as_a_retryable_error()
        {
            // An answer is kept by the Gateway and repeated to the same question; an error never is. Told inside
            // an answer, "another analysis is running" would be repeated after that analysis had ended.
            var envelope = JObject.Parse(ReorgImpactService.AnalysisBusy(new ImpactAnalysisBusyException("reorg_script"), "Customer"));

            Assert.Equal("error", (string)envelope["status"]);
            Assert.Null(envelope["result"]);
            Assert.Equal("Customer", (string)envelope["target"]);
            Assert.Equal("ImpactAnalysisBusy", (string)envelope["error"]["code"]);
            Assert.Equal(ReorgImpactService.AnalysisBusyCode, (string)envelope["error"]["code"]);
            Assert.True((bool)envelope["error"]["retryable"]);
            Assert.Contains("(reorg_script)", (string)envelope["error"]["message"]);
            Assert.Contains("Nothing was analysed", (string)envelope["error"]["hint"]);
            Assert.Contains("lifecycle action=status", (string)envelope["error"]["hint"]);

            // The analysis of the whole Knowledge Base has no target to name.
            var whole = JObject.Parse(ReorgImpactService.AnalysisBusy(new ImpactAnalysisBusyException(null)));
            Assert.Null(whole["target"]);
            Assert.Contains("(unknown)", (string)whole["error"]["message"]);
        }

        [Fact]
        public void Every_deep_impact_analysis_hands_over_the_gates_refusal_instead_of_reporting_a_failed_analysis()
        {
            string source = GxMcp.TestSupport.RepoSource.WithoutComments("src", "GxMcp.Worker", "Services", "ReorgImpactService.cs")
                .Replace("\r\n", "\n");

            // Right after each gated analysis, the first catch is the refusal's, and it returns the error.
            var gatedCalls = Regex.Matches(source, @"ImpactAnalysisGate\.Run\(");
            Assert.True(gatedCalls.Count > 0, "the deep impact analysis no longer goes through the gate");
            foreach (Match call in gatedCalls)
            {
                int firstCatch = source.IndexOf("catch (", call.Index, StringComparison.Ordinal);
                Assert.True(firstCatch > 0, "a gated analysis is no longer inside a try");
                string handler = source.Substring(firstCatch, source.IndexOf('}', firstCatch) - firstCatch);
                Assert.StartsWith("catch (ImpactAnalysisBusyException busy)", handler);
                Assert.Matches(@"\{\s*return AnalysisBusy\(busy(, \w+)?\);\s*$", handler);
                Assert.DoesNotContain("deepError", handler);
            }
            // The preview of one object names it; the analysis of the whole Knowledge Base has no target.
            Assert.Equal(1, Regex.Matches(source, @"return AnalysisBusy\(busy, name\);").Count);
            Assert.Equal(1, Regex.Matches(source, @"return AnalysisBusy\(busy\);").Count);
            Assert.Equal(2, gatedCalls.Count);

            // The analysis of the whole Knowledge Base runs in a helper: what it returns is the service's answer.
            Assert.Matches(
                @"string analysisBusy = ApplyDeepAnalysis\(model, result, deep\);\s*if \(analysisBusy != null\) return analysisBusy;",
                source);
            Assert.Equal(1, Regex.Matches(source, @"\bApplyDeepAnalysis\(model, result, deep\)").Count);
        }
    }
}
