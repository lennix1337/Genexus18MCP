using System;
using System.Collections.Generic;
using System.Reflection;
using GxMcp.Worker.Helpers;
using GxMcp.Worker.Services;
using Newtonsoft.Json.Linq;
using Xunit;

namespace GxMcp.Worker.Tests
{
    [Collection("StderrCapture")]
    public sealed class WwpGridColumnWriteFailureTests
    {
        private const string WarningPrefix = "[WWP] PatternInstance write failed ";

        [Theory]
        [InlineData("""{"error":{"code":"PatternVerificationMismatch","message":"Pattern write verification failed","sdkSaveError":{"message":"The grid validator rejected the order. password=synthetic-password"},"requestedSnippet":"synthetic-pattern-content"},"details":"Verification differed."}""",
            "PatternVerificationMismatch", "The grid validator rejected the order.")]
        [InlineData("""{"error":{"code":"PatternVerificationMismatch","message":"Pattern write verification failed"},"details":"Text differs: 'synthetic-pattern-content' vs 'other'"}""",
            "PatternVerificationMismatch", "Pattern write verification failed")]
        [InlineData("""{"error":{"code":"PatternAttributeNotInSdkSpecification","message":"Pattern edit rejected"},"details":"The installed specification does not define gridVariable@caption."}""",
            "PatternAttributeNotInSdkSpecification", "The installed specification does not define gridVariable@caption.")]
        [InlineData("""{"status":"Error","code":"TargetLockedByOtherAgent","message":"The PatternInstance is locked."}""",
            "TargetLockedByOtherAgent", "The PatternInstance is locked.")]
        [InlineData("""{"error":["synthetic-pattern-content"]}""", "Unknown", "The writer did not report a cause.")]
        [InlineData("synthetic-pattern-content", "InvalidWriteResponse", "The writer did not return a JSON object.")]
        public void MoveGridColumnLogsCauseWithoutChangingFailureReceipt(string reply, string code, string cause)
        {
            object write = reply.StartsWith("{", StringComparison.Ordinal) ? (object)JObject.Parse(reply) : reply;
            var rollback = new JObject { ["noOp"] = true };
            var warnings = new List<string>();
            var previousSink = Logger.TestSink;
            Logger.TestSink = (level, message) =>
            {
                if (level == "WARN" && message.StartsWith(WarningPrefix, StringComparison.Ordinal))
                    warnings.Add(message);
            };

            string result;
            try
            {
                var wrapper = typeof(WwpActionService).GetMethod("BuildWriteFailure", BindingFlags.NonPublic | BindingFlags.Static);
                Assert.NotNull(wrapper);
                result = (string)wrapper.Invoke(null, new[] { "PermissionPanel", "move_grid_column", write, "Write refused", true, rollback });
            }
            finally
            {
                Logger.TestSink = previousSink;
            }

            JObject receipt = JObject.Parse(result);
            Assert.Equal("WwpActionWriteFailed", (string)receipt["error"]["code"]);
            Assert.False((bool)receipt["saved"]);
            Assert.True(JToken.DeepEquals(rollback, receipt["rollback"]));
            Assert.True(JToken.DeepEquals(write as JToken ?? new JValue(reply), receipt["write"]));

            string logged = Assert.Single(warnings);
            var diagnostic = JObject.Parse(logged.Substring(WarningPrefix.Length));
            Assert.Equal("PermissionPanel", (string)diagnostic["target"]);
            Assert.Equal("move_grid_column", (string)diagnostic["operation"]);
            Assert.Equal(code, (string)diagnostic["causeCode"]);
            Assert.StartsWith(cause, (string)diagnostic["cause"]);
            Assert.DoesNotContain("synthetic-password", logged);
            Assert.DoesNotContain("synthetic-pattern-content", logged);
        }
    }
}
