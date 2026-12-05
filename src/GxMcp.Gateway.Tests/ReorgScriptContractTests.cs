using System;
using System.IO;
using System.Linq;
using GxMcp.Gateway.Routers;
using Newtonsoft.Json.Linq;
using Xunit;

namespace GxMcp.Gateway.Tests
{
    // genexus_lifecycle action=reorg_script: the published contract (schema, routing, classification, help)
    // and the Gateway side of the lifecycle task (dispatch, admission identity, worker command, compaction).
    public class ReorgScriptContractTests
    {
        private const string Folder = @"D:\releases\2026-12";

        private static JObject LifecycleSchema()
        {
            // tool_definitions.json is copied beside the test binaries by the Gateway project.
            string path = Path.Combine(AppContext.BaseDirectory, "tool_definitions.json");
            Assert.True(File.Exists(path), "tool_definitions.json was not copied beside the test binaries.");
            var tools = JArray.Parse(File.ReadAllText(path));
            return (JObject)tools.Single(t => (string?)t["name"] == "genexus_lifecycle");
        }

        [Fact]
        public void Schema_publishes_the_action_and_its_export_folder()
        {
            var schema = LifecycleSchema();
            var props = (JObject)schema["inputSchema"]!["properties"]!;
            var actions = ((JArray)props["action"]!["enum"]!).Select(a => (string?)a).ToList();

            Assert.Contains("reorg_script", actions);
            Assert.Equal("string", (string?)props["outputDir"]?["type"]);
            Assert.Contains("reorg_script", (string?)props["outputDir"]!["description"]);
            // A relative folder would be resolved against the Worker's own directory: the schema asks for a full one.
            Assert.Contains("absolute folder outside the KB", (string?)props["outputDir"]!["description"]);
            Assert.Contains("reorg_script", (string?)props["dryRun"]!["description"]);
            Assert.Contains("reorg_script", (string?)props["wait_until_done"]!["description"]);
            // The script covers the whole Knowledge Base: the schema says a target is rejected.
            Assert.Contains("reorg_script reject target", (string?)props["target"]!["description"]);
            // What tells this action from the one that runs the reorganization.
            Assert.Contains("without running it", (string?)schema["description"]);
        }

        [Fact]
        public void Routes_to_the_worker_ReorgScript_action_carrying_folder_environment_and_dryRun()
        {
            var routed = new SystemRouter().ConvertToolCall("genexus_lifecycle", new JObject
            {
                ["action"] = "reorg_script",
                ["outputDir"] = Folder,
                ["environment"] = "Default",
                ["dryRun"] = true
            });
            Assert.NotNull(routed);

            var cmd = JObject.FromObject(routed!);
            Assert.Equal("Build", (string?)cmd["module"]);
            Assert.Equal("ReorgScript", (string?)cmd["action"]);
            Assert.Equal(Folder, (string?)cmd["outputDir"]);
            Assert.Equal("Default", (string?)cmd["environment"]);
            Assert.True((bool?)cmd["dryRun"]);
            Assert.True((bool?)cmd["queueLifecycle"]);
        }

        [Fact]
        public void A_target_is_forwarded_so_the_worker_can_refuse_it_and_dryRun_defaults_to_a_real_run()
        {
            var cmd = JObject.FromObject(new SystemRouter().ConvertToolCall("genexus_lifecycle", new JObject
            {
                ["action"] = "reorg_script",
                ["target"] = "Customer"
            })!);

            Assert.Equal("Customer", (string?)cmd["target"]);
            Assert.False((bool?)cmd["dryRun"]);
            Assert.Equal(JTokenType.Null, cmd["outputDir"]!.Type);
        }

        [Fact]
        public void The_actions_that_run_or_preview_a_reorganization_keep_their_own_routes()
        {
            var router = new SystemRouter();

            var reorg = JObject.FromObject(router.ConvertToolCall("genexus_lifecycle", new JObject { ["action"] = "reorg" })!);
            var preview = JObject.FromObject(router.ConvertToolCall("genexus_lifecycle", new JObject { ["action"] = "reorg_preview" })!);

            Assert.Equal("Reorg", (string?)reorg["action"]);
            Assert.Equal("ReorgPreview", (string?)preview["action"]);
            Assert.Null(reorg["outputDir"]);
            Assert.Null(preview["outputDir"]);
        }

        [Theory]
        [InlineData("ReorgScript")]
        [InlineData("reorg_script")]
        [InlineData("REORG_SCRIPT")]
        public void The_legacy_build_route_carries_what_decides_what_the_action_does(string spelled)
        {
            // Without them a dryRun asked through this route would run for real, and the export folder would be dropped.
            var cmd = JObject.FromObject(new SystemRouter().ConvertToolCall("genexus_build", new JObject
            {
                ["action"] = spelled,
                ["outputDir"] = Folder,
                ["environment"] = "Default",
                ["dryRun"] = true
            })!);

            Assert.Equal("Build", (string?)cmd["module"]);
            Assert.Equal("ReorgScript", (string?)cmd["action"]);
            Assert.Equal(Folder, (string?)cmd["outputDir"]);
            Assert.Equal("Default", (string?)cmd["environment"]);
            Assert.True((bool?)cmd["dryRun"]);
            Assert.True((bool?)cmd["queueLifecycle"]);
        }

        [Fact]
        public void The_legacy_build_route_runs_for_real_unless_dryRun_is_asked_and_forwards_a_target_to_be_refused()
        {
            var cmd = JObject.FromObject(new SystemRouter().ConvertToolCall("genexus_build", new JObject
            {
                ["action"] = "ReorgScript",
                ["target"] = "Customer"
            })!);

            Assert.False((bool?)cmd["dryRun"]);
            Assert.Equal("Customer", (string?)cmd["target"]);
            Assert.Equal(JTokenType.Null, cmd["outputDir"]!.Type);
            Assert.Equal(JTokenType.Null, cmd["environment"]!.Type);
        }

        [Fact]
        public void The_legacy_build_route_of_every_other_action_is_unchanged()
        {
            var cmd = JObject.FromObject(new SystemRouter().ConvertToolCall("genexus_build", new JObject
            {
                ["action"] = "Build",
                ["target"] = "SampleProc",
                ["outputDir"] = Folder,
                ["environment"] = "Default",
                ["dryRun"] = true
            })!);

            Assert.Equal("Build", (string?)cmd["module"]);
            Assert.Equal("Build", (string?)cmd["action"]);
            Assert.Equal("SampleProc", (string?)cmd["target"]);
            Assert.True((bool?)cmd["queueLifecycle"]);
            // Exactly what it sent before: the arguments of the script action are not forwarded for another one.
            Assert.Equal(4, cmd.Count);
        }

        [Fact]
        public void Is_a_mutating_action_and_only_its_dryRun_is_a_read_only_preview()
        {
            Assert.False(OperationClassifier.IsReadOnly("genexus_lifecycle", new JObject { ["action"] = "reorg_script" }));
            Assert.False(OperationClassifier.IsReadOnly("genexus_lifecycle",
                new JObject { ["action"] = "reorg_script", ["outputDir"] = Folder }));
            Assert.True(OperationClassifier.IsReadOnly("genexus_lifecycle",
                new JObject { ["action"] = "reorg_script", ["dryRun"] = true }));
        }

        [Fact]
        public void Generating_the_script_asks_for_no_confirmation_while_running_the_reorganization_does()
        {
            // It never executes the reorganization, so it is not the destructive call the confirmation gate is for.
            Assert.Null(Program.DescribeDestructiveOperation("genexus_lifecycle", new JObject { ["action"] = "reorg_script" }));
            Assert.Null(Program.DescribeDestructiveOperation("genexus_lifecycle",
                new JObject { ["action"] = "reorg_script", ["outputDir"] = Folder }));
            Assert.NotNull(Program.DescribeDestructiveOperation("genexus_lifecycle", new JObject { ["action"] = "reorg" }));
        }

        [Fact]
        public void Help_describes_the_guarantees_a_caller_relies_on()
        {
            string help = ToolHelpCatalog.Get("genexus_lifecycle") ?? string.Empty;
            Assert.Contains("`reorg_script`", help);
            foreach (string term in new[]
            {
                "FailIfReorg", "DoNotExecuteReorg", "outputDir", "dryRun", "wait_until_done", "reorgScript",
                "ScriptGenerated", "NoReorganizationNeeded", "ImpactWithoutReorganization", "Refused", "Failed",
                "reorganizationExecuted", "reorganizationPending", "needsConversionProgram", "msBuildExitCode",
                "_reorganization.sql", "_impact.json", "TargetNotSupported", "ReorgScriptNotSupported",
                "ReorgScriptEnvironmentNotSupported", "ReorgScriptOutputInvalid", "ReorgScriptDeployToCloud",
                "ReorgScriptGeneratorNotSupported", "ReorgScriptBusy", "ReorgScriptNotStarted", "ReorgScriptInterrupted",
                "ReorgScriptNotGenerated", "ReorgScriptUnverified", "ReorgScriptTimedOut", "ReorgScriptExportFailed",
                // What the report says about the run itself, beyond the script.
                "sessionEnvironment", "reorganizationGenerator", "tablesIncomplete", "outputErrors",
                // What the analyses answer while the script is being generated: an error, which is never repeated from cache.
                "the retryable error `ImpactAnalysisBusy`",
                "an absolute folder outside the Knowledge Base"
            })
                Assert.Contains(term, help);
            // The exit code is published under one spelling, the one the task itself carries.
            Assert.DoesNotContain("msbuildExitCode", help);
        }

        // ---------- the Gateway side of the lifecycle task ----------

        [Fact]
        public void A_real_run_is_dispatched_as_a_lifecycle_job_and_a_plan_is_not()
        {
            var run = new JObject { ["outputDir"] = Folder };
            Assert.True(Program.ShouldDispatchLifecycleBuildAsync("genexus_lifecycle", "reorg_script", run));
            Assert.True(Program.ShouldDispatchLifecycleBuildAsync("genexus_lifecycle", "REORG_SCRIPT", new JObject()));
            Assert.False(Program.ShouldDispatchLifecycleBuildAsync("genexus_lifecycle", "reorg_script",
                new JObject { ["outputDir"] = Folder, ["dryRun"] = true }));
            Assert.False(Program.ShouldDispatchLifecycleBuildAsync("genexus_edit", "reorg_script", run));
        }

        [Fact]
        public void The_worker_command_of_a_job_is_ReorgScript_with_the_folder_and_the_cancel_token()
        {
            var cmd = Program.BuildAsyncLifecycleCommand("reorg_script", new JObject
            {
                ["outputDir"] = Folder,
                ["environment"] = "Default"
            }, "job-rs-1");

            Assert.Equal("Build", (string?)cmd["module"]);
            Assert.Equal("ReorgScript", (string?)cmd["action"]);
            Assert.Equal(Folder, (string?)cmd["outputDir"]);
            Assert.Equal("Default", (string?)cmd["environment"]);
            Assert.Equal("job-rs-1", (string?)cmd["cancelToken"]);
            Assert.True((bool?)cmd["queueLifecycle"]);
            Assert.False((bool?)cmd["dryRun"]);
        }

        [Fact]
        public void Running_the_reorganization_and_building_do_not_become_the_script_action()
        {
            var reorg = Program.BuildAsyncLifecycleCommand("reorg", new JObject { ["outputDir"] = Folder }, "job-r-1");
            var build = Program.BuildAsyncLifecycleCommand("build", new JObject { ["target"] = "SampleProc", ["outputDir"] = Folder }, "job-b-1");

            Assert.Equal("Reorg", (string?)reorg["action"]);
            Assert.Null(reorg["outputDir"]);
            Assert.Equal("Build", (string?)build["action"]);
            Assert.Null(build["outputDir"]);
        }

        [Fact]
        public void Requests_that_export_to_different_folders_are_different_operations()
        {
            string Key(JObject args) => Program.BuildLifecycleRequestKey("reorg_script", args);

            string none = Key(new JObject());
            string first = Key(new JObject { ["outputDir"] = Folder });

            Assert.NotEqual(none, first);
            Assert.NotEqual(first, Key(new JObject { ["outputDir"] = @"D:\releases\2027-01" }));
            // The same folder asked for twice is one operation, whatever its spelling or the wait.
            Assert.Equal(first, Key(new JObject { ["outputDir"] = "  " + Folder.ToUpperInvariant() + "  " }));
            Assert.Equal(first, Key(new JObject { ["outputDir"] = Folder, ["wait_seconds"] = 5, ["wait_until_done"] = false }));
            Assert.Equal(first, Key(new JObject { ["outputDir"] = Folder + @"\" }));
            Assert.Equal(first, Key(new JObject { ["outputDir"] = Folder.Replace('\\', '/') + "/" }));
            Assert.Equal(first, Key(new JObject { ["outputDir"] = "\"" + Folder + "\"" }));
            Assert.DoesNotContain("outputDir", none);
        }

        [Theory]
        [InlineData(@"D:\releases\2026-12", @"d:\releases\2026-12")]
        [InlineData(@"  D:\Releases\2026-12\  ", @"d:\releases\2026-12")]
        [InlineData("D:/releases/2026-12//", @"d:\releases\2026-12")]
        [InlineData("\"D:\\releases\\2026-12\"", @"d:\releases\2026-12")]
        // Blanks a caller left inside the quotes are not part of the folder either.
        [InlineData("\"  D:\\releases\\2026-12  \"", @"d:\releases\2026-12")]
        [InlineData(@"\\FileServer\share\reorg\", @"\\fileserver\share\reorg")]
        // The separator that closes a drive root is the root's own.
        [InlineData(@"D:\", @"d:\")]
        [InlineData("D:/", @"d:\")]
        [InlineData(null, "")]
        [InlineData("   ", "")]
        public void A_folder_has_one_spelling_in_the_identity_of_a_request(string? written, string expected)
        {
            Assert.Equal(expected, Program.NormalizeLifecycleOutputDir(written));
        }

        [Fact]
        public void The_admission_identity_of_every_other_action_is_unchanged()
        {
            // Another action does not read the folder, so a stray outputDir is not part of what it is.
            Assert.Equal(
                Program.BuildLifecycleRequestKey("build", new JObject { ["target"] = "SampleProc" }),
                Program.BuildLifecycleRequestKey("build", new JObject { ["target"] = "SampleProc", ["outputDir"] = Folder }));
            Assert.DoesNotContain("outputDir",
                Program.BuildLifecycleRequestKey("reorg", new JObject { ["outputDir"] = Folder }));
            // And generating the script is never the same operation as running the reorganization.
            Assert.NotEqual(
                Program.BuildLifecycleRequestKey("reorg", new JObject()),
                Program.BuildLifecycleRequestKey("reorg_script", new JObject()));
        }

        [Fact]
        public void The_accepted_payload_names_the_action()
        {
            var payload = Program.BuildAsyncLifecycleAcceptedPayload(new JobEntry { Id = "rs123", EstimatedSeconds = 30 }, "reorg_script");

            Assert.Equal("rs123", (string?)payload["operationId"]);
            Assert.Equal("op:rs123", (string?)payload["pollTarget"]);
            Assert.Contains("Reorganization script accepted;", (string?)payload["hint"]);
            // Not the wording of the action that runs the reorganization.
            Assert.DoesNotContain("Reorganization accepted;", (string?)payload["hint"]);
        }

        // ---------- what the compact shape keeps ----------

        private static JObject WorkerResult()
            => new JObject
            {
                ["Status"] = "Succeeded",
                ["ErrorCount"] = 0,
                ["WarningCount"] = 0,
                ["ExitCode"] = 0,
                ["msBuildExitCode"] = 1,
                ["reorgScript"] = new JObject
                {
                    ["status"] = "ScriptGenerated",
                    ["reorganizationExecuted"] = false,
                    ["reorganizationPending"] = true,
                    ["stoppedBy"] = "FailIfReorg",
                    ["script"] = new JObject
                    {
                        ["path"] = @"C:\KB\Sample\NetModel\web\ReorganizationScript.txt",
                        ["sha256"] = new string('a', 64),
                        ["text"] = "CREATE TABLE [Invoice] ([InvoiceId] INT NOT NULL)\r\n",
                        ["textTruncated"] = false
                    },
                    ["tables"] = new JArray(new JObject { ["table"] = "Invoice", ["statementCount"] = 1 }),
                    ["export"] = new JObject { ["directory"] = Folder }
                }
            };

        [Fact]
        public void The_compact_shape_keeps_the_whole_report()
        {
            var raw = WorkerResult();

            var compact = LifecycleResponseShaper.CompactObject(raw);

            Assert.True(JToken.DeepEquals(raw["reorgScript"], compact["reorgScript"]));
            Assert.Equal("Succeeded", (string?)compact["Status"]);
            Assert.Equal(0, (int?)compact["ExitCode"]);
            // What MSBuild itself returned stays visible next to the task's own exit code.
            Assert.Equal(1, (int?)compact["msBuildExitCode"]);
        }

        [Fact]
        public void Compacting_does_not_change_the_workers_own_report()
        {
            var raw = WorkerResult();
            string before = raw.ToString();

            var compact = LifecycleResponseShaper.CompactObject(raw);
            ((JObject)compact["reorgScript"]!)["status"] = "changed";

            Assert.Equal(before, raw.ToString());
        }

        [Fact]
        public void A_task_of_another_action_gains_no_report()
        {
            var compact = LifecycleResponseShaper.CompactObject(new JObject { ["Status"] = "Succeeded", ["ErrorCount"] = 0, ["WarningCount"] = 0 });

            Assert.Null(compact["reorgScript"]);
        }

        [Fact]
        public void A_status_envelope_carries_the_report_in_its_result()
        {
            var job = new JobEntry { Id = "rsenv1", EstimatedSeconds = 30 };

            var envelope = Program.BuildWorkerLifecycleStatusEnvelope(job, WorkerResult(), new JObject(), 0, "terminal");

            Assert.Equal("succeeded", (string?)envelope["status"]);
            Assert.Equal("ScriptGenerated", (string?)envelope["result"]!["reorgScript"]!["status"]);
            Assert.False((bool?)envelope["result"]!["reorgScript"]!["reorganizationExecuted"]);
            Assert.Equal(Folder, (string?)envelope["result"]!["reorgScript"]!["export"]!["directory"]);
        }
    }
}
