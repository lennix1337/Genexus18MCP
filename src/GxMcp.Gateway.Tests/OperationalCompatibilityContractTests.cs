using System;
using System.IO;
using System.Linq;
using Newtonsoft.Json.Linq;
using Xunit;

namespace GxMcp.Gateway.Tests
{
    public class OperationalCompatibilityContractTests
    {
        private static JObject FindTool(string name)
        {
            string directory = AppContext.BaseDirectory;
            for (int i = 0; i < 10; i++)
            {
                string direct = Path.Combine(directory, "tool_definitions.json");
                if (File.Exists(direct))
                    return JArray.Parse(File.ReadAllText(direct))
                        .OfType<JObject>().Single(tool => tool["name"]?.ToString() == name);

                string source = Path.Combine(directory, "src", "GxMcp.Gateway", "tool_definitions.json");
                if (File.Exists(source))
                    return JArray.Parse(File.ReadAllText(source))
                        .OfType<JObject>().Single(tool => tool["name"]?.ToString() == name);

                DirectoryInfo? parent = Directory.GetParent(directory);
                if (parent == null) break;
                directory = parent.FullName;
            }

            throw new FileNotFoundException("Could not locate tool_definitions.json.");
        }

        [Fact]
        public void ApiRouteWritesKeepVersionTokenAlias()
        {
            JObject properties = (JObject)FindTool("genexus_api")["inputSchema"]!["properties"]!;
            Assert.NotNull(properties["expectedVersion"]);
            Assert.NotNull(properties["versionToken"]);
        }

        [Fact]
        public void WorkWithPlusPublishesTypedTabAndGridContracts()
        {
            JObject schema = (JObject)FindTool("genexus_wwp")["inputSchema"]!;
            var actions = ((JArray)schema["properties"]!["action"]!["enum"]!)
                .Select(value => value.ToString()).ToArray();

            Assert.Contains("add_tab", actions);
            Assert.Contains("move_tab", actions);
            Assert.Contains("remove_tab", actions);
            Assert.Contains("set_table_type", actions);
            Assert.Contains("add_grid_attribute", actions);
            Assert.Contains("add_user_action", actions);
            Assert.NotNull(schema["properties"]!["containerName"]);
            Assert.NotNull(schema["properties"]!["rollbackOnFailure"]);
            Assert.NotNull(schema["properties"]!["baseVersion"]);
            Assert.NotNull(schema["properties"]!["expectedVersion"]);
            Assert.NotNull(schema["properties"]!["versionToken"]);
            Assert.Equal(new[] { "Regular", "Responsive" },
                ((JArray)schema["properties"]!["tableType"]!["enum"]!).Select(value => value.ToString()));

            // The WWP control shape is inlined into children.items (bounded depth-2)
            // instead of a $defs/$ref cycle: providers that reject recursive JSON
            // schemas refused the whole tools/list with invalid_request_error.
            JObject childrenItems = (JObject)schema["properties"]!["children"]!["items"]!;
            Assert.Equal("object", childrenItems["type"]!.ToString());
            Assert.Equal("type", childrenItems["required"]![0]!.ToString());
            // "attribute" moves an attribute already on the form into the tab (issue #552);
            // "textBlock" creates a caption for add_tab/add_table (issue #595).
            Assert.Equal(new[] { "variable", "userAction", "table", "attribute", "textBlock" },
                ((JArray)childrenItems["properties"]!["type"]!["enum"]!).Select(value => value.ToString()));
            Assert.NotNull(childrenItems["properties"]!["controlName"]);
            Assert.Contains("add_table", actions);
            Assert.Contains("move_control", actions);
            Assert.NotNull(schema["properties"]!["tableName"]);
            Assert.NotNull(schema["properties"]!["numberOfColumns"]);
            Assert.NotNull(schema["properties"]!["includeInPanel"]);
            Assert.NotNull(schema["properties"]!["panelTitle"]);
            Assert.NotNull(schema["properties"]!["after"]);
            Assert.Equal(new[] { "textBlock", "variable", "attribute" },
                ((JArray)schema["properties"]!["controlKind"]!["enum"]!).Select(value => value.ToString()));
            Assert.Null(schema["$defs"]);
        }

        [Theory]
        [InlineData("settings_templates")]
        [InlineData("settings_read")]
        [InlineData("settings_edit")]
        [InlineData("list")]
        [InlineData("add_action")]
        [InlineData("add_user_action")]
        public void WorkWithPlusPublishedNameReachesWorkerTarget(string action)
        {
            var args = new JObject
            {
                ["action"] = action, ["name"] = "WorkWithPlus",
                ["dryRun"] = true, ["template"] = "Transaction",
                ["offset"] = 12, ["limit"] = 8,
                ["baseVersion"] = "base", ["expectedVersion"] = "expected", ["versionToken"] = "token"
            };
            AssertWorkWithPlusRoute(args, "WorkWithPlus");
        }

        [Theory]
        [InlineData("guid", "11111111-2222-3333-4444-555555555555", false)]
        [InlineData("entityKey", "11111111-2222-3333-4444-555555555555-1", false)]
        [InlineData("guid", "11111111-2222-3333-4444-555555555555", true)]
        [InlineData("entityKey", "11111111-2222-3333-4444-555555555555-1", true)]
        public void WorkWithPlusKeepsExplicitIdentityForTypedWorkerResolution(string identity, string value, bool withName)
        {
            var args = new JObject { ["action"] = "settings_templates", [identity] = value };
            if (withName) args["name"] = "WorkWithPlus";
            AssertWorkWithPlusRoute(args, withName ? "WorkWithPlus" : null);
        }

        private static void AssertWorkWithPlusRoute(JObject args, string? expectedTarget)
        {
            // Exercise the published schema and the real tools/call entry point, not only a module router.
            JObject schema = (JObject)FindTool("genexus_wwp")["inputSchema"]!;
            Assert.Equal("string", schema["properties"]!["name"]!["type"]!.ToString());
            GatewayArgsValidator.PrimeCache("genexus_wwp", schema);
            Assert.True(GatewayArgsValidator.Validate("genexus_wwp", args).Ok);
            var request = new JObject
            {
                ["jsonrpc"] = "2.0", ["id"] = "wwp-routing", ["method"] = "tools/call",
                ["params"] = new JObject { ["name"] = "genexus_wwp", ["arguments"] = args }
            };
            var original = request.DeepClone();

            var routed = JObject.FromObject(McpRouter.ConvertToolCall(request)!);

            Assert.Equal("WwpAction", (string?)routed["module"]);
            Assert.Equal("Run", (string?)routed["action"]);
            Assert.Equal(expectedTarget, (string?)routed["target"]);
            Assert.True(JToken.DeepEquals(args, routed["params"]));
            Assert.True(JToken.DeepEquals(original, request));
        }

        [Fact]
        public void RecipeDoesNotAdvertiseUnsupportedRunAction()
        {
            var actions = ((JArray)FindTool("genexus_recipe")["inputSchema"]!["properties"]!["action"]!["enum"]!)
                .Select(value => value.ToString());
            Assert.DoesNotContain("run", actions);
        }

        [Fact]
        public void Issue146ReviewedToolContracts_MatchTheirActualExecutionBoundaries()
        {
            JObject editAndBuild = FindTool("genexus_edit_and_build");
            JObject editSchema = (JObject)editAndBuild["inputSchema"]!;
            Assert.Contains("name", editSchema["required"]!.Values<string>());
            Assert.Contains("part", editSchema["required"]!.Values<string>());
            Assert.Contains("pollTarget", editAndBuild["description"]!.ToString());
            Assert.Contains("rollbackOnFailure", editAndBuild["description"]!.ToString());

            JObject probe = FindTool("genexus_sdk_probe");
            var probeModes = ((JArray)probe["inputSchema"]!["properties"]!["mode"]!["enum"]!)
                .Values<string>().ToArray();
            Assert.Equal(new[] { "surface", "capabilities" }, probeModes);
            Assert.Contains("read-only", probe["inputSchema"]!["properties"]!["mode"]!["description"]!.ToString(), StringComparison.OrdinalIgnoreCase);

            JObject recovery = FindTool("genexus_connection_recover");
            JObject recoveryProps = (JObject)recovery["inputSchema"]!["properties"]!;
            Assert.Equal("boolean", recoveryProps["force"]!["type"]!.ToString());
            Assert.Contains("every open worker", recovery["description"]!.ToString(), StringComparison.OrdinalIgnoreCase);
            Assert.Contains("force=true", recovery["description"]!.ToString(), StringComparison.OrdinalIgnoreCase);

            foreach (string tool in new[] { "genexus_edit_and_build", "genexus_sdk_probe", "genexus_connection_recover" })
            {
                string help = ToolHelpCatalog.Get(tool)!;
                Assert.Contains("KB_NOT_OWNED", help);
                Assert.Contains("KB_LEASE_INVALID", help);
                Assert.Contains("KB_LEASE_EXPIRED", help);
            }
        }
    }
}
