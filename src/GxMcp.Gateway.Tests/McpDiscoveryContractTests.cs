using System;
using System.Collections.Generic;
using System.Linq;
using GxMcp.TestSupport;
using Newtonsoft.Json.Linq;
using Xunit;

namespace GxMcp.Gateway.Tests
{
    [Collection("Gateway route state")]
    public class McpDiscoveryContractTests
    {
        public static IEnumerable<object[]> DiscoveryCases =>
            new[]
            {
                new object[] { "initialize.request.json" },
                new object[] { "tools-list.request.json" },
                new object[] { "resources-list.request.json" }
            };

        [Fact]
        public void WwpGridVariablePositionReachesWorkerValidationWithoutChangingOtherActions()
        {
            JToken schema = JArray.Parse(RepoSource.Read("src", "GxMcp.Gateway", "tool_definitions.json"))
                .Single(tool => (string?)tool["name"] == "genexus_wwp")["inputSchema"]!;
            JToken position = schema["properties"]!["position"]!;
            Assert.Equal("integer", (string?)position["type"]);
            Assert.DoesNotContain("position", schema["required"]!.Values<string>());
            Assert.Contains("add_grid_variable: zero-based column index", (string?)position["description"]);
            Assert.Null(position["minimum"]);
            Assert.Equal("add_grid_variable", (string?)schema.SelectToken("if.properties.action.const"));
            Assert.Null(schema["then"]);
            Assert.Equal(0, (int?)schema.SelectToken("else.properties.position.minimum"));
        }

        [Theory]
        [MemberData(nameof(DiscoveryCases))]
        public void DiscoverySurface_ShouldMatchGolden(string requestFixtureRelativePath)
        {
            string? previous = Environment.GetEnvironmentVariable("GXMCP_PROFILE");
            Environment.SetEnvironmentVariable("GXMCP_PROFILE", "all");
            try
            {
                ContractGoldenHarness.AssertMatchesGolden(requestFixtureRelativePath);
            }
            finally
            {
                Environment.SetEnvironmentVariable("GXMCP_PROFILE", previous);
            }
        }
    }
}
