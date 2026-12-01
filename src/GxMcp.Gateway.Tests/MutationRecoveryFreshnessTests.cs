using System;
using System.Linq;
using GxMcp.TestSupport;
using Newtonsoft.Json.Linq;
using Xunit;

namespace GxMcp.Gateway.Tests
{
    public class MutationRecoveryFreshnessTests
    {
        private const string Kb = "synthetic-kb";
        private const string Name = "SyntheticProcedure";

        private static JObject ReadPage(bool fullObject) => fullObject
            ? new JObject
            {
                ["status"] = "ok", ["code"] = "FullObjectRead",
                ["result"] = new JObject
                {
                    ["versionToken"] = "staged-version",
                    ["parts"] = new JObject { ["Rules"] = "parm();" },
                    ["availableParts"] = new JArray("Rules")
                }
            }
            : new JObject
            {
                ["name"] = Name, ["part"] = "Rules", ["source"] = "parm();",
                ["versionToken"] = "staged-version", ["offset"] = 0, ["truncated"] = false
            };

        private static int Reconcile(MutationRecoveryRegistry registry, JObject page, JObject? certificate = null)
        {
            var args = new JObject { ["name"] = Name, ["limit"] = 0 };
            return Program.ConfirmRecoveryReadWithCertificate(registry, Kb, page, certificate,
                Program.FindCoveredRecoveryReads(registry, Kb, args));
        }

        [Theory]
        [InlineData(false, null, null, false)]
        [InlineData(true, null, null, false)]
        [InlineData(false, "sdk-object-state", "in-memory-buffer", false)]
        [InlineData(true, "sdk-object-state", "in-memory-buffer", false)]
        [InlineData(false, "worker-object-service-cache", "persisted-model", false)]
        [InlineData(true, "worker-object-reader-cache", "in-memory-buffer", false)]
        [InlineData(false, "sdk-refresh", "in-memory-buffer", true)]
        [InlineData(true, "sdk-refresh", "persisted-model", false)]
        public void UnconfirmedCompletePageCannotClearAWriteFence(
            bool fullObject, string? origin, string? textSource, bool refreshed)
        {
            var registry = new MutationRecoveryRegistry();
            registry.RequireRead(Kb, Name, "Rules", "uncertain-write");
            var page = ReadPage(fullObject);
            if (origin != null)
                page["readFreshness"] = new JObject
                {
                    ["origin"] = origin, ["textSource"] = textSource,
                    ["sdkCacheRefreshConfirmed"] = refreshed
                };

            Assert.Equal(0, Reconcile(registry, page));
            Assert.True(registry.TryGet(Kb, Name, "Rules", out var fence));
            Assert.Equal("uncertain-write", fence.OperationId);
        }

        [Theory]
        [InlineData(false)]
        [InlineData(true)]
        public void FreshSdkPageClearsOnlyThePartActuallyRead(bool fullObject)
        {
            var registry = new MutationRecoveryRegistry();
            registry.RequireRead(Kb, Name, "Rules", "rules-write");
            registry.RequireRead(Kb, "OtherProcedure", "Rules", "other-write");
            var page = ReadPage(fullObject);
            page["readFreshness"] = RecoveryReadFixtures.Freshness();

            Assert.Equal(1, Reconcile(registry, page));
            Assert.False(registry.TryGet(Kb, Name, "Rules", out _));
            Assert.True(registry.TryGet(Kb, "OtherProcedure", "Rules", out _));
        }

        [Fact]
        public void FailedCertificationDoesNotPromoteTheBufferedPageToRecoveryEvidence()
        {
            var registry = new MutationRecoveryRegistry();
            registry.RequireRead(Kb, Name, "Rules", "uncertain-write");
            var failed = new JObject
            {
                ["complete"] = false, ["authoritative"] = false,
                ["reason"] = "fresh-read-unavailable"
            };

            Assert.Equal(0, Reconcile(registry, ReadPage(false), failed));
            Assert.Equal(1, registry.Count);
        }

        [Fact]
        public void NativeAdmissionSeesTheRecoveryRequirementWithoutMutatingClientArguments()
        {
            var requested = new JObject { ["name"] = Name, ["part"] = "Rules", ["refresh"] = false };
            Assert.Null(EngineReadContract.TryPlan(requested, out _));

            var recovery = Program.RecoveryReadArguments(requested);

            Assert.False(requested["refresh"]!.Value<bool>());
            Assert.Null(requested["certifyRecovery"]);
            Assert.Contains("refresh", EngineReadContract.TryPlan(recovery, out _)!);

            var dispatch = RepoSource.WithoutComments(RepoSource.Read("src", "GxMcp.Gateway", "Program.ToolDispatch.cs"));
            Assert.Contains("tName, lcAction, readDispatchArgs, _currentKb.Value?.Path", dispatch);
        }

        [Theory]
        [InlineData(false, "unknown")]
        [InlineData(true, "changed")]
        public void BufferedVersionCannotDescribeThePersistedOutcome(bool fresh, string expectedOutcome)
        {
            var registry = new MutationRecoveryRegistry();
            registry.RequireRead(Kb, Name, "Rules", "uncertain-write",
                null, null, null, null, "before-write");
            var page = ReadPage(false);
            if (fresh) page["readFreshness"] = RecoveryReadFixtures.Freshness();

            var summary = Program.DescribeRecoveryFences(registry, page, null,
                Program.FindCoveredRecoveryReads(registry, Kb, new JObject { ["name"] = Name }));

            Assert.Equal(expectedOutcome, Assert.Single(summary)["timedOutWrite"]?.ToString());
        }

        [Fact]
        public void BlockedWriteCarriesTheRecordedFenceAndFreshReadInstructionsThroughTerseOutput()
        {
            var registry = new MutationRecoveryRegistry();
            registry.RequireRead(Kb, Name, "Rules", "uncertain-write");
            Assert.True(registry.TryGet(Kb, Name, "Rules", out var fence));
            var envelope = MutationRecoveryRegistry.BuildBlockedEnvelope(fence);
            var terse = McpRouter.TrimErrorEnvelope(envelope, verbose: false);

            Assert.False(terse["durable"]?.Value<bool>());
            Assert.Equal(fence.RequiredAtUtc.ToString("o"), terse["requiredAtUtc"]?.ToString());
            Assert.Equal(fence.OperationId, terse["operationId"]?.ToString());
            var args = envelope["error"]!["nextSteps"]![0]!["args"]!;
            Assert.Equal(Kb, args["kb"]?.ToString());
            Assert.True(args["refresh"]?.Value<bool>());
            Assert.Equal(0, args["limit"]?.Value<int>());
        }

        [Fact]
        public void TimeoutCannotClaimDurabilityThroughTerseOutput()
        {
            var payload = new JObject { ["error"] = new JObject { ["code"] = "WorkerTimeout" } };
            Program.MarkMutationOutcomeUnknown(payload);
            var terse = McpRouter.TrimErrorEnvelope(payload, verbose: false);

            Assert.False(terse["durable"]?.Value<bool>());
            Assert.False(terse["persistenceStateKnown"]?.Value<bool>());
            Assert.Equal("Indeterminate", terse["commitState"]?.ToString());
        }

        [Theory]
        [InlineData("core")]
        [InlineData("standard")]
        [InlineData("standard+ui")]
        [InlineData("authoring")]
        [InlineData("safe-edit")]
        [InlineData("devops")]
        [InlineData("ui")]
        [InlineData("db")]
        [InlineData("adaptive")]
        public void EveryEditingProfilePublishesUsableJournalRecovery(string profile)
        {
            var tools = JArray.Parse(RepoSource.Read("src", "GxMcp.Gateway", "tool_definitions.json"));
            var published = ToolProfileFilter.Filter(tools, profile);
            Assert.Contains(published, tool => tool["name"]?.ToString() == "genexus_edit");
            var recovery = Assert.Single(published.OfType<JObject>(),
                tool => tool["name"]?.ToString() == "genexus_connection_recover");
            var actions = (JArray)recovery["inputSchema"]!["properties"]!["action"]!["enum"]!;
            foreach (string action in new[] { "journal_status", "journal_repair", "recovery_read_complete" })
                Assert.Contains(action, actions.Values<string>());
            Assert.Null(ToolProfileFilter.GetToolNotInProfileError(profile, "genexus_connection_recover"));
        }
    }
}
