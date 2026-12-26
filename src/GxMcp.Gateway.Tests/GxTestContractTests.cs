using System;
using System.IO;
using System.Linq;
using GxMcp.Gateway.Routers;
using GxMcp.Shared;
using Newtonsoft.Json.Linq;
using Xunit;

namespace GxMcp.Gateway.Tests
{
    public class GxTestContractTests
    {
        [Fact]
        public void SystemRouter_genexus_test_forwards_single_name_and_null_targets()
        {
            var router = new SystemRouter();
            var route = router.ConvertToolCall("genexus_test", JObject.Parse("{\"name\":\"OrderTotalUnitTest\"}"));
            Assert.NotNull(route);

            var payload = JObject.FromObject(route!);
            Assert.Equal("Test", payload["module"]?.ToString());
            Assert.Equal("Run", payload["action"]?.ToString());
            Assert.Equal("OrderTotalUnitTest", payload["target"]?.ToString());
            Assert.True(payload["targets"] == null || payload["targets"]!.Type == JTokenType.Null);
        }

        [Fact]
        public void SystemRouter_genexus_test_forwards_targets_array()
        {
            var router = new SystemRouter();
            var route = router.ConvertToolCall("genexus_test", JObject.Parse("{\"targets\":[\"TestA\",\"TestB\",\"  \"]}"));
            Assert.NotNull(route);

            var payload = JObject.FromObject(route!);
            Assert.Equal("Test", payload["module"]?.ToString());
            Assert.Equal("Run", payload["action"]?.ToString());
            var targets = payload["targets"] as JArray;
            Assert.NotNull(targets);
            Assert.Equal(new[] { "TestA", "TestB" }, targets!.Select(t => t.ToString()).ToArray());
        }

        [Fact]
        public void NormalizeTargets_blocks_msbuild_injection_and_length_cap()
        {
            Assert.False(GxTestSupport.IsSafeTestTarget("TestA\"><Exec Command=\"calc\"/>"));
            Assert.False(GxTestSupport.IsSafeTestTarget(new string('A', 257)));
            Assert.True(GxTestSupport.IsSafeTestTarget("Module.Sub_Test-1;Test2,Test3"));

            Assert.False(GxTestSupport.TryNormalizeTargets(
                "SafeTest",
                new[] { "Bad<Target>" },
                out _,
                out var err));
            Assert.False(string.IsNullOrWhiteSpace(err));

            Assert.False(GxTestSupport.TryNormalizeTargets(
                null,
                Array.Empty<string>(),
                out _,
                out var emptyErr));
            Assert.Contains("name or a non-empty targets", emptyErr);
        }

        [Fact]
        public void NormalizeTargets_deduplicates_and_BuildTestBatches_respects_length_cap()
        {
            Assert.True(GxTestSupport.TryNormalizeTargets(
                "TestAlpha,TestBeta",
                new[] { "testbeta", "TestGamma" },
                out var normalized,
                out var err));
            Assert.Null(err);
            Assert.Equal(new[] { "TestAlpha", "TestBeta", "TestGamma" }, normalized);

            var manyTargets = Enumerable.Range(1, 20)
                .Select(i => $"ModuleA_UnitTest_{i:D2}_LongName")
                .ToArray();
            var batches = GxTestSupport.BuildTestBatches(manyTargets, GxTestSupport.MaxTargetLength);

            Assert.True(batches.Count > 1, "Expected large target list to split into multiple bounded batches.");
            foreach (var batch in batches)
            {
                string joined = string.Join(";", batch);
                Assert.True(joined.Length <= GxTestSupport.MaxTargetLength, $"Batch exceeded length cap: {joined.Length}");
                Assert.True(GxTestSupport.IsSafeTestTarget(joined));
            }
            Assert.Equal(manyTargets, batches.SelectMany(b => b).ToArray());
        }

        [Fact]
        public void ParseResults_parses_junit_xml_report_with_statuses_durations_and_messages()
        {
            string tempDir = Path.Combine(Path.GetTempPath(), "gxmcp-gxtest-" + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(tempDir);
            try
            {
                string reportPath = Path.Combine(tempDir, "junit.xml");
                File.WriteAllText(reportPath, @"<?xml version=""1.0"" encoding=""utf-8""?>
<testsuites name=""GXtest execution results"" tests=""4"" failures=""1"" errors=""1""><testsuite name=""Standalone test results"" tests=""4"">
  <testcase name=""TestPass"" time=""0.42"" assertions=""1"" status=""OK"" failures=""0"" />
  <testcase name=""TestFail"" time=""1.25"" assertions=""1"" status=""ERROR"" failures=""1"">
    <failure message=""Expected 10 but got 5"">Assertion failed at line 12</failure>
  </testcase>
  <testcase name=""TestError"" time=""0.1"" assertions=""0"" status=""EXCEPTION"" failures=""0"">
    <error message=""NullReferenceException"" />
  </testcase>
  <testcase name=""TestSkip"" time=""0"" assertions=""0"" status=""SKIPPED"" failures=""0"">
    <skipped message=""Disabled"" />
  </testcase>
</testsuite></testsuites>");

                var results = GxTestSupport.ParseResults(
                    new[] { "TestPass", "TestFail", "TestError", "TestSkip" },
                    stdout: "UnitTest 'TestPass' ... FAILED: stale text\nUnitTest 'TestFail' ... PASSED",
                    stderr: string.Empty,
                    exitCode: 0,
                    elapsedMs: 2000,
                    reportFiles: new[] { reportPath });

                Assert.Equal(4, results.Count);
                Assert.Equal("passed", results[0].Status);
                Assert.Equal(420, results[0].DurationMs);
                Assert.Null(results[0].Message);

                Assert.Equal("failed", results[1].Status);
                Assert.Equal(1250, results[1].DurationMs);
                Assert.Contains("Expected 10 but got 5", results[1].Message);
                Assert.Contains("Assertion failed at line 12", results[1].Message);

                Assert.Equal("errored", results[2].Status);
                Assert.Equal(100, results[2].DurationMs);
                Assert.Contains("NullReferenceException", results[2].Message);

                Assert.Equal("skipped", results[3].Status);
                Assert.Equal("Disabled", results[3].Message);

                var envelope = GxTestSupport.BuildStructuredResponse(results, "out", "", 1, 2000);
                Assert.Equal("Failed", envelope["status"]?.ToString());
                Assert.Equal("out", envelope["output"]?.ToString());
                Assert.Equal("", envelope["errors"]?.ToString());
                Assert.Equal(4, envelope["summary"]?["total"]?.Value<int>());
                Assert.Equal(1, envelope["summary"]?["passed"]?.Value<int>());
                Assert.Equal(1, envelope["summary"]?["failed"]?.Value<int>());
                Assert.Equal(1, envelope["summary"]?["errored"]?.Value<int>());
                Assert.Equal(1, envelope["summary"]?["skipped"]?.Value<int>());

                File.WriteAllText(reportPath, @"<testsuites><testsuite name=""Standalone test results"">
  <testcase name=""Repeated"" time=""0.1""><failure message=""first"" /></testcase>
  <testcase name=""Repeated"" time=""0.2""><error message=""second"" /></testcase>
  <testcase name=""Repeated"" time=""0.3"" status=""OK"" />
  <testcase name=""Skipped"" time=""0.1""><skipped /></testcase>
  <testcase name=""Skipped"" time=""0.2"" status=""OK"" />
  <testcase name=""A.Shared"" status=""OK"" />
  <testcase name=""B.Shared"" status=""OK"" />
</testsuite></testsuites>");
                var duplicates = GxTestSupport.ParseResults(
                    new[] { "Repeated", "Skipped", "Shared" }, "", "", 0, 0, new[] { reportPath });
                Assert.Equal("errored", duplicates[0].Status);
                Assert.Equal(600, duplicates[0].DurationMs);
                Assert.Contains("first", duplicates[0].Message);
                Assert.Contains("second", duplicates[0].Message);
                Assert.Equal("skipped", duplicates[1].Status);
                Assert.Equal(300, duplicates[1].DurationMs);
                Assert.Equal("errored", duplicates[2].Status);

                File.WriteAllText(reportPath, @"<testsuite><testcase name=""Shared"" status=""OK"" /></testsuite>");
                var ambiguousTargets = GxTestSupport.ParseResults(
                    new[] { "A.Shared", "B.Shared" }, "", "", 0, 0, new[] { reportPath });
                Assert.Equal(2, ambiguousTargets.Count);
                Assert.All(ambiguousTargets, entry => Assert.Equal("errored", entry.Status));

                var mixedTargets = GxTestSupport.ParseResults(
                    new[] { "Shared", "B.Shared" }, "", "", 0, 0, new[] { reportPath });
                Assert.Equal(2, mixedTargets.Count);
                Assert.All(mixedTargets, entry => Assert.Equal("errored", entry.Status));

                File.WriteAllText(reportPath, @"<testsuite><testcase name=""A.Shared"" /><testcase name=""B.Shared"" /></testsuite>");
                var qualifiedTargets = GxTestSupport.ParseResults(
                    new[] { "A.Shared", "B.Shared" }, "", "", 0, 0, new[] { reportPath });
                Assert.Equal(2, qualifiedTargets.Count);
                Assert.All(qualifiedTargets, entry => Assert.Equal("passed", entry.Status));
            }
            finally
            {
                Directory.Delete(tempDir, true);
            }
        }

        [Fact]
        public void ParseResults_parses_gxtest_stdout_and_falls_back_gracefully_on_malformed_report()
        {
            string tempDir = Path.Combine(Path.GetTempPath(), "gxmcp-gxtest-bad-" + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(tempDir);
            try
            {
                string corruptXml = Path.Combine(tempDir, "broken.xml");
                File.WriteAllText(corruptXml, "<testsuite><broken");

                string stdout = string.Join("\n", new[]
                {
                    "Running tests...",
                    "UnitTest 'CalcTaxTest' ... PASSED (180 ms)",
                    "UnitTest 'CalcDiscountTest' ... FAILED (45 ms): Expected 20 got 15"
                });

                var results = GxTestSupport.ParseResults(
                    new[] { "CalcTaxTest", "CalcDiscountTest" },
                    stdout,
                    stderr: string.Empty,
                    exitCode: 0,
                    elapsedMs: 300,
                    reportFiles: new[] { corruptXml });

                Assert.Equal(2, results.Count);
                Assert.Equal("passed", results[0].Status);
                Assert.Equal(180, results[0].DurationMs);

                Assert.Equal("failed", results[1].Status);
                Assert.Equal(45, results[1].DurationMs);
                Assert.Equal("Expected 20 got 15", results[1].Message);

                var repeated = GxTestSupport.ParseResults(new[] { "CalcTaxTest" },
                    "UnitTest 'CalcTaxTest' ... FAILED (45 ms): failure\nUnitTest 'CalcTaxTest' ... PASSED (180 ms)",
                    "", 0, 225);
                Assert.Single(repeated);
                Assert.Equal("failed", repeated[0].Status);
                Assert.Equal(225, repeated[0].DurationMs);
                Assert.Equal("failure", repeated[0].Message);
            }
            finally
            {
                Directory.Delete(tempDir, true);
            }
        }

        [Fact]
        public void ParseResults_requires_individual_results_and_a_successful_exit()
        {
            var passed = GxTestSupport.ParseResults(
                new[] { "LegacyTest" },
                stdout: "Tests execution succeeded",
                stderr: string.Empty,
                exitCode: 0,
                elapsedMs: 500,
                reportFiles: null);

            Assert.Single(passed);
            Assert.Equal("errored", passed[0].Status);
            Assert.Equal(500, passed[0].DurationMs);
            Assert.Contains("No individual result", passed[0].Message);

            var envelope = GxTestSupport.BuildStructuredResponse(passed, "Tests execution succeeded", "", 1, 500);
            Assert.Equal("Failed", envelope["status"]?.ToString());

            var nonzero = GxTestSupport.ParseResults(
                new[] { "TestA", "TestB" }, "UnitTest 'TestA' ... PASSED\nPassed: 1", "", 1, 100);
            Assert.All(nonzero, result => Assert.NotEqual("passed", result.Status));
            Assert.Contains("No individual result", nonzero[1].Message);

            var failed = GxTestSupport.ParseResults(
                new[] { "LegacyFail" },
                stdout: "Build FAILED.\nAssertion failed: expected true",
                stderr: string.Empty,
                exitCode: 1,
                elapsedMs: 250,
                reportFiles: null);

            Assert.Single(failed);
            Assert.Equal("errored", failed[0].Status);
            Assert.Contains("Assertion failed", failed[0].Message);
        }
    }
}
