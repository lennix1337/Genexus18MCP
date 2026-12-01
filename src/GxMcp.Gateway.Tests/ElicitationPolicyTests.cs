using System.Collections.Generic;
using System.Threading.Tasks;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using Xunit;

namespace GxMcp.Gateway.Tests
{
    public sealed partial class ElicitationTests
    {
        public static IEnumerable<object[]> ConfirmableWritePolicyCases()
        {
            var calls = new (string Tool, string Args)[]
            {
                ("genexus_edit", "{\"name\":\"CustomerWW\",\"part\":\"PatternInstance\",\"mode\":\"full\",\"content\":\"<Instance />\"}"),
                ("genexus_edit", "{\"name\":\"P\",\"part\":\"Source\",\"content\":\"msg('new')\"}"),
                ("genexus_edit", "{\"targets\":[{\"name\":\"P\",\"part\":\"Source\",\"content\":\"msg('new')\"}]}"),
                ("genexus_edit", "{\"name\":\"P\",\"parts\":[{\"part\":\"Source\",\"mode\":\"full\",\"content\":\"msg('new')\"}]}"),
                ("genexus_edit", "{\"name\":\"P\",\"parts\":[{\"part\":\"Source\",\"content\":\"msg('new')\"},{\"part\":\"Rules\",\"content\":\"parm();\"}]}"),
                ("genexus_edit_and_build", "{\"name\":\"P\",\"part\":\"Source\",\"content\":\"msg('new')\"}"),
                ("genexus_write_object", "{\"name\":\"P\",\"part\":\"Source\",\"code\":\"msg('new')\"}"),
                ("genexus_transfer", "{\"action\":\"import\",\"file\":\"a.xpz\",\"dryRun\":false}"),
                ("genexus_io", "{\"action\":\"import_part\",\"name\":\"P\",\"inputPath\":\"p.txt\"}"),
                ("genexus_io", "{\"action\":\"import_text_to_kb\",\"inputPath\":\"source\",\"format\":\"native\",\"dryRun\":false}"),
                ("genexus_lifecycle", "{\"action\":\"build_all\"}"),
                ("genexus_lifecycle", "{\"action\":\"rebuild\"}"),
                ("genexus_build", "{\"action\":\"BuildAll\"}")
            };
            foreach (var call in calls)
            foreach (string mode in new[] { "auto", "strict", "destructive-only" })
            foreach (bool confirm in new[] { false, true })
                yield return new object[] { call.Tool, call.Args, mode, confirm };
        }

        [Theory]
        [MemberData(nameof(ConfirmableWritePolicyCases))]
        public async Task ConfirmableWrite_RespectsConfiguredModeAndConfirm(
            string tool, string arguments, string mode, bool confirm)
        {
            using var fixture = ElicitationFixture.Create(_ => new JObject { ["action"] = "decline" });
            ElicitationBroker.ModeOverrideForTest = ElicitationBroker.ParseMode(mode);
            var args = JObject.Parse(arguments);
            args["confirm"] = confirm;
            args["kb"] = "customer";
            var call = ElicitationFixture.ToolCall(tool, args);
            string original = call.ToString(Formatting.None);

            var (forwarded, refusal) = await Program.ConfirmDestructiveCallAsync(call, fixture.Session, default);

            bool shouldPrompt = mode == "strict" || (mode == "auto" && !confirm);
            Assert.Equal(shouldPrompt ? 1 : 0, fixture.Elicitations.Count);
            Assert.Equal(shouldPrompt ? Program.HumanDeclinedCode : null,
                refusal == null ? null : Program.ExtractErrorCode(refusal));
            Assert.Same(call, forwarded);
            Assert.Equal(original, call.ToString(Formatting.None));
        }

        [Theory]
        [InlineData(null)]
        [InlineData("false")]
        [InlineData("\"true\"")]
        [InlineData("1")]
        [InlineData("{}")]
        public async Task Auto_RequiresBooleanTrueToSkipConfirmableWrite(string? confirmation)
        {
            using var fixture = ElicitationFixture.Create(_ => new JObject { ["action"] = "decline" });
            var args = JObject.Parse("{\"name\":\"P\",\"part\":\"Source\",\"content\":\"msg('new')\"}");
            if (confirmation != null) args["confirm"] = JToken.Parse(confirmation);

            var (_, refusal) = await Program.ConfirmDestructiveCallAsync(
                ElicitationFixture.ToolCall("genexus_edit", args), fixture.Session, default);

            Assert.Single(fixture.Elicitations);
            Assert.Equal(Program.HumanDeclinedCode, Program.ExtractErrorCode(refusal!));
        }

        [Theory]
        [InlineData("genexus_delete_object", "{\"name\":\"P\"}")]
        [InlineData("genexus_data_view", "{\"action\":\"delete\",\"transaction\":\"T\",\"dataViewName\":\"DV\"}")]
        [InlineData("genexus_io", "{\"action\":\"delete_kb_objects\",\"listOnly\":true}")]
        [InlineData("genexus_lifecycle", "{\"action\":\"reorg\",\"dryRun\":true}")]
        [InlineData("genexus_build", "{\"action\":\"Reorg\",\"dryRun\":true}")]
        [InlineData("genexus_deploy", "{\"action\":\"deploy\"}")]
        [InlineData("genexus_lifecycle", "{\"action\":\"build\",\"target\":\"P\",\"deploy\":true}")]
        [InlineData("genexus_lifecycle", "{\"action\":\"build_all\",\"deploy\":true}")]
        [InlineData("genexus_lifecycle", "{\"action\":\"rebuild\",\"deploy\":true}")]
        public async Task DestructiveOperation_StillAsksWithConfirmTrue(string tool, string arguments)
        {
            foreach (string mode in new[] { "auto", "strict", "destructive-only" })
            {
                using var fixture = ElicitationFixture.Create(_ => new JObject { ["action"] = "decline" });
                ElicitationBroker.ModeOverrideForTest = ElicitationBroker.ParseMode(mode);
                var args = JObject.Parse(arguments);
                args["confirm"] = true;

                var (_, refusal) = await Program.ConfirmDestructiveCallAsync(
                    ElicitationFixture.ToolCall(tool, args), fixture.Session, default);

                Assert.Single(fixture.Elicitations);
                Assert.Equal(Program.HumanDeclinedCode, Program.ExtractErrorCode(refusal!));
            }
        }

        [Theory]
        [InlineData("genexus_transfer", "{\"action\":\"export\",\"file\":\"a.xpz\"}")]
        [InlineData("genexus_transfer", "{\"action\":\"inspect\",\"file\":\"a.xpz\"}")]
        [InlineData("genexus_transfer", "{\"action\":\"import\",\"file\":\"a.xpz\"}")]
        [InlineData("genexus_transfer", "{\"action\":\"import\",\"file\":\"a.xpz\",\"dryRun\":true}")]
        [InlineData("genexus_edit", "{\"name\":\"CustomerWW\",\"part\":\"PatternInstance\",\"mode\":\"full\",\"dryRun\":true}")]
        [InlineData("genexus_edit", "{\"name\":\"CustomerWW\",\"part\":\"PatternInstance\",\"mode\":\"full\",\"validate\":\"only\"}")]
        [InlineData("genexus_edit_and_build", "{\"name\":\"P\",\"mode\":\"full\",\"validate\":\"only\"}")]
        [InlineData("genexus_edit", "{\"targets\":[{\"name\":\"P\",\"content\":\"new\",\"validate\":\"only\"}]}")]
        [InlineData("genexus_edit", "{\"dryRun\":true,\"targets\":[{\"name\":\"P\",\"content\":\"new\",\"dryRun\":false}]}")]
        [InlineData("genexus_edit", "{\"dryRun\":true,\"name\":\"P\",\"parts\":[{\"part\":\"Source\",\"content\":\"new\"}]}")]
        [InlineData("genexus_edit", "{\"changeSet\":{\"action\":\"preview\",\"changes\":[]}}")]
        [InlineData("genexus_edit", "{\"changeSet\":{\"action\":\"validate\",\"changes\":[]}}")]
        [InlineData("genexus_edit", "{\"changeSet\":{\"changes\":[]}}")]
        [InlineData("genexus_delete_object", "{\"name\":\"P\",\"dryRun\":true}")]
        [InlineData("genexus_data_view", "{\"action\":\"delete\",\"dryRun\":true}")]
        [InlineData("genexus_io", "{\"action\":\"import_text_to_kb\",\"listOnly\":true}")]
        [InlineData("genexus_io", "{\"action\":\"import_text_to_kb\",\"format\":\"native\"}")]
        [InlineData("genexus_io", "{\"action\":\"import_part\",\"dryRun\":true}")]
        [InlineData("genexus_lifecycle", "{\"action\":\"reorg_preview\"}")]
        [InlineData("genexus_lifecycle", "{\"action\":\"build_all\",\"dryRun\":true,\"deploy\":true}")]
        [InlineData("genexus_lifecycle", "{\"action\":\"rebuild\",\"dryRun\":true}")]
        [InlineData("genexus_lifecycle", "{\"action\":\"build\",\"dryRun\":true,\"deploy\":true}")]
        public async Task ReadOrSupportedPreview_NeverAsksForConfirmation(string tool, string arguments)
        {
            foreach (string mode in new[] { "auto", "strict", "destructive-only" })
            {
                using var fixture = ElicitationFixture.Create(_ => new JObject { ["action"] = "decline" });
                ElicitationBroker.ModeOverrideForTest = ElicitationBroker.ParseMode(mode);
                var call = ElicitationFixture.ToolCall(tool, JObject.Parse(arguments));

                var (forwarded, refusal) = await Program.ConfirmDestructiveCallAsync(call, fixture.Session, default);

                Assert.Empty(fixture.Elicitations);
                Assert.Null(refusal);
                Assert.Same(call, forwarded);
            }
        }

        [Theory]
        [InlineData("genexus_build", "{\"action\":\"BuildAll\",\"dryRun\":true}")]
        [InlineData("genexus_write_object", "{\"name\":\"P\",\"dryRun\":true}")]
        [InlineData("genexus_edit", "{\"dryRun\":true,\"changeSet\":{\"action\":\"apply\",\"changes\":[]}}")]
        [InlineData("genexus_edit", "{\"validate\":\"only\",\"targets\":[{\"name\":\"P\",\"content\":\"new\"}]}")]
        [InlineData("genexus_edit", "{\"validate\":\"only\",\"name\":\"P\",\"parts\":[{\"part\":\"Source\",\"mode\":\"full\",\"content\":\"new\"}]}")]
        public async Task Strict_UnsupportedDryRunDoesNotHideWrite(string tool, string arguments)
        {
            using var fixture = ElicitationFixture.Create(_ => new JObject { ["action"] = "decline" });
            ElicitationBroker.ModeOverrideForTest = ElicitationMode.Strict;

            var (_, refusal) = await Program.ConfirmDestructiveCallAsync(
                ElicitationFixture.ToolCall(tool, JObject.Parse(arguments)), fixture.Session, default);

            Assert.Single(fixture.Elicitations);
            Assert.Equal(Program.HumanDeclinedCode, Program.ExtractErrorCode(refusal!));
        }
    }
}
