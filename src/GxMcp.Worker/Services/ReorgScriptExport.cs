using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Xml.Linq;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;

namespace GxMcp.Worker.Services
{
    // lifecycle action=reorg_script: hand over the database reorganization a build would ask for, before
    // anybody runs it. The task runs the SDK's Reorganize task with FailIfReorg and DoNotExecuteReorg: the
    // SDK analyses the impact, generates the reorganization programs and their script, compiles them and
    // then stops before the execute command is even built, leaving the reorganization pending. That stop
    // ends the MSBuild task in error by design, so the verdict here comes from what the run left behind
    // (markers the project prints, the script on disk, the per-table impact files), never from the exit
    // code alone.

    /// <summary>What the caller asked for besides the script itself.</summary>
    public sealed class ReorgScriptRequest
    {
        /// <summary>Folder outside the Knowledge Base that receives a copy of the script and the impact
        /// report. Null when no export was requested.</summary>
        public string OutputDirectory { get; set; }
    }

    internal static class ReorgScriptCodes
    {
        public const string TargetNotSupported = "TargetNotSupported";
        public const string NotSupported = "ReorgScriptNotSupported";
        public const string EnvironmentNotSupported = "ReorgScriptEnvironmentNotSupported";
        public const string OutputInvalid = "ReorgScriptOutputInvalid";
        public const string DeployToCloud = "ReorgScriptDeployToCloud";
        public const string NotStarted = "ReorgScriptNotStarted";
        public const string NotGenerated = "ReorgScriptNotGenerated";
        public const string Unverified = "ReorgScriptUnverified";
        public const string TimedOut = "ReorgScriptTimedOut";
        public const string ExportFailed = "ReorgScriptExportFailed";
    }

    internal static class ReorgScriptStatus
    {
        /// <summary>The script exists; the reorganization is pending.</summary>
        public const string ScriptGenerated = "ScriptGenerated";
        /// <summary>The analysis listed nothing: no table changed.</summary>
        public const string NoReorganizationNeeded = "NoReorganizationNeeded";
        /// <summary>The analysis listed tables, and GeneXus generated no reorganization for them.</summary>
        public const string ImpactWithoutReorganization = "ImpactWithoutReorganization";
        public const string Refused = "Refused";
        public const string Failed = "Failed";
    }

    internal sealed class ReorgScriptRefusal
    {
        public string Code { get; set; }
        public string Message { get; set; }
        public string Hint { get; set; }
    }

    /// <summary>One table of the impact analysis, as the specifier wrote it for the IDE's report.</summary>
    internal sealed class ReorgScriptTable
    {
        public string Table { get; set; }
        public string Code { get; set; }
        public string Message { get; set; }
        public bool? NeedsConversionProgram { get; set; }
        public List<string> Statements { get; set; } = new List<string>();
        public List<string> Warnings { get; set; } = new List<string>();
        public List<string> Errors { get; set; } = new List<string>();
    }

    /// <summary>Everything the verdict is derived from. Nothing here is read from the task status.</summary>
    internal sealed class ReorgScriptEvaluation
    {
        public string Output { get; set; }
        public int? ExitCode { get; set; }
        public bool TimedOut { get; set; }
        public string KbPath { get; set; }
        public string Environment { get; set; }
        public string GeneratorOutputPath { get; set; }
        public DateTime RunStartedUtc { get; set; }
        public DateTime NowLocal { get; set; }
        public ReorgScriptRequest Request { get; set; }
    }

    internal sealed class ReorgScriptOutcome
    {
        public string Status { get; set; }
        public string Code { get; set; }
        public string Message { get; set; }
        public string Hint { get; set; }
        public JObject Report { get; set; }

        /// <summary>The task did what was asked: the script is there (and exported when an export was
        /// requested), or the analysis ended with no reorganization to script.</summary>
        public bool Succeeded
            => Code == null
               && (Status == ReorgScriptStatus.ScriptGenerated
                   || Status == ReorgScriptStatus.NoReorganizationNeeded
                   || Status == ReorgScriptStatus.ImpactWithoutReorganization);
    }

    internal static class ReorgScriptExport
    {
        internal const string WorkerAction = "ReorgScript";
        internal const string ScriptFileName = "ReorganizationScript.txt";
        internal const string Marker = "[GXMCP-REORG-SCRIPT]";
        internal const string DeployToCloudProperty = "GxMcpReorgScriptDeployToCloud";

        // What the report carries inline is bounded, so the answer stays readable whatever the size of the
        // reorganization; the files (the script, and the impact report of an export) are always complete.
        internal const int InlineTextLimit = 8000;
        internal const int InlineTableLimit = 50;
        internal const int InlineTableMessageLength = 200;
        internal const int InlineMessageLimit = 20;
        internal const int InlineMessageLength = 300;
        internal const int InlineNameLimit = 50;
        private const int DirectoryScanLimit = 5000;
        private const int ConversionFileLimit = 5000;

        // A file the run wrote can carry a timestamp slightly older than the instant the run started on a
        // volume with coarse timestamps; anything older than this is a leftover of an earlier run.
        internal static readonly TimeSpan FreshnessTolerance = TimeSpan.FromSeconds(2);

        private const RegexOptions LineOptions =
            RegexOptions.Multiline | RegexOptions.IgnoreCase | RegexOptions.CultureInvariant;

        private static readonly Regex RxRefusedDeployToCloud = new Regex(
            @"error\s*:\s*" + @"\[GXMCP-REORG-SCRIPT\] refused=deploy-to-cloud\b", LineOptions);
        private static readonly Regex RxRefusedVersion = new Regex(
            @"error\s*:\s*" + @"\[GXMCP-REORG-SCRIPT\] refused=unsupported-version\b", LineOptions);
        private static readonly Regex RxStarted = new Regex(
            @"^\s*\[GXMCP-REORG-SCRIPT\] phase=reorganize-start\s*$", LineOptions);
        private static readonly Regex RxTaskSucceeded = new Regex(
            @"^\s*\[GXMCP-REORG-SCRIPT\] phase=reorganize-succeeded\s*$", LineOptions);
        // The SDK opens this output section only when the Reorganize task really ran against an open KB;
        // the name before ":-:" is the section's invariant key, not its localized title.
        private static readonly Regex RxReorganizeSection = new Regex(
            @"^\s*>SReorganize Task(?::-:|\s*$)", LineOptions);
        // The result line the SDK prints when FailIfReorg stops it. It is only reached after the
        // reorganization programs compiled.
        private static readonly Regex RxFailIfReorgStop = new Regex(@"^\s*>R.*\bFailIfReorg\b", LineOptions);

        private static readonly KeyValuePair<string, Regex>[] StatementKinds =
        {
            Kind("createTable", @"^\s*CREATE\s+TABLE\b"),
            Kind("alterTable", @"^\s*ALTER\s+TABLE\b"),
            Kind("dropTable", @"^\s*DROP\s+TABLE\b"),
            Kind("createIndex", @"^\s*CREATE\s+(?:UNIQUE\s+)?(?:(?:NON)?CLUSTERED\s+)?INDEX\b"),
            Kind("dropIndex", @"^\s*DROP\s+INDEX\b"),
            Kind("dropColumn", @"\bDROP\s+COLUMN\b"),
            Kind("insert", @"^\s*INSERT\s+INTO\b"),
            Kind("update", @"^\s*UPDATE\s+\S+\s+SET\b"),
            Kind("delete", @"^\s*DELETE\s+FROM\b")
        };

        private static KeyValuePair<string, Regex> Kind(string name, string pattern)
            => new KeyValuePair<string, Regex>(name, new Regex(pattern, LineOptions));

        internal static bool IsAction(string action)
            => string.Equals(action, WorkerAction, StringComparison.OrdinalIgnoreCase);

        /// <summary>
        /// The tasks of the external project, between OpenKnowledgeBase and CloseKnowledgeBase. The only
        /// task that does work is Reorganize, always with FailIfReorg and DoNotExecuteReorg: no build,
        /// deploy or database-install task belongs here.
        /// </summary>
        internal static void AppendProjectTasks(StringBuilder sb, bool evolution3)
        {
            if (evolution3)
            {
                // The Evolution 3 Reorganize task has no FailIfReorg: nothing would keep it from running
                // the reorganization, so the task is never emitted for it.
                sb.AppendLine("    <Error Text=\"" + Marker + " refused=unsupported-version\" />");
                return;
            }
            // With Deploy to cloud the SDK asks the cloud service for the target database before the
            // analysis. Read the property through the SDK's own task and go on only when it says No; a
            // value that cannot be read stops the project at the read.
            sb.AppendLine("    <GetGeneratorProperty Name=\"DEPLOY_CLOUD\">");
            sb.AppendLine("      <Output TaskParameter=\"PropertyValue\" PropertyName=\"" + DeployToCloudProperty + "\" />");
            sb.AppendLine("    </GetGeneratorProperty>");
            sb.AppendLine("    <Error Condition=\"'$(" + DeployToCloudProperty + ")' != 'No'\" Text=\"" + Marker + " refused=deploy-to-cloud\" />");
            sb.AppendLine("    <Message Importance=\"High\" Text=\"" + Marker + " phase=reorganize-start\" />");
            sb.AppendLine("    <Reorganize FailIfReorg=\"true\" DoNotExecuteReorg=\"true\" Output=\"IDE\" />");
            sb.AppendLine("    <Message Importance=\"High\" Text=\"" + Marker + " phase=reorganize-succeeded\" />");
        }

        /// <summary>What a run would do, for dryRun. Nothing is read or written to produce it.</summary>
        internal static JObject DescribePlan(string outputDirectory)
        {
            return new JObject
            {
                ["status"] = "Planned",
                ["reorganizationExecuted"] = false,
                ["outputDir"] = outputDirectory == null ? JValue.CreateNull() : (JToken)outputDirectory,
                ["steps"] = new JArray(
                    "Open the Knowledge Base in a separate MSBuild process.",
                    "Read the generator's Deploy to cloud property and stop unless it is No.",
                    "Run the SDK's Reorganize task with FailIfReorg and DoNotExecuteReorg: impact analysis, then generation and compilation of the reorganization programs and their script. The reorganization itself is not run.",
                    outputDirectory == null
                        ? "Report the script and the per-table impact (no export requested)."
                        : "Copy the script and write the impact report to the export folder."),
                ["effects"] = "Writes the impact files and the generated reorganization programs in the environment's folder, as a build that stops at the reorganization does. The database is not touched and the reorganization stays pending. When nothing needs reorganizing, the environment's copy of the model is refreshed as at the start of a build."
            };
        }

        /// <summary>What keeps two requests that differ only in the export folder from being coalesced.</summary>
        internal static string AdmissionVariant(ReorgScriptRequest request)
            => request == null ? null : "reorg_script:" + (request.OutputDirectory ?? string.Empty).ToLowerInvariant();

        /// <summary>
        /// Refuse, before anything runs, a request this action cannot honour. Returns null when it can
        /// run; <paramref name="outputDirectory"/> then holds the normalized export folder (or null).
        /// </summary>
        internal static ReorgScriptRefusal CheckRequest(
            bool evolution3, string requestedOutput, string kbPath, out string outputDirectory)
        {
            outputDirectory = null;
            if (evolution3)
            {
                return new ReorgScriptRefusal
                {
                    Code = ReorgScriptCodes.NotSupported,
                    Message = "reorg_script is not available on GeneXus X Evolution 3: its Reorganize task has no FailIfReorg, so nothing would stop it from running the reorganization.",
                    Hint = "Use genexus_db action=reorg_preview for a read-only verdict on this version."
                };
            }
            if (string.IsNullOrWhiteSpace(requestedOutput)) return null;

            string full = NormalizeOutputDirectory(requestedOutput);
            if (full == null)
            {
                return new ReorgScriptRefusal
                {
                    Code = ReorgScriptCodes.OutputInvalid,
                    Message = "outputDir must be an absolute folder path; '" + requestedOutput + "' is not one.",
                    Hint = "Pass a full path such as D:\\releases\\2026-12, or omit outputDir to get the script path only."
                };
            }
            if (!string.IsNullOrWhiteSpace(kbPath) && IsSameOrInside(full, kbPath))
            {
                return new ReorgScriptRefusal
                {
                    Code = ReorgScriptCodes.OutputInvalid,
                    Message = "outputDir must be outside the Knowledge Base folder: GeneXus owns that folder, and a copy left in it could later be mistaken for the current script.",
                    Hint = "Choose a folder outside the Knowledge Base, for example the one that holds the release documents."
                };
            }
            if (File.Exists(full))
            {
                return new ReorgScriptRefusal
                {
                    Code = ReorgScriptCodes.OutputInvalid,
                    Message = "outputDir names an existing file, not a folder: '" + full + "'.",
                    Hint = "Pass the folder that should receive the script."
                };
            }
            outputDirectory = full;
            return null;
        }

        /// <summary>The full form of an export folder given as a drive or network path, or null when the
        /// text is neither.</summary>
        internal static string NormalizeOutputDirectory(string requested)
        {
            if (string.IsNullOrWhiteSpace(requested)) return null;
            string trimmed = requested.Trim().Trim('"');
            bool drivePath = trimmed.Length >= 3 && char.IsLetter(trimmed[0]) && trimmed[1] == ':'
                && (trimmed[2] == '\\' || trimmed[2] == '/');
            bool uncPath = trimmed.StartsWith(@"\\", StringComparison.Ordinal) && trimmed.Length > 2;
            if (!drivePath && !uncPath) return null;
            try { return Path.GetFullPath(trimmed); }
            catch (Exception) { return null; }
        }

        internal static bool IsSameOrInside(string path, string root)
        {
            try
            {
                string fullPath = TrimSeparators(Path.GetFullPath(path));
                string fullRoot = TrimSeparators(Path.GetFullPath(root));
                if (string.Equals(fullPath, fullRoot, StringComparison.OrdinalIgnoreCase)) return true;
                return fullPath.StartsWith(fullRoot + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase);
            }
            catch (Exception)
            {
                // A path that cannot be compared is not known to be outside: refuse it.
                return true;
            }
        }

        private static string TrimSeparators(string path)
            => path.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);

        /// <summary>
        /// Decide how the run ended and describe it. Reads the MSBuild output and the files the run left
        /// in the Knowledge Base folder; writes only the export, and only when one was requested and a
        /// script exists.
        /// </summary>
        internal static ReorgScriptOutcome Evaluate(ReorgScriptEvaluation run)
        {
            string output = run?.Output ?? string.Empty;
            var report = new JObject
            {
                ["status"] = ReorgScriptStatus.Failed,
                // Reorganize ran with DoNotExecuteReorg, or it never ran: either way no reorganization program was run.
                ["reorganizationExecuted"] = false,
                ["reorganizationPending"] = JValue.CreateNull(),
                ["environment"] = string.IsNullOrWhiteSpace(run?.Environment) ? JValue.CreateNull() : (JToken)run.Environment,
                ["msbuildExitCode"] = run?.ExitCode
            };
            if (run == null)
                return Finish(report, ReorgScriptStatus.Failed, ReorgScriptCodes.NotStarted, "The reorganization script task did not run.", null);

            if (run.TimedOut)
            {
                return Finish(report, ReorgScriptStatus.Failed, ReorgScriptCodes.TimedOut,
                    "The run was stopped by the build timeout before it finished; no script is reported from an interrupted run.",
                    "Raise GXMCP_BUILD_TIMEOUT_SEC if this Knowledge Base needs longer, then run reorg_script again.");
            }
            if (RxRefusedVersion.IsMatch(output))
            {
                return Finish(report, ReorgScriptStatus.Refused, ReorgScriptCodes.NotSupported,
                    "reorg_script is not available on this GeneXus version: its Reorganize task cannot be kept from running the reorganization.",
                    "Use genexus_db action=reorg_preview for a read-only verdict on this version.");
            }
            if (RxRefusedDeployToCloud.IsMatch(output))
            {
                return Finish(report, ReorgScriptStatus.Refused, ReorgScriptCodes.DeployToCloud,
                    "The active environment has Deploy to cloud enabled (or its value could not be confirmed as No). With it the SDK contacts the cloud service for the target database before analysing the impact, so the script is not generated.",
                    "Set the generator's Deploy to cloud property to No for this environment (a Trial installation forces Yes), then run reorg_script again.");
            }
            if (!RxStarted.IsMatch(output))
            {
                return Finish(report, ReorgScriptStatus.Failed, ReorgScriptCodes.NotStarted,
                    "The run ended before the impact analysis started: the Knowledge Base could not be opened by MSBuild, or the generator's Deploy to cloud property could not be read.",
                    "Read the build output (fullLogPath) for the failing step; genexus_doctor checks the installation.");
            }

            List<ReorgScriptTable> tables = ReadFreshTables(run.KbPath, run.RunStartedUtc);
            AttachTables(report, tables);

            bool taskSucceeded = RxTaskSucceeded.IsMatch(output);
            if (taskSucceeded)
            {
                if (!RxReorganizeSection.IsMatch(output))
                {
                    return Finish(report, ReorgScriptStatus.Failed, ReorgScriptCodes.Unverified,
                        "The Reorganize task reported success without any sign that the impact analysis ran, so its answer is not taken as 'nothing to reorganize'.",
                        "Read the build output (fullLogPath) and run reorg_script again.");
                }
                // The SDK's task succeeds only when the analysis asked for no reorganization program: with
                // FailIfReorg, a reorganization that is needed always ends the task in error.
                report["reorganizationPending"] = false;
                if (tables.Count == 0)
                {
                    return Finish(report, ReorgScriptStatus.NoReorganizationNeeded, null,
                        "The impact analysis found nothing to reorganize: the database of this environment already matches the Knowledge Base. As at the start of any build, the environment's copy of the model was refreshed.",
                        null);
                }

                // The analysis did list tables, yet GeneXus generated no reorganization for them. Say so
                // instead of "nothing to reorganize", and keep what the analysis listed.
                string impactMessage = "The impact analysis listed " + tables.Count
                    + " table(s), but its result asked for no reorganization program, so GeneXus generated none and there is no script. As at the start of any build, GeneXus took the change as applied and refreshed the environment's copy of the model.";
                const string impactHint = "Read tables and tableMessages. The statements the analysis listed for each table are in the exported impact report (outputDir) and in the impact files GeneXus keeps in the Knowledge Base folder.";
                if (!string.IsNullOrWhiteSpace(run.Request?.OutputDirectory))
                {
                    try
                    {
                        report["export"] = Export(null, null, report, tables, run);
                    }
                    catch (Exception ex)
                    {
                        report["export"] = new JObject { ["directory"] = run.Request.OutputDirectory, ["error"] = ex.Message };
                        return Finish(report, ReorgScriptStatus.ImpactWithoutReorganization, ReorgScriptCodes.ExportFailed,
                            impactMessage + " The impact report could not be exported to '" + run.Request.OutputDirectory + "': " + ex.Message,
                            "Run reorg_script again with a folder this process can write to; the impact files stay in the Knowledge Base folder until the next analysis.");
                    }
                }
                return Finish(report, ReorgScriptStatus.ImpactWithoutReorganization, null, impactMessage, impactHint);
            }

            string scriptPath = FindFreshScript(output, run.KbPath, run.GeneratorOutputPath, run.RunStartedUtc);
            if (scriptPath == null)
            {
                return Finish(report, ReorgScriptStatus.Failed, ReorgScriptCodes.NotGenerated,
                    "The impact analysis ended without generating a reorganization script." + DescribeTableErrors(tables),
                    "Read the errors and the build output (fullLogPath); an impact the specifier rejects has to be fixed in the Knowledge Base before a script exists.");
            }

            bool stoppedByFailIfReorg = RxFailIfReorgStop.IsMatch(output);
            report["reorganizationPending"] = true;
            report["stoppedBy"] = stoppedByFailIfReorg ? "FailIfReorg" : JValue.CreateNull();
            // FailIfReorg is only reached after the reorganization programs compiled.
            report["programCompiled"] = stoppedByFailIfReorg ? true : JValue.CreateNull();

            JObject script;
            try { script = DescribeScript(scriptPath); }
            catch (Exception ex)
            {
                return Finish(report, ReorgScriptStatus.Failed, ReorgScriptCodes.NotGenerated,
                    "The reorganization script was generated at '" + scriptPath + "' but could not be read: " + ex.Message, null);
            }
            report["script"] = script;

            string message = stoppedByFailIfReorg
                ? "The reorganization script was generated and the run stopped before executing it. The reorganization is still pending in the Knowledge Base; nothing was applied to the database."
                : "The reorganization script was generated, but the run ended before the reorganization programs were confirmed to compile (see the errors). The reorganization is still pending; nothing was applied to the database.";

            if (!string.IsNullOrWhiteSpace(run.Request?.OutputDirectory))
            {
                try
                {
                    report["export"] = Export(scriptPath, script, report, tables, run);
                }
                catch (Exception ex)
                {
                    report["export"] = new JObject { ["directory"] = run.Request.OutputDirectory, ["error"] = ex.Message };
                    return Finish(report, ReorgScriptStatus.ScriptGenerated, ReorgScriptCodes.ExportFailed,
                        "The reorganization script was generated at '" + scriptPath + "' but could not be exported to '"
                        + run.Request.OutputDirectory + "': " + ex.Message,
                        "Copy the script from script.path, or run reorg_script again with a folder this process can write to.");
                }
            }
            return Finish(report, ReorgScriptStatus.ScriptGenerated, null, message, null);
        }

        /// <summary>The verdict when reading the run itself failed: never a success.</summary>
        internal static ReorgScriptOutcome EvaluationFailed(int? exitCode, string reason)
        {
            var report = new JObject
            {
                ["reorganizationExecuted"] = false,
                ["reorganizationPending"] = JValue.CreateNull(),
                ["msbuildExitCode"] = exitCode
            };
            return Finish(report, ReorgScriptStatus.Failed, ReorgScriptCodes.Unverified,
                "The run ended, but what it left behind could not be read: " + reason,
                "Read the build output (fullLogPath) and run reorg_script again.");
        }

        private static ReorgScriptOutcome Finish(JObject report, string status, string code, string message, string hint)
        {
            report["status"] = status;
            if (code != null) report["code"] = code;
            report["message"] = message;
            if (hint != null) report["hint"] = hint;
            return new ReorgScriptOutcome { Status = status, Code = code, Message = message, Hint = hint, Report = report };
        }

        private static string DescribeTableErrors(List<ReorgScriptTable> tables)
        {
            int withErrors = tables.Count(t => t.Errors.Count > 0);
            return withErrors == 0 ? string.Empty : " " + withErrors + " table(s) carry errors in the impact analysis (see tableMessages).";
        }

        // ---- the script -------------------------------------------------------------------------------

        /// <summary>
        /// The script this run wrote, or null. Only a file written since the run started counts, so a
        /// script left by an earlier run is never reported as this one's. The strongest evidence wins:
        /// a path this run's own output names, then the active environment's output folder, then a
        /// shallow scan of the Knowledge Base folder.
        /// </summary>
        internal static string FindFreshScript(string output, string kbPath, string generatorOutputPath, DateTime runStartedUtc)
        {
            DateTime threshold = runStartedUtc - FreshnessTolerance;

            var named = new List<string>();
            foreach (string logged in ScriptPathsInOutput(output))
            {
                if (IsRooted(logged)) AddCandidate(named, logged, null);
                else if (!string.IsNullOrWhiteSpace(kbPath)) AddCandidate(named, kbPath, logged);
            }
            string script = NewestFresh(named, threshold);
            if (script != null) return script;

            var ownFolder = new List<string>();
            if (!string.IsNullOrWhiteSpace(generatorOutputPath))
                AddCandidate(ownFolder, generatorOutputPath, ScriptFileName);
            script = NewestFresh(ownFolder, threshold);
            if (script != null) return script;

            return NewestFresh(ScanForScripts(kbPath), threshold);
        }

        private static string NewestFresh(IEnumerable<string> candidates, DateTime threshold)
        {
            string best = null;
            DateTime bestTime = DateTime.MinValue;
            foreach (string candidate in candidates.Distinct(StringComparer.OrdinalIgnoreCase))
            {
                try
                {
                    var info = new FileInfo(candidate);
                    if (!info.Exists) continue;
                    if (!string.Equals(info.Name, ScriptFileName, StringComparison.OrdinalIgnoreCase)) continue;
                    DateTime written = info.LastWriteTimeUtc;
                    if (written < threshold) continue;
                    if (best == null || written > bestTime)
                    {
                        best = info.FullName;
                        bestTime = written;
                    }
                }
                catch (Exception) { /* an unreadable candidate is not this run's script */ }
            }
            return best;
        }

        private static void AddCandidate(List<string> candidates, string root, string relative)
        {
            try { candidates.Add(relative == null ? Path.GetFullPath(root) : Path.GetFullPath(Path.Combine(root, relative))); }
            catch (Exception) { /* not a usable path */ }
        }

        private static bool IsRooted(string path)
        {
            try { return Path.IsPathRooted(path); }
            catch (Exception) { return false; }
        }

        /// <summary>
        /// Paths the generator output names for the script. The SDK prints them with every backslash
        /// doubled; the doubling is undone here because path resolution only forgives it inside a path,
        /// not in the two backslashes that open a network path.
        /// </summary>
        internal static IEnumerable<string> ScriptPathsInOutput(string output)
        {
            if (string.IsNullOrEmpty(output)) yield break;
            using (var reader = new StringReader(output))
            {
                string line;
                while ((line = reader.ReadLine()) != null)
                {
                    int at = line.IndexOf(ScriptFileName, StringComparison.OrdinalIgnoreCase);
                    if (at < 0) continue;
                    string head = line.Substring(0, at + ScriptFileName.Length);
                    int start = head.LastIndexOfAny(new[] { ' ', '\t', '"', '\'' }) + 1;
                    yield return head.Substring(start).Replace(@"\\", @"\");
                }
            }
        }

        private static IEnumerable<string> ScanForScripts(string kbPath)
        {
            var found = new List<string>();
            if (string.IsNullOrWhiteSpace(kbPath)) return found;
            int visited = 0;
            try
            {
                foreach (string first in Directory.EnumerateDirectories(kbPath))
                {
                    if (++visited > DirectoryScanLimit) break;
                    AddIfExists(found, first);
                    try
                    {
                        foreach (string second in Directory.EnumerateDirectories(first))
                        {
                            if (++visited > DirectoryScanLimit) break;
                            AddIfExists(found, second);
                        }
                    }
                    catch (Exception) { /* a folder that cannot be listed holds no candidate */ }
                }
            }
            catch (Exception) { /* same for the root */ }
            return found;
        }

        private static void AddIfExists(List<string> found, string directory)
        {
            string path = Path.Combine(directory, ScriptFileName);
            if (File.Exists(path)) found.Add(path);
        }

        internal static JObject DescribeScript(string scriptPath)
        {
            byte[] bytes = File.ReadAllBytes(scriptPath);
            string text = Decode(bytes);
            var statements = CountStatements(text);
            bool truncated = text.Length > InlineTextLimit;
            return new JObject
            {
                ["path"] = scriptPath,
                ["bytes"] = bytes.LongLength,
                ["sha256"] = Sha256(bytes),
                ["lines"] = CountLines(text),
                ["statements"] = statements,
                ["text"] = truncated ? text.Substring(0, InlineTextLimit) : text,
                ["textTruncated"] = truncated
            };
        }

        /// <summary>How many statements of each kind the script holds, by the keyword that opens them.</summary>
        internal static JObject CountStatements(string scriptText)
        {
            var counts = new JObject();
            string text = scriptText ?? string.Empty;
            foreach (var kind in StatementKinds)
                counts[kind.Key] = kind.Value.Matches(text).Count;
            return counts;
        }

        private static int CountLines(string text)
        {
            if (string.IsNullOrEmpty(text)) return 0;
            int lines = 0;
            using (var reader = new StringReader(text))
                while (reader.ReadLine() != null) lines++;
            return lines;
        }

        internal static string Sha256(byte[] bytes)
        {
            using (var sha = SHA256.Create())
            {
                var hex = new StringBuilder(64);
                foreach (byte b in sha.ComputeHash(bytes)) hex.Append(b.ToString("x2", CultureInfo.InvariantCulture));
                return hex.ToString();
            }
        }

        // GeneXus writes these files in UTF-8 or in the machine's ANSI code page, without saying which.
        internal static string Decode(byte[] bytes)
        {
            if (bytes == null || bytes.Length == 0) return string.Empty;
            if (bytes.Length >= 3 && bytes[0] == 0xEF && bytes[1] == 0xBB && bytes[2] == 0xBF)
                return new UTF8Encoding(false).GetString(bytes, 3, bytes.Length - 3);
            if (bytes.Length >= 2 && bytes[0] == 0xFF && bytes[1] == 0xFE)
                return Encoding.Unicode.GetString(bytes, 2, bytes.Length - 2);
            try { return new UTF8Encoding(false, true).GetString(bytes); }
            catch (DecoderFallbackException) { return Encoding.Default.GetString(bytes); }
        }

        // ---- the per-table impact ---------------------------------------------------------------------

        /// <summary>
        /// The impact analysis of this run, one entry per table: the files the specifier writes for the
        /// IDE's Impact Analysis Report (&lt;KB&gt;\&lt;user&gt;\MDL&lt;model&gt;\GEN&lt;generator&gt;\&lt;Table&gt;Conversion.xml).
        /// </summary>
        internal static List<ReorgScriptTable> ReadFreshTables(string kbPath, DateTime runStartedUtc)
        {
            var tables = new List<ReorgScriptTable>();
            if (string.IsNullOrWhiteSpace(kbPath)) return tables;
            DateTime threshold = runStartedUtc - FreshnessTolerance;
            int read = 0;
            try
            {
                foreach (string userDirectory in Directory.EnumerateDirectories(kbPath))
                {
                    foreach (string modelDirectory in SafeDirectories(userDirectory, "MDL*"))
                    {
                        foreach (string generatorDirectory in SafeDirectories(modelDirectory, "GEN*"))
                        {
                            foreach (string file in SafeFiles(generatorDirectory, "*Conversion.xml"))
                            {
                                if (++read > ConversionFileLimit) return Sorted(tables);
                                try
                                {
                                    if (File.GetLastWriteTimeUtc(file) < threshold) continue;
                                    ReorgScriptTable table = ParseConversion(Decode(File.ReadAllBytes(file)));
                                    if (table != null) tables.Add(table);
                                }
                                catch (Exception) { /* a file that cannot be read adds nothing */ }
                            }
                        }
                    }
                }
            }
            catch (Exception) { /* the folder could not be listed: no per-table detail */ }
            return Sorted(tables);
        }

        private static List<ReorgScriptTable> Sorted(List<ReorgScriptTable> tables)
            => tables.OrderBy(t => t.Table ?? string.Empty, StringComparer.OrdinalIgnoreCase).ToList();

        private static IEnumerable<string> SafeDirectories(string parent, string pattern)
        {
            try { return Directory.GetDirectories(parent, pattern); }
            catch (Exception) { return new string[0]; }
        }

        private static IEnumerable<string> SafeFiles(string parent, string pattern)
        {
            try { return Directory.GetFiles(parent, pattern); }
            catch (Exception) { return new string[0]; }
        }

        /// <summary>One impact file. Null when the text is not a table's reorganization specification.</summary>
        internal static ReorgScriptTable ParseConversion(string xml)
        {
            if (string.IsNullOrWhiteSpace(xml)) return null;
            XElement root;
            try { root = XDocument.Parse(xml.Trim()).Root; }
            catch (Exception) { return null; }
            if (root == null || !string.Equals(root.Name.LocalName, "ReorgSpec", StringComparison.Ordinal)) return null;

            string name = Text(root.Element("Table")?.Element("TableName"));
            if (string.IsNullOrEmpty(name)) return null;

            var table = new ReorgScriptTable
            {
                Table = name,
                Code = Text(root.Element("ReorgCode")),
                Message = Text(root.Element("ReorgMsg"))
            };
            string needsProgram = Text(root.Element("NeedReorganizationProgram"));
            if (bool.TryParse(needsProgram, out bool parsed)) table.NeedsConversionProgram = parsed;
            XElement statements = root.Element("Statements");
            if (statements != null)
                table.Statements.AddRange(statements.Elements("Statement").Select(s => (s.Value ?? string.Empty).Trim()).Where(s => s.Length > 0));
            table.Warnings.AddRange(Messages(root.Element("Warnings")));
            table.Errors.AddRange(Messages(root.Element("Errors")));
            return table;
        }

        private static string Text(XElement element)
        {
            string value = element?.Value;
            return string.IsNullOrWhiteSpace(value) ? null : value.Trim();
        }

        private static IEnumerable<string> Messages(XElement container)
        {
            if (container == null) yield break;
            if (container.HasElements)
            {
                foreach (XElement child in container.Elements())
                {
                    string value = OneLine(child.Value);
                    if (value.Length > 0) yield return value;
                }
                yield break;
            }
            string own = OneLine(container.Value);
            if (own.Length > 0) yield return own;
        }

        private static string OneLine(string value)
            => Regex.Replace(value ?? string.Empty, @"\s+", " ").Trim();

        /// <summary>The bounded, inline view of the impact: one short line per table, then what the
        /// specifier said about individual tables (errors first).</summary>
        private static void AttachTables(JObject report, List<ReorgScriptTable> tables)
        {
            var listed = new JArray();
            foreach (ReorgScriptTable table in tables.Take(InlineTableLimit))
            {
                listed.Add(new JObject
                {
                    ["table"] = table.Table,
                    ["code"] = table.Code,
                    ["message"] = Shortened(table.Message, InlineTableMessageLength),
                    ["needsConversionProgram"] = table.NeedsConversionProgram,
                    ["statementCount"] = table.Statements.Count,
                    ["warningCount"] = table.Warnings.Count,
                    ["errorCount"] = table.Errors.Count
                });
            }
            report["tables"] = listed;
            report["tablesTotal"] = tables.Count;
            report["tablesTruncated"] = tables.Count > listed.Count;

            // A table the SDK converts through a program (not plain DDL) is the part of a reorganization
            // a script reader most needs to know about: name them even when the list above is cut.
            List<string> converted = tables.Where(t => t.NeedsConversionProgram == true).Select(t => t.Table).ToList();
            report["conversionProgramTables"] = new JArray(converted.Take(InlineNameLimit));
            report["conversionProgramTablesTotal"] = converted.Count;

            var messages = new JArray();
            int total = 0;
            foreach (string severity in new[] { "error", "warning" })
            {
                foreach (ReorgScriptTable table in tables)
                {
                    foreach (string text in severity == "error" ? table.Errors : table.Warnings)
                    {
                        total++;
                        if (messages.Count >= InlineMessageLimit) continue;
                        messages.Add(new JObject
                        {
                            ["table"] = table.Table,
                            ["severity"] = severity,
                            ["message"] = Shortened(text, InlineMessageLength)
                        });
                    }
                }
            }
            report["tableMessages"] = messages;
            report["tableMessagesTotal"] = total;
            report["tableMessagesTruncated"] = total > messages.Count;
        }

        private static string Shortened(string text, int limit)
            => text != null && text.Length > limit ? text.Substring(0, limit) : text;

        /// <summary>One table as the exported impact report carries it: nothing is cut.</summary>
        private static JObject DescribeTableInFull(ReorgScriptTable table)
        {
            return new JObject
            {
                ["table"] = table.Table,
                ["code"] = table.Code,
                ["message"] = table.Message,
                ["needsConversionProgram"] = table.NeedsConversionProgram,
                ["statements"] = new JArray(table.Statements),
                ["warnings"] = new JArray(table.Warnings),
                ["errors"] = new JArray(table.Errors)
            };
        }

        // ---- the export -------------------------------------------------------------------------------

        /// <summary>
        /// Write the complete impact report to the export folder and, when a script exists, its copy
        /// next to it, byte for byte. Existing files are never overwritten, and a copy that is not the
        /// script <paramref name="script"/> describes is not left behind.
        /// </summary>
        internal static JObject Export(
            string scriptPath, JObject script, JObject report, List<ReorgScriptTable> tables, ReorgScriptEvaluation run)
        {
            string directory = run.Request.OutputDirectory;
            Directory.CreateDirectory(directory);

            string kbName = string.IsNullOrWhiteSpace(run.KbPath) ? null : Path.GetFileName(TrimSeparators(run.KbPath));
            string stem = FileNamePart(kbName, "kb") + "_" + FileNamePart(run.Environment, "environment") + "_"
                + run.NowLocal.ToString("yyyyMMdd-HHmmss", CultureInfo.InvariantCulture);
            string scriptCopy = null;
            string impactPath = null;
            for (int attempt = 1; attempt <= 100; attempt++)
            {
                string unique = attempt == 1 ? stem : stem + "-" + attempt.ToString(CultureInfo.InvariantCulture);
                string scriptCandidate = Path.Combine(directory, unique + "_reorganization.sql");
                string impactCandidate = Path.Combine(directory, unique + "_impact.json");
                if (File.Exists(scriptCandidate) || File.Exists(impactCandidate)) continue;
                scriptCopy = scriptCandidate;
                impactPath = impactCandidate;
                break;
            }
            if (impactPath == null)
                throw new IOException("no free file name was found for this export in '" + directory + "'.");

            JToken scriptEntry = JValue.CreateNull();
            if (scriptPath == null)
            {
                scriptCopy = null;
            }
            else
            {
                File.Copy(scriptPath, scriptCopy, overwrite: false);
                string copiedHash = Sha256(File.ReadAllBytes(scriptCopy));
                if (!string.Equals(copiedHash, script["sha256"]?.ToString(), StringComparison.Ordinal))
                {
                    // The script was rewritten between its description and the copy. This call created the
                    // copy (File.Copy never overwrites), so it is this call's to remove: a file that is not
                    // the reported script must not stay where it could pass for it.
                    bool removed = TryDelete(scriptCopy);
                    throw new IOException("the exported copy does not match the generated script, which changed while it was being copied; "
                        + (removed
                            ? "the copy was removed."
                            : "the copy at '" + scriptCopy + "' could not be removed and must not be used."));
                }
                scriptEntry = new JObject
                {
                    ["file"] = Path.GetFileName(scriptCopy),
                    ["bytes"] = script["bytes"],
                    ["sha256"] = script["sha256"],
                    ["lines"] = script["lines"],
                    ["statements"] = script["statements"],
                    ["generatedAtUtc"] = File.GetLastWriteTimeUtc(scriptPath).ToString("o", CultureInfo.InvariantCulture)
                };
            }

            var impact = new JObject
            {
                ["knowledgeBase"] = kbName,
                ["environment"] = run.Environment,
                ["analysedAtUtc"] = run.RunStartedUtc.ToString("o", CultureInfo.InvariantCulture),
                ["reorganizationExecuted"] = false,
                ["reorganizationPending"] = report["reorganizationPending"],
                ["stoppedBy"] = report["stoppedBy"],
                ["programCompiled"] = report["programCompiled"],
                ["script"] = scriptEntry,
                ["tables"] = new JArray(tables.Select(DescribeTableInFull))
            };
            File.WriteAllText(impactPath, impact.ToString(Formatting.Indented) + Environment.NewLine, new UTF8Encoding(false));

            return new JObject
            {
                ["directory"] = directory,
                ["script"] = scriptCopy == null ? JValue.CreateNull() : (JToken)scriptCopy,
                ["impact"] = impactPath
            };
        }

        private static bool TryDelete(string path)
        {
            try
            {
                File.Delete(path);
                return !File.Exists(path);
            }
            catch (Exception) { return false; }
        }

        internal static string FileNamePart(string value, string fallback)
        {
            if (string.IsNullOrWhiteSpace(value)) return fallback;
            char[] invalid = Path.GetInvalidFileNameChars();
            var cleaned = new StringBuilder(value.Length);
            foreach (char c in value.Trim())
                cleaned.Append(Array.IndexOf(invalid, c) >= 0 || char.IsWhiteSpace(c) ? '-' : c);
            string result = cleaned.ToString().Trim('-', '.');
            if (result.Length > 60) result = result.Substring(0, 60);
            return result.Length == 0 ? fallback : result;
        }
    }
}
