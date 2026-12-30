using System;
using System.Linq;
using GxMcp.Worker.Services;
using Newtonsoft.Json.Linq;
using Xunit;

namespace GxMcp.Worker.Tests
{
    /// <summary>
    /// Every layout failure offers the same recovery: re-read this object's layout
    /// tree. That instruction was written out 36 times across
    /// <c>LayoutService</c>'s five partials, always naming <c>genexus_layout</c>
    /// with <c>action=get_tree</c> and <c>name=target</c>, differing only in the
    /// prose explaining what the caller was checking.
    ///
    /// The prose is per-call-site and stays at the call site. The instruction is
    /// not: a step that drifted to <c>inspect_surface</c>, or lost its
    /// <c>name</c>, would send the caller somewhere the other 35 do not, and the
    /// difference would read as deliberate.
    /// </summary>
    public class LayoutRecoveryStepTests
    {
        [Fact]
        public void TheStepNamesLayoutGetTreeForTheTarget()
        {
            var step = LayoutService.LayoutGetTreeStep("OrdersForm", "why it matters");

            Assert.Equal("genexus_layout", step["tool"]?.ToString());
            Assert.Equal("get_tree", step["args"]?["action"]?.ToString());
            Assert.Equal("OrdersForm", step["args"]?["name"]?.ToString());
            Assert.Equal("why it matters", step["why"]?.ToString());
        }

        [Fact]
        public void TheStepCarriesNoOtherArguments()
        {
            // The call sites passed exactly action+name. An extra argument here
            // would be sent to a tool that never received it before.
            var step = LayoutService.LayoutGetTreeStep("OrdersForm", "why");

            Assert.Equal(new[] { "action", "name" },
                ((JObject)step["args"]).Properties().Select(p => p.Name).OrderBy(n => n, StringComparer.Ordinal).ToArray());
        }

        [Fact]
        public void TheExplanationIsPassedThroughVerbatim()
        {
            // The per-site prose is the part that legitimately differs; the helper
            // must not normalise, trim or reword it.
            const string why = "Re-reads the layout to confirm the control still exists.";

            Assert.Equal(why, LayoutService.LayoutGetTreeStep("X", why)["why"]?.ToString());
        }

        [Fact]
        public void TheTargetIsCarriedThroughUnchanged()
        {
            // An empty or odd target still has to reach the step: the guard is that
            // it is passed, not that it is validated here.
            foreach (string target in new[] { "OrdersForm", "", "name with spaces" })
                Assert.Equal(target, LayoutService.LayoutGetTreeStep(target, "why")["args"]?["name"]?.ToString());
        }
    }
}