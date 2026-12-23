#nullable enable
using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.RegularExpressions;
using System.Xml.Linq;
using Newtonsoft.Json.Linq;

namespace GxMcp.Shared
{
    internal sealed class GxTestResultEntry
    {
        public string Name { get; set; } = string.Empty;
        public string Status { get; set; } = "failed";
        public long DurationMs { get; set; }
        public string? Message { get; set; }
    }

    internal static class GxTestSupport
    {
        internal const int MaxTargetLength = 256;

        internal const string StatusPassed = "passed";
        internal const string StatusFailed = "failed";
        internal const string StatusErrored = "errored";
        internal const string StatusSkipped = "skipped";

        private static readonly Regex StdoutQuotedTestRegex = new Regex(
            @"(?:^|\b)(?:UnitTest|WebUITest|RestTest|Test)\s+['""](?<name>[A-Za-z0-9_.-]+)['""]\s*(?:[-:.]|\.\.\.)*\s*(?<status>PASSED|SUCCEEDED|SUCCESS|OK|FAILED|FAIL|ERRORED|ERROR|SKIPPED|SKIP)(?:\s*\(\s*(?<dur>\d+(?:[.,]\d+)?)\s*(?<unit>ms|s)\s*\))?(?:\s*[-:]\s*(?<msg>.+))?$",
            RegexOptions.IgnoreCase | RegexOptions.Compiled);

        private static readonly Regex StdoutPrefixStatusRegex = new Regex(
            @"^\s*(?<status>PASSED|FAILED|ERRORED|ERROR|SKIPPED)\s*:\s*(?<name>[A-Za-z0-9_.-]+)(?:\s*\(\s*(?<dur>\d+(?:[.,]\d+)?)\s*(?<unit>ms|s)\s*\))?(?:\s*[-:]\s*(?<msg>.+))?$",
            RegexOptions.IgnoreCase | RegexOptions.Compiled);

        private static readonly Regex StdoutNameDashStatusRegex = new Regex(
            @"^\s*(?<name>[A-Za-z0-9_.-]+)\s*(?:\.\.\.|\s-\s|\s:\s)\s*(?<status>PASSED|SUCCEEDED|OK|FAILED|ERRORED|ERROR|SKIPPED)(?:\s*\(\s*(?<dur>\d+(?:[.,]\d+)?)\s*(?<unit>ms|s)\s*\))?(?:\s*[-:]\s*(?<msg>.+))?$",
            RegexOptions.IgnoreCase | RegexOptions.Compiled);

        internal static bool IsSafeTestTarget(string? target)
        {
            if (string.IsNullOrWhiteSpace(target)) return false;
            if (target!.Length > MaxTargetLength) return false;
            foreach (var c in target)
            {
                if (!IsAllowedTargetChar(c)) return false;
            }
            return true;
        }

        private static bool IsAllowedTargetChar(char c)
        {
            return char.IsLetterOrDigit(c) || c == '_' || c == '.'
                || c == ',' || c == ';' || c == ' ' || c == '-';
        }

        internal static bool TryNormalizeTargets(
            string? name,
            IEnumerable<string>? targets,
            out IReadOnlyList<string> normalized,
            out string? error)
        {
            var list = new List<string>();
            var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

            if (!string.IsNullOrWhiteSpace(name))
            {
                foreach (var c in name!)
                {
                    if (!IsAllowedTargetChar(c))
                    {
                        normalized = Array.Empty<string>();
                        error = "target contains characters outside the allowed set (letters, digits, '_', '.', ',', ';', ' ', '-').";
                        return false;
                    }
                }

                var split = name.Split(new[] { ',', ';' }, StringSplitOptions.RemoveEmptyEntries);
                foreach (var raw in split)
                {
                    string item = raw.Trim();
                    if (string.IsNullOrEmpty(item)) continue;
                    if (!IsSafeTestTarget(item))
                    {
                        normalized = Array.Empty<string>();
                        error = "target exceeds maximum length of 256 characters or contains invalid characters.";
                        return false;
                    }
                    if (seen.Add(item))
                    {
                        list.Add(item);
                    }
                }
            }

            if (targets != null)
            {
                foreach (var entry in targets)
                {
                    if (string.IsNullOrWhiteSpace(entry)) continue;
                    foreach (var c in entry)
                    {
                        if (!IsAllowedTargetChar(c))
                        {
                            normalized = Array.Empty<string>();
                            error = "target contains characters outside the allowed set (letters, digits, '_', '.', ',', ';', ' ', '-').";
                            return false;
                        }
                    }

                    var split = entry.Split(new[] { ',', ';' }, StringSplitOptions.RemoveEmptyEntries);
                    foreach (var raw in split)
                    {
                        string item = raw.Trim();
                        if (string.IsNullOrEmpty(item)) continue;
                        if (!IsSafeTestTarget(item))
                        {
                            normalized = Array.Empty<string>();
                            error = "target exceeds maximum length of 256 characters or contains invalid characters.";
                            return false;
                        }
                        if (seen.Add(item))
                        {
                            list.Add(item);
                        }
                    }
                }
            }

            if (list.Count == 0)
            {
                normalized = Array.Empty<string>();
                error = "target contains characters outside the allowed set (letters, digits, '_', '.', ',', ';', ' ', '-').";
                return false;
            }

            normalized = list;
            error = null;
            return true;
        }

        internal static IReadOnlyList<IReadOnlyList<string>> BuildTestBatches(
            IReadOnlyList<string> targets,
            int maxBatchLength = MaxTargetLength)
        {
            if (targets == null || targets.Count == 0)
            {
                return Array.Empty<IReadOnlyList<string>>();
            }

            int cap = Math.Max(1, Math.Min(maxBatchLength, MaxTargetLength));
            var batches = new List<IReadOnlyList<string>>();
            var current = new List<string>();
            int currentLength = 0;

            foreach (var target in targets)
            {
                if (string.IsNullOrWhiteSpace(target)) continue;
                int addedLength = current.Count == 0 ? target.Length : target.Length + 1;
                if (current.Count > 0 && currentLength + addedLength > cap)
                {
                    batches.Add(current);
                    current = new List<string> { target };
                    currentLength = target.Length;
                }
                else
                {
                    current.Add(target);
                    currentLength += addedLength;
                }
            }

            if (current.Count > 0)
            {
                batches.Add(current);
            }

            return batches;
        }

        internal static string BuildGxTestArguments(string gxTestProject, string kbPath, string target, string reportPath)
        {
            return string.Format(
                CultureInfo.InvariantCulture,
                "/nologo /verbosity:normal /t:RunTests \"{0}\" \"/p:KBPath={1}\" \"/p:TestObjects={2}\" \"/p:JUnitTestFilePath={3}\" \"/p:ResultsFile={3}.source.xml\"",
                gxTestProject, kbPath, target.Replace(',', ';'), reportPath);
        }

        internal static IReadOnlyList<GxTestResultEntry> ParseResults(
            IReadOnlyList<string> requestedTargets,
            string? stdout,
            string? stderr,
            int exitCode,
            long elapsedMs,
            IEnumerable<string>? reportFiles = null)
        {
            var parsedByName = new Dictionary<string, GxTestResultEntry>(StringComparer.OrdinalIgnoreCase);

            if (reportFiles != null)
            {
                foreach (var file in reportFiles)
                {
                    if (string.IsNullOrWhiteSpace(file) || !File.Exists(file)) continue;
                    try
                    {
                        string content = File.ReadAllText(file);
                        string ext = Path.GetExtension(file) ?? string.Empty;
                        IEnumerable<GxTestResultEntry> fileEntries;
                        if (ext.Equals(".json", StringComparison.OrdinalIgnoreCase))
                        {
                            fileEntries = ParseJsonReport(content);
                        }
                        else
                        {
                            fileEntries = ParseXmlReport(content);
                        }

                        foreach (var entry in fileEntries)
                        {
                            if (!string.IsNullOrWhiteSpace(entry.Name))
                            {
                                AddOrAggregate(parsedByName, entry);
                            }
                        }
                    }
                    catch
                    {
                        // Defensive: never crash a test run on malformed or partial report files.
                    }
                }
            }

            foreach (var entry in ParseStdoutLines(stdout))
            {
                if (!string.IsNullOrWhiteSpace(entry.Name) && !parsedByName.ContainsKey(entry.Name))
                {
                    parsedByName[entry.Name] = entry;
                }
            }

            var results = new List<GxTestResultEntry>();
            string? fallbackFailure = ExtractFallbackFailureMessage(stdout, stderr, exitCode);
            long fallbackDuration = requestedTargets.Count > 0 && elapsedMs > 0
                ? Math.Max(0, elapsedMs / requestedTargets.Count)
                : 0;

            // One unqualified report entry cannot prove which requested module ran.
            var ambiguousShortNames = new HashSet<string>(
                requestedTargets.GroupBy(target => target.Substring(target.LastIndexOf('.') + 1), StringComparer.OrdinalIgnoreCase)
                    .Where(group => group.Count() > 1).Select(group => group.Key),
                StringComparer.OrdinalIgnoreCase);
            var matchedKeys = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (var target in requestedTargets)
            {
                matchedKeys.Add(target);
                string shortName = target.Substring(target.LastIndexOf('.') + 1);
                bool ambiguous = ambiguousShortNames.Contains(shortName);
                if (ambiguous) matchedKeys.Add(shortName);
                if (TryFindParsedEntry(parsedByName, target, out var found) && found != null
                    && (!ambiguous || (target.IndexOf('.') >= 0 && string.Equals(found.Name, target, StringComparison.OrdinalIgnoreCase))))
                {
                    matchedKeys.Add(found.Name);
                    results.Add(new GxTestResultEntry
                    {
                        Name = target,
                        Status = exitCode != 0 && NormalizeStatus(found.Status) == StatusPassed ? StatusErrored : NormalizeStatus(found.Status),
                        DurationMs = found.DurationMs >= 0 ? found.DurationMs : 0,
                        Message = exitCode != 0 && NormalizeStatus(found.Status) == StatusPassed ? fallbackFailure : found.Message
                    });
                }
                else
                {
                    results.Add(new GxTestResultEntry
                    {
                        Name = target,
                        Status = StatusErrored,
                        DurationMs = fallbackDuration,
                        Message = "No individual result returned for this test. " + fallbackFailure
                    });
                }
            }

            // Include any additional sub-test cases discovered in structured reports.
            foreach (var kvp in parsedByName)
            {
                if (!matchedKeys.Contains(kvp.Key))
                {
                    if (exitCode != 0 && NormalizeStatus(kvp.Value.Status) == StatusPassed)
                    {
                        kvp.Value.Status = StatusErrored;
                        kvp.Value.Message = fallbackFailure;
                    }
                    results.Add(kvp.Value);
                }
            }

            return results;
        }

        internal static IReadOnlyList<GxTestResultEntry> ParseXmlReport(string xmlContent)
        {
            if (string.IsNullOrWhiteSpace(xmlContent)) return Array.Empty<GxTestResultEntry>();
            var entries = new List<GxTestResultEntry>();

            var doc = XDocument.Parse(xmlContent);
            if (doc.Root == null) return entries;

            // 1. JUnit XML: <testcase classname="..." name="..." time="...">
            foreach (var tc in doc.Descendants().Where(e => e.Name.LocalName.Equals("testcase", StringComparison.OrdinalIgnoreCase)))
            {
                string? name = (string?)tc.Attribute("name") ?? (string?)tc.Attribute("Name");
                if (string.IsNullOrWhiteSpace(name)) continue;

                long durationMs = ParseDurationMs((string?)tc.Attribute("time") ?? (string?)tc.Attribute("duration") ?? (string?)tc.Attribute("elapsedTime"), defaultSeconds: true);
                var failures = tc.Elements().Where(e => e.Name.LocalName.Equals("failure", StringComparison.OrdinalIgnoreCase)).ToList();
                var errors = tc.Elements().Where(e => e.Name.LocalName.Equals("error", StringComparison.OrdinalIgnoreCase)).ToList();
                var skipped = tc.Elements().FirstOrDefault(e => e.Name.LocalName.Equals("skipped", StringComparison.OrdinalIgnoreCase));

                string status;
                string? message = null;
                if (errors.Count > 0 || failures.Count > 0)
                {
                    status = errors.Count > 0 ? StatusErrored : StatusFailed;
                    foreach (var detail in errors.Concat(failures))
                        message = CombineMessage(message, CombineMessage((string?)detail.Attribute("message"), detail.Value));
                }
                else if (skipped != null)
                {
                    status = StatusSkipped;
                    message = CombineMessage((string?)skipped.Attribute("message"), skipped.Value);
                }
                else
                {
                    string? rawResult = (string?)tc.Attribute("result") ?? (string?)tc.Attribute("status") ?? (string?)tc.Attribute("Result");
                    status = string.IsNullOrWhiteSpace(rawResult) ? StatusPassed : NormalizeStatus(rawResult);
                    if (status != StatusPassed)
                    {
                        message = FirstChildText(tc, "Message", "ErrorMessage", "Exception", "FailureMessage");
                    }
                }

                entries.Add(new GxTestResultEntry
                {
                    Name = name!.Trim(),
                    Status = status,
                    DurationMs = durationMs,
                    Message = string.IsNullOrWhiteSpace(message) ? null : message!.Trim()
                });
            }

            if (entries.Count > 0) return entries;

            // 2. GXtest XML: <TestResult> / <TestExecution>
            foreach (var tr in doc.Descendants().Where(e =>
                e.Name.LocalName.Equals("TestResult", StringComparison.OrdinalIgnoreCase)
                || e.Name.LocalName.Equals("UnitTestResult", StringComparison.OrdinalIgnoreCase)))
            {
                string? name = (string?)tr.Attribute("name")
                    ?? (string?)tr.Attribute("Name")
                    ?? (string?)tr.Attribute("testName")
                    ?? FirstChildText(tr, "Name", "TestName");
                if (string.IsNullOrWhiteSpace(name)) continue;

                string? rawStatus = (string?)tr.Attribute("result")
                    ?? (string?)tr.Attribute("Result")
                    ?? (string?)tr.Attribute("status")
                    ?? (string?)tr.Attribute("Status")
                    ?? FirstChildText(tr, "Result", "Status");

                string? rawTime = (string?)tr.Attribute("time")
                    ?? (string?)tr.Attribute("duration")
                    ?? (string?)tr.Attribute("durationMs")
                    ?? (string?)tr.Attribute("elapsedTime")
                    ?? FirstChildText(tr, "ElapsedTime", "Duration", "Time");

                bool isMs = tr.Attribute("durationMs") != null;
                long durationMs = ParseDurationMs(rawTime, defaultSeconds: !isMs);
                string status = NormalizeStatus(rawStatus);
                string? message = status == StatusPassed
                    ? null
                    : FirstChildText(tr, "Message", "ErrorMessage", "Exception", "Error");

                entries.Add(new GxTestResultEntry
                {
                    Name = name!.Trim(),
                    Status = status,
                    DurationMs = durationMs,
                    Message = string.IsNullOrWhiteSpace(message) ? null : message!.Trim()
                });
            }

            return entries;
        }

        internal static IReadOnlyList<GxTestResultEntry> ParseJsonReport(string jsonContent)
        {
            if (string.IsNullOrWhiteSpace(jsonContent)) return Array.Empty<GxTestResultEntry>();
            var entries = new List<GxTestResultEntry>();
            var token = JToken.Parse(jsonContent);

            JArray? array = token as JArray;
            if (array == null && token is JObject obj)
            {
                array = (obj["results"] ?? obj["tests"] ?? obj["testResults"] ?? obj["TestResults"]) as JArray;
            }
            if (array == null) return entries;

            foreach (var item in array.OfType<JObject>())
            {
                string? name = (item["name"] ?? item["Name"] ?? item["testName"])?.ToString();
                if (string.IsNullOrWhiteSpace(name)) continue;

                string? rawStatus = (item["status"] ?? item["Status"] ?? item["result"] ?? item["Result"])?.ToString();
                long durationMs = 0;
                var durToken = item["durationMs"] ?? item["DurationMs"] ?? item["elapsedMs"];
                if (durToken != null && long.TryParse(durToken.ToString(), NumberStyles.Integer, CultureInfo.InvariantCulture, out var parsedMs))
                {
                    durationMs = Math.Max(0, parsedMs);
                }
                else
                {
                    var secToken = item["duration"] ?? item["time"] ?? item["elapsedTime"];
                    durationMs = ParseDurationMs(secToken?.ToString(), defaultSeconds: true);
                }

                string status = NormalizeStatus(rawStatus);
                string? message = (item["message"] ?? item["Message"] ?? item["error"] ?? item["errorMessage"])?.ToString();

                entries.Add(new GxTestResultEntry
                {
                    Name = name!.Trim(),
                    Status = status,
                    DurationMs = durationMs,
                    Message = status == StatusPassed || string.IsNullOrWhiteSpace(message) ? null : message!.Trim()
                });
            }

            return entries;
        }

        internal static IReadOnlyList<GxTestResultEntry> ParseStdoutLines(string? stdout)
        {
            if (string.IsNullOrWhiteSpace(stdout)) return Array.Empty<GxTestResultEntry>();
            var entries = new Dictionary<string, GxTestResultEntry>(StringComparer.OrdinalIgnoreCase);

            var lines = stdout!.Split(new[] { "\r\n", "\n" }, StringSplitOptions.None);
            foreach (var rawLine in lines)
            {
                string line = rawLine.Trim();
                if (string.IsNullOrEmpty(line)) continue;

                Match match = StdoutQuotedTestRegex.Match(line);
                if (!match.Success) match = StdoutPrefixStatusRegex.Match(line);
                if (!match.Success) match = StdoutNameDashStatusRegex.Match(line);
                if (!match.Success) continue;

                string name = match.Groups["name"].Value.Trim();
                // Ignore summary lines like "Passed: 1" where name is purely numeric.
                if (string.IsNullOrEmpty(name) || name.All(char.IsDigit)) continue;

                string status = NormalizeStatus(match.Groups["status"].Value);
                long durationMs = ParseMatchedDuration(match.Groups["dur"].Value, match.Groups["unit"].Value);
                string? msg = match.Groups["msg"].Success ? match.Groups["msg"].Value.Trim() : null;

                AddOrAggregate(entries, new GxTestResultEntry
                {
                    Name = name,
                    Status = status,
                    DurationMs = durationMs,
                    Message = status == StatusPassed || string.IsNullOrWhiteSpace(msg) ? null : msg
                });
            }

            return entries.Values.ToList();
        }

        internal static JObject BuildStructuredResponse(
            IReadOnlyList<GxTestResultEntry> results,
            string stdout,
            string stderr,
            int batches,
            long totalDurationMs)
        {
            int passed = 0, failed = 0, errored = 0, skipped = 0;
            var resultsArray = new JArray();

            foreach (var entry in results)
            {
                string status = NormalizeStatus(entry.Status);
                switch (status)
                {
                    case StatusPassed: passed++; break;
                    case StatusErrored: errored++; break;
                    case StatusSkipped: skipped++; break;
                    default: failed++; break;
                }

                var item = new JObject
                {
                    ["name"] = entry.Name,
                    ["status"] = status,
                    ["durationMs"] = Math.Max(0, entry.DurationMs)
                };
                if (!string.IsNullOrWhiteSpace(entry.Message))
                {
                    item["message"] = entry.Message;
                }
                resultsArray.Add(item);
            }

            bool overallSuccess = results.Count > 0 && failed == 0 && errored == 0 && passed > 0;
            return new JObject
            {
                ["status"] = overallSuccess ? "Success" : "Failed",
                ["output"] = stdout ?? string.Empty,
                ["errors"] = stderr ?? string.Empty,
                ["results"] = resultsArray,
                ["summary"] = new JObject
                {
                    ["total"] = results.Count,
                    ["passed"] = passed,
                    ["failed"] = failed,
                    ["errored"] = errored,
                    ["skipped"] = skipped,
                    ["durationMs"] = Math.Max(0, totalDurationMs)
                },
                ["batches"] = Math.Max(0, batches)
            };
        }

        internal static string NormalizeStatus(string? raw)
        {
            if (string.IsNullOrWhiteSpace(raw)) return StatusFailed;
            switch (raw!.Trim().ToUpperInvariant())
            {
                case "PASSED":
                case "PASS":
                case "OK":
                case "SUCCESS":
                case "SUCCEEDED":
                    return StatusPassed;
                case "ERROR":
                case "ERRORED":
                case "EXCEPTION":
                    return StatusErrored;
                case "SKIPPED":
                case "SKIP":
                case "IGNORED":
                case "NOTRUN":
                    return StatusSkipped;
                default:
                    return StatusFailed;
            }
        }

        private static void AddOrAggregate(Dictionary<string, GxTestResultEntry> entries, GxTestResultEntry incoming)
        {
            if (!entries.TryGetValue(incoming.Name, out var existing))
            {
                entries.Add(incoming.Name, incoming);
                return;
            }

            if (StatusRank(incoming.Status) > StatusRank(existing.Status))
                existing.Status = NormalizeStatus(incoming.Status);
            existing.DurationMs = existing.DurationMs > long.MaxValue - incoming.DurationMs
                ? long.MaxValue : existing.DurationMs + incoming.DurationMs;
            existing.Message = CombineMessage(existing.Message, incoming.Message);
        }

        private static int StatusRank(string status)
        {
            switch (NormalizeStatus(status))
            {
                case StatusErrored: return 3;
                case StatusFailed: return 2;
                case StatusSkipped: return 1;
                default: return 0;
            }
        }

        private static bool TryFindParsedEntry(
            Dictionary<string, GxTestResultEntry> parsedByName,
            string target,
            out GxTestResultEntry? entry)
        {
            if (target.IndexOf('.') >= 0 && parsedByName.TryGetValue(target, out entry)) return true;

            string shortName = target.Substring(target.LastIndexOf('.') + 1);
            var matches = parsedByName.Where(kvp =>
                string.Equals(kvp.Key, shortName, StringComparison.OrdinalIgnoreCase)
                || kvp.Key.EndsWith("." + shortName, StringComparison.OrdinalIgnoreCase)).ToList();
            if (matches.Count == 1 && (target.IndexOf('.') < 0
                || string.Equals(matches[0].Key, shortName, StringComparison.OrdinalIgnoreCase)))
            {
                entry = matches[0].Value;
                return true;
            }

            entry = null;
            return false;
        }

        private static long ParseDurationMs(string? raw, bool defaultSeconds)
        {
            if (string.IsNullOrWhiteSpace(raw)) return 0;
            string trimmed = raw!.Trim();
            if (trimmed.EndsWith("ms", StringComparison.OrdinalIgnoreCase))
            {
                string num = trimmed.Substring(0, trimmed.Length - 2).Trim();
                return TryParseDouble(num, out var ms) ? (long)Math.Max(0, Math.Round(ms)) : 0;
            }
            if (trimmed.EndsWith("s", StringComparison.OrdinalIgnoreCase))
            {
                string num = trimmed.Substring(0, trimmed.Length - 1).Trim();
                return TryParseDouble(num, out var sec) ? (long)Math.Max(0, Math.Round(sec * 1000.0)) : 0;
            }
            if (TimeSpan.TryParse(trimmed, CultureInfo.InvariantCulture, out var ts) && trimmed.Contains(":"))
            {
                return (long)Math.Max(0, Math.Round(ts.TotalMilliseconds));
            }
            if (TryParseDouble(trimmed, out var val))
            {
                return (long)Math.Max(0, Math.Round(defaultSeconds ? val * 1000.0 : val));
            }
            return 0;
        }

        private static long ParseMatchedDuration(string dur, string unit)
        {
            if (string.IsNullOrWhiteSpace(dur)) return 0;
            if (!TryParseDouble(dur, out var val)) return 0;
            if (string.Equals(unit, "s", StringComparison.OrdinalIgnoreCase))
            {
                return (long)Math.Max(0, Math.Round(val * 1000.0));
            }
            return (long)Math.Max(0, Math.Round(val));
        }

        private static bool TryParseDouble(string raw, out double value)
        {
            string normalized = raw.Replace(',', '.');
            return double.TryParse(normalized, NumberStyles.Float, CultureInfo.InvariantCulture, out value);
        }

        private static string? CombineMessage(string? attrMsg, string? elementText)
        {
            string a = attrMsg?.Trim() ?? string.Empty;
            string b = elementText?.Trim() ?? string.Empty;
            if (string.IsNullOrEmpty(a)) return string.IsNullOrEmpty(b) ? null : b;
            if (string.IsNullOrEmpty(b) || string.Equals(a, b, StringComparison.Ordinal)) return a;
            return a + "\n" + b;
        }

        private static string? FirstChildText(XElement parent, params string[] names)
        {
            foreach (var name in names)
            {
                var el = parent.Elements().FirstOrDefault(e => e.Name.LocalName.Equals(name, StringComparison.OrdinalIgnoreCase));
                if (el != null && !string.IsNullOrWhiteSpace(el.Value))
                {
                    return el.Value.Trim();
                }
            }
            return null;
        }

        private static string? ExtractFallbackFailureMessage(string? stdout, string? stderr, int exitCode)
        {
            if (!string.IsNullOrWhiteSpace(stderr))
            {
                return stderr!.Trim();
            }

            if (!string.IsNullOrWhiteSpace(stdout))
            {
                var errorLines = stdout!
                    .Split(new[] { "\r\n", "\n" }, StringSplitOptions.RemoveEmptyEntries)
                    .Select(l => l.Trim())
                    .Where(l =>
                        l.IndexOf("error", StringComparison.OrdinalIgnoreCase) >= 0
                        || l.IndexOf("fail", StringComparison.OrdinalIgnoreCase) >= 0
                        || l.IndexOf("assert", StringComparison.OrdinalIgnoreCase) >= 0)
                    .Take(5)
                    .ToList();

                if (errorLines.Count > 0)
                {
                    return string.Join("\n", errorLines);
                }
            }

            return exitCode != 0
                ? string.Format(CultureInfo.InvariantCulture, "GXtest exited with code {0}.", exitCode)
                : "Test failed. Check GXtest output for details.";
        }
    }
}
