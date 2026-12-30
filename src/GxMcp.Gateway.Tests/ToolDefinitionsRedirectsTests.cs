using System.IO;
using System.Linq;
using Newtonsoft.Json.Linq;
using Xunit;

namespace GxMcp.Gateway.Tests
{
    // Item #13 (v2.6.4): tool descriptions front-load WWP routing hints so the
    // LLM picks the right entry point from `tools/list` without exploration.
    // Item #1: analyze.mode=explain remains a typed legacy-compatibility route.
    // Item #12: genexus_recipe registered.
    public class ToolDefinitionsRedirectsTests
    {
        private static JArray LoadToolDefinitions()
        {
            string path = Path.Combine(System.AppContext.BaseDirectory, "tool_definitions.json");
            string text = File.ReadAllText(path);
            return JArray.Parse(text);
        }

        private static JObject? FindTool(string name)
            => LoadToolDefinitions().OfType<JObject>().FirstOrDefault(t => t["name"]?.ToString() == name);

        [Fact]
        public void GenexusEdit_Schema_ExposesAsyncControls()
        {
            var t = FindTool("genexus_edit");
            Assert.NotNull(t);
            var props = (JObject)t!["inputSchema"]!["properties"]!;
            Assert.Equal("boolean", props["async"]!["type"]!.ToString());
            Assert.Equal("integer", props["estimated_seconds"]!["type"]!.ToString());
        }

        [Fact]
        public void GenexusVariable_Schema_ExposesAsyncControls()
        {
            var t = FindTool("genexus_variable");
            Assert.NotNull(t);
            string desc = t!["description"]!.ToString();
            Assert.Contains("operationId", desc);
            var props = (JObject)t["inputSchema"]!["properties"]!;
            Assert.Equal("boolean", props["async"]!["type"]!.ToString());
            Assert.Equal("integer", props["estimated_seconds"]!["type"]!.ToString());
        }

        [Fact]
        public void GenexusRecipe_ToolIsRegistered()
        {
            var t = FindTool("genexus_recipe");
            Assert.NotNull(t);
            // v2.6.9 (auto-macro recording) — `name` is no longer universally
            // required since the new suggest_macro/crystallize actions don't take
            // it. Test now just guards registration + action surface presence.
            var actions = (JArray)t!["inputSchema"]!["properties"]!["action"]!["enum"]!;
            var actionNames = actions.Select(x => x.ToString()).ToList();
            Assert.Contains("list", actionNames);
            Assert.DoesNotContain("run", actionNames);
            Assert.Contains("crystallize", actionNames);
            Assert.Contains("suggest_macro", actionNames);
        }

        [Fact]
        public void GenexusAnalyze_ModeEnumIncludesLegacyExplainCompatibilityAction()
        {
            // Issue #136: the legacy explain route is intentionally exposed in
            // the schema so the gateway can return its typed NotImplemented
            // envelope instead of rejecting the call as InvalidArgs.
            var t = FindTool("genexus_analyze");
            Assert.NotNull(t);
            var modeEnum = (JArray)t!["inputSchema"]!["properties"]!["mode"]!["enum"]!;
            var names = modeEnum.Select(m => m.ToString()).ToList();
            Assert.Contains("explain", names);
            // Sanity: the canonical modes are still there.
            Assert.Contains("summary", names);
            Assert.Contains("linter", names);
            Assert.Contains("navigation", names);
            Assert.Contains("pattern_metadata", names);
        }

        [Fact]
        public void GenexusApplyPattern_HasValidateBoolean()
        {
            // Item #17: apply_pattern { validate: true } triggers post-apply build.
            var t = FindTool("genexus_apply_pattern");
            Assert.NotNull(t);
            var props = (JObject)t!["inputSchema"]!["properties"]!;
            Assert.True(props.ContainsKey("validate"), "apply_pattern must declare 'validate' boolean");
            Assert.Equal("boolean", props["validate"]!["type"]!.ToString());
        }
    }
}
