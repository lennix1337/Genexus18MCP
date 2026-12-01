using GxMcp.Worker.Helpers;
using GxMcp.Worker.Services;
using Newtonsoft.Json.Linq;
using Xunit;

namespace GxMcp.Worker.Tests
{
    public class SaveSpecifyOrchestratorTests
    {
        [Theory]
        [InlineData(-10, 1)]
        [InlineData(0, 1)]
        [InlineData(30, 30)]
        [InlineData(999, 120)]
        public void ClampSpecifyTimeout_StaysWithinWorkerBudget(int requested, int expected)
        {
            Assert.Equal(expected, SaveSpecifyOrchestrator.ClampSpecifyTimeout(requested));
        }

        [Theory]
        [InlineData("{\"taskId\":\"task-1\"}", "task-1")]
        [InlineData("{\"result\":{\"taskId\":\"task-2\"}}", "task-2")]
        [InlineData("{\"status\":\"error\"}", null)]
        [InlineData("not-json", null)]
        public void ExtractTaskId_HandlesCanonicalAndNestedAcceptedEnvelopes(string json, string expected)
        {
            Assert.Equal(expected, SaveSpecifyOrchestrator.ExtractTaskId(json));
        }

        [Fact]
        public void AddSpecifyWarnings_FlagsStaleEnvironmentCopy()
        {
            var target = new Newtonsoft.Json.Linq.JObject();
            SaveSpecifyOrchestrator.AddSpecifyWarnings(target, new Newtonsoft.Json.Linq.JArray(
                "warning : changed since the last build: SampleProc. GeneXus specifies the environment's copy"));
            Assert.Single(target["warnings"]);
            Assert.True((bool)target["staleEnvironmentCopy"]);
        }

        [Fact]
        public void AddSpecifyWarnings_NoWarnings_AddsNothing()
        {
            var target = new Newtonsoft.Json.Linq.JObject();
            SaveSpecifyOrchestrator.AddSpecifyWarnings(target, new Newtonsoft.Json.Linq.JArray());
            Assert.Null(target["warnings"]);
            Assert.Null(target["staleEnvironmentCopy"]);
        }

        [Fact]
        public void SpecifyWarningsPreserveTheOriginalWriteWarning()
        {
            var original = new JArray("SDK Save returned but persistence is unknown.");
            var target = new JObject { ["warnings"] = original };
            SaveSpecifyOrchestrator.AddSpecifyWarnings(target, new JArray(
                "warning : changed since the last build: SyntheticProcedure. GeneXus specifies the environment's copy"));

            Assert.Equal(2, ((JArray)target["warnings"]).Count);
            Assert.Equal(original[0].ToString(), target["warnings"][0].ToString());
            Assert.Single(original);
            Assert.True((bool)target["staleEnvironmentCopy"]);
        }

        [Theory]
        [InlineData(false, false)]
        [InlineData(false, true)]
        [InlineData(true, false)]
        [InlineData(true, true)]
        public void FailedSpecifyPreservesTheWriteReceiptWithoutClaimingPersistence(bool confirmed, bool nested)
        {
            var receipt = PersistenceConfirmation.Annotate(
                new JObject { ["warnings"] = new JArray("Original write warning.") }, confirmed,
                "Independent reload was unavailable.");
            receipt["postSaveVerification"] = new JObject { ["matches"] = confirmed, ["representation"] = "genexus_read" };
            var write = nested
                ? new JObject { ["status"] = "ok", ["result"] = receipt }
                : (JObject)receipt.DeepClone();
            write["status"] = "ok";

            // A missing Specify service fails immediately through the real orchestration path;
            // no SDK request, task polling or KB is involved.
            var service = new SaveSpecifyOrchestrator(null, null);
            var failure = JObject.Parse(service.MaybeValidateAfterWrite(write.ToString(), "SyntheticProcedure",
                new JObject { ["validationMode"] = "specify" }, "Rules"));
            var error = (JObject)failure["error"];

            Assert.Equal("SpecificationFailed", error["code"]?.ToString());
            foreach (string field in new[] { "saved", "sdkSaveCompleted", "persistedStateKnown", "persistedVerified", "verification", "postSaveVerification" })
                Assert.True(JToken.DeepEquals(receipt[field], error[field]), "Lost write evidence: " + field);
            if (!confirmed) Assert.False(error["durable"]?.Value<bool>());
            foreach (var warning in (JArray)receipt["warnings"])
                Assert.Contains(warning.ToString(), error["warnings"].Values<string>());
            Assert.DoesNotContain("write persisted", error["message"].ToString());
            Assert.Equal("SpecifyRunFailed", error["diagnostics"]?[0]?["code"]?.ToString());
            Assert.Equal("Rules", error["nextSteps"]?[0]?["args"]?["part"]?.ToString());
            Assert.True(error["nextSteps"]?[0]?["args"]?["refresh"]?.Value<bool>());
            Assert.Equal(0, error["nextSteps"]?[0]?["args"]?["limit"]?.Value<int>());
        }
    }
}
