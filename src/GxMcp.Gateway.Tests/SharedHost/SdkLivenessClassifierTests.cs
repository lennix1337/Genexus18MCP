using System;
using GxMcp.Common.SharedHost;
using Xunit;

namespace GxMcp.Gateway.Tests.SharedHost
{
    public class SdkLivenessClassifierTests
    {
        [Fact]
        public void Thresholds_Are_Single_Sourced_In_Shared_Classifier()
        {
            Assert.Equal(90_000, SdkLivenessClassifier.SdkStallAfterMs);
            Assert.Equal(600_000, SdkLivenessClassifier.NoProgressStallAfterMsDefault);
            Assert.Equal("GXMCP_SDK_NO_PROGRESS_STALL_MS", SdkLivenessClassifier.NoProgressStallEnvVar);
            Assert.Equal(SdkLivenessClassifier.SdkStallAfterMs, WorkerLivenessClassifier.SdkStallAfterMs);
            Assert.Equal(SdkLivenessClassifier.NoProgressStallAfterMsDefault, WorkerLivenessClassifier.NoProgressStallAfterMsDefault);
            Assert.Equal(SdkLivenessClassifier.NoProgressStallAfterMs, WorkerLivenessClassifier.NoProgressStallAfterMs);

            string shared = GxMcp.TestSupport.RepoSource.WithoutComments(
                "src", "GxMcp.Shared", "SharedHost", "SdkLivenessClassifier.cs");
            string worker = GxMcp.TestSupport.RepoSource.WithoutComments(
                "src", "GxMcp.Worker", "SharedWorkerHost.cs");
            string gateway = GxMcp.TestSupport.RepoSource.WithoutComments(
                "src", "GxMcp.Gateway", "WorkerLivenessClassifier.cs");

            Assert.Contains("SdkStallAfterMs = 90_000", shared, StringComparison.Ordinal);
            Assert.Contains("NoProgressStallAfterMsDefault = 600_000", shared, StringComparison.Ordinal);
            Assert.Contains("NoProgressStallEnvVar = \"GXMCP_SDK_NO_PROGRESS_STALL_MS\"", shared, StringComparison.Ordinal);

            foreach (var consumer in new[] { worker, gateway })
            {
                Assert.Contains("SdkLivenessClassifier.", consumer, StringComparison.Ordinal);
                Assert.DoesNotContain("SdkStallAfterMs = 90_000", consumer, StringComparison.Ordinal);
                Assert.DoesNotContain("NoProgressStallAfterMsDefault = 600_000", consumer, StringComparison.Ordinal);
                Assert.DoesNotContain("ResolveNoProgressStallAfterMs", consumer, StringComparison.Ordinal);
                Assert.DoesNotContain("GXMCP_SDK_NO_PROGRESS_STALL_MS", consumer, StringComparison.Ordinal);
            }
        }

        [Theory]
        [InlineData(null, SdkLivenessClassifier.NoProgressStallAfterMsDefault)]
        [InlineData("", SdkLivenessClassifier.NoProgressStallAfterMsDefault)]
        [InlineData("   ", SdkLivenessClassifier.NoProgressStallAfterMsDefault)]
        [InlineData("not-a-number", SdkLivenessClassifier.NoProgressStallAfterMsDefault)]
        [InlineData("0", SdkLivenessClassifier.NoProgressStallAfterMsDefault)]
        [InlineData("-1", SdkLivenessClassifier.NoProgressStallAfterMsDefault)]
        [InlineData("-600000", SdkLivenessClassifier.NoProgressStallAfterMsDefault)]
        [InlineData("120000", 120_000)]
        [InlineData(" 45000 ", 45_000)]
        public void ResolveNoProgressStallAfterMs_Parses_Positive_Int_Or_Defaults(string? raw, int expected)
        {
            Assert.Equal(expected, SdkLivenessClassifier.ResolveNoProgressStallAfterMs(raw));
        }

        [Fact]
        public void Classify_Covers_All_Five_States_And_Null_Or_Negative_Sentinels()
        {
            int stall = SdkLivenessClassifier.SdkStallAfterMs;
            int noProgress = SdkLivenessClassifier.NoProgressStallAfterMsDefault;

            Assert.Equal("idle", SdkLivenessClassifier.Classify(false, false, null, noProgress * 2, stall, noProgress));
            Assert.Equal("idle", SdkLivenessClassifier.Classify(false, true, stall * 2, noProgress * 2, stall, noProgress));

            Assert.Equal("busy-unproven", SdkLivenessClassifier.Classify(true, false, null, null, stall, noProgress));
            Assert.Equal("busy-unproven", SdkLivenessClassifier.Classify(true, false, null, noProgress - 1, stall, noProgress));
            Assert.Equal("busy-unproven", SdkLivenessClassifier.Classify(true, false, -1, 0, stall, noProgress));
            Assert.Equal("busy-unproven", SdkLivenessClassifier.Classify(true, true, null, noProgress - 1, stall, noProgress));
            Assert.Equal("busy-unproven", SdkLivenessClassifier.Classify(true, true, -1, noProgress - 1, stall, noProgress));

            Assert.Equal("busy-stalled-unproven", SdkLivenessClassifier.Classify(true, false, null, noProgress, stall, noProgress));
            Assert.Equal("busy-stalled-unproven", SdkLivenessClassifier.Classify(true, false, -1, noProgress, stall, noProgress));
            Assert.Equal("busy-stalled-unproven", SdkLivenessClassifier.Classify(true, true, null, noProgress + 1, stall, noProgress));
            Assert.Equal("busy-stalled-unproven", SdkLivenessClassifier.Classify(true, true, -1, noProgress + 1, stall, noProgress));

            Assert.Equal("busy-progressing", SdkLivenessClassifier.Classify(true, true, 0, noProgress * 10, stall, noProgress));
            Assert.Equal("busy-progressing", SdkLivenessClassifier.Classify(true, true, stall - 1, noProgress * 10, stall, noProgress));

            Assert.Equal("busy-stalled", SdkLivenessClassifier.Classify(true, true, stall, stall, stall, noProgress));
            Assert.Equal("busy-stalled", SdkLivenessClassifier.Classify(true, true, stall * 5, stall * 5, stall, noProgress));
        }

        [Theory]
        [InlineData("busy-stalled-unproven", "no-progress-ceiling", true)]
        [InlineData("busy-stalled", "progress-stopped", true)]
        [InlineData("idle", null, false)]
        [InlineData("busy-unproven", null, false)]
        [InlineData("busy-progressing", null, false)]
        [InlineData("unknown", null, false)]
        [InlineData("", null, false)]
        [InlineData(null, null, false)]
        public void StallReason_And_IsStalled_Match_All_States(string? sdkState, string? expectedReason, bool expectedStalled)
        {
            Assert.Equal(expectedReason, SdkLivenessClassifier.StallReason(sdkState));
            Assert.Equal(expectedStalled, SdkLivenessClassifier.IsStalled(sdkState));
        }
    }
}
