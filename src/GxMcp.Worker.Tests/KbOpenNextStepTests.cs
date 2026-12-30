using System.Linq;
using GxMcp.Worker.Helpers;
using Newtonsoft.Json.Linq;
using Xunit;

namespace GxMcp.Worker.Tests
{
    /// <summary>
    /// When a call cannot proceed because no KB is open, the refusal points the caller
    /// at the same thing: <c>genexus_kb</c> with <c>action=open</c>. Six tools were
    /// each writing that step out by hand, in four different formats.
    ///
    /// The tool name and the action are not the caller's to choose. A next step naming
    /// a tool that does not exist, or spelling the action differently, strands exactly
    /// the caller who is already lost - and the caller here is an agent choosing its
    /// next move from what the tool told it. So those two facts are now stated once,
    /// and the parts that are genuinely per-tool stay at the call sites.
    ///
    /// What stays per-tool is the substance, not the boilerplate: the <c>why</c>, which
    /// is what makes the step usable rather than generic, and any extra arguments a
    /// tool wants to show. "Open the target KB before calling db_info" and "before
    /// deleting" tell the agent something; "Open a KB" does not.
    /// </summary>
    public class KbOpenNextStepTests
    {
        [Fact]
        public void TheStepAlwaysNamesGenexusKbAndTheOpenAction()
        {
            JObject step = KbOpenNextStep.Step("because");

            Assert.Equal("genexus_kb", step["tool"].Value<string>());
            Assert.Equal("open", step["args"]["action"].Value<string>());
            Assert.Equal("because", step["why"].Value<string>());
        }

        [Fact]
        public void TheWhyIsCarriedThroughUnchanged()
        {
            // The one field that is per-tool, so it has to survive verbatim - including
            // the four different tools' wordings and the one that is a sentence about
            // the KB rather than about the caller.
            foreach (string why in new[]
            {
                "Open a KB.",
                "Open the target KB before calling db_info.",
                "Open the target KB before deleting.",
                "Open a KB before calling diff.",
                "Opens the configured Knowledge Base.",
            })
            {
                Assert.Equal(why, KbOpenNextStep.Step(why)["why"].Value<string>());
            }
        }

        [Fact]
        public void ExtraArgumentsAreMergedIntoTheStepArgs()
        {
            // db_info shows the caller the shape of the call it could have made, which
            // the others do not. The action must survive alongside it.
            JObject step = KbOpenNextStep.Step("why", new JObject { ["path"] = "<kb path>" });

            Assert.Equal("open", step["args"]["action"].Value<string>());
            Assert.Equal("<kb path>", step["args"]["path"].Value<string>());
            Assert.Equal(2, Args(step).Properties().Count());
        }

        [Fact]
        public void ExtraArgumentsCannotOverwriteTheAction()
        {
            // Merged with the action winning, so a caller passing an "action" of its own
            // cannot produce a step that asks for something other than opening a KB -
            // which would defeat the point of sharing it.
            JObject step = KbOpenNextStep.Step("why", new JObject { ["action"] = "delete" });

            Assert.Equal("open", step["args"]["action"].Value<string>());
            Assert.Single(Args(step).Properties());
        }

        [Fact]
        public void NoExtraArgumentsMeansOnlyTheAction()
        {
            // Checked separately because "extra args absent" and "extra args merged"
            // take different branches, and a step that grew a null-valued extra field
            // would be a change in what a client reads.
            Assert.Single(Args(KbOpenNextStep.Step("why")).Properties());
        }

        /// <summary>The step's args as an object, rather than the JToken the indexer returns.</summary>
        private static JObject Args(JObject step)
        {
            return (JObject)step["args"];
        }
    }
}
