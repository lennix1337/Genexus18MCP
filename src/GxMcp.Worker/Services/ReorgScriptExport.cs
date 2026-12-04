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
    // (markers the project prints, the SDK's own section lines, the script on disk, the per-table impact
    // files), never from the exit code alone.

    /// <summary>What the caller asked for besides the script itself.</summary>
    public sealed class ReorgScriptRequest
    {
        /// <summary>Folder outside the Knowledge Base that receives a copy of the script and the impact
        /// report. Null when no export was requested.</summary>
        public string OutputDirectory { get; set; }

        /// <summary>The environment the caller named, when it named one. The run answers for the
        /// environment that is active in the Knowledge Base; the name is checked against the one the
        /// run really analysed.</summary>
        public string Environment { get; set; }
    }

    internal static class ReorgScriptCodes
    {
        public const string TargetNotSupported = "TargetNotSupported";
        public const string NotSupported = "ReorgScriptNotSupported";
        public const string EnvironmentNotSupported = "ReorgScriptEnvironmentNotSupported";
        public const string OutputInvalid = "ReorgScriptOutputInvalid";
        public const string DeployToCloud = "ReorgScriptDeployToCloud";
        public const string GeneratorNotSupported = "ReorgScriptGeneratorNotSupported";
        public const string Busy = "ReorgScriptBusy";
        public const string NotStarted = "ReorgScriptNotStarted";
        public const string Interrupted = "ReorgScriptInterrupted";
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

    /// <summary>The impact files a run wrote, and how much of them could be read.</summary>
    internal sealed class ReorgScriptImpact
    {
        public List<ReorgScriptTable> Tables { get; set; } = new List<ReorgScriptTable>();
        /// <summary>Impact files this run wrote, readable or not.</summary>
        public int Files { get; set; }
        /// <summary>Of those, the ones that could not be read as a table's specification.</summary>
        public int Unreadable { get; set; }
        /// <summary>More files than the reader takes were written; the rest was not read.</summary>
        public bool LimitReached { get; set; }
        /// <summary>How many files the reader takes.</summary>
        public int FileLimit { get; set; } = ReorgScriptExport.ImpactFileLimit;
        /// <summary>Part of the Knowledge Base folder could not be listed.</summary>
        public bool ListingFailed { get; set; }

        public bool Incomplete => Unreadable > 0 || LimitReached || ListingFailed;
    }

    /// <summary>
    /// The candidate files (scripts and impact files) as they were right before the run started. A file
    /// that is still exactly as recorded here was not written by the run, however recent it is: that is
    /// what keeps the leftovers of an analysis that ended a moment earlier out of this run's report.
    /// </summary>
    internal sealed class ReorgScriptBaseline
    {
        private readonly Dictionary<string, long> _writtenTicks = new Dictionary<string, long>(StringComparer.OrdinalIgnoreCase);

        internal int Count => _writtenTicks.Count;

        internal void Record(string path)
        {
            try
            {
                var info = new FileInfo(path);
                if (info.Exists) _writtenTicks[info.FullName] = info.LastWriteTimeUtc.Ticks;
            }
            catch (Exception) { /* a file that cannot be read now is judged by its time later */ }
        }

        internal bool Knows(string fullPath) => _writtenTicks.ContainsKey(fullPath);

        internal bool Unchanged(string fullPath, DateTime writtenUtc)
            => _writtenTicks.TryGetValue(fullPath, out long ticks) && ticks == writtenUtc.Ticks;
    }

    /// <summary>Everything the verdict is derived from. Nothing here is read from the task status.</summary>
    internal sealed class ReorgScriptEvaluation
    {
        public string Output { get; set; }
        public int? ExitCode { get; set; }
        /// <summary>The run was stopped by the build timeout or by a watchdog.</summary>
        public bool TimedOut { get; set; }
        public string KbPath { get; set; }
        /// <summary>The active environment as this Worker sees it. The report names the one the run
        /// itself printed; this one only stands in when the run ended before printing it.</summary>
        public string Environment { get; set; }
        public string GeneratorOutputPath { get; set; }
        public DateTime RunStartedUtc { get; set; }
        public DateTime NowLocal { get; set; }
        public ReorgScriptRequest Request { get; set; }
        /// <summary>The candidate files as they were before the run, or null when no snapshot was taken.</summary>
        public ReorgScriptBaseline Baseline { get; set; }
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
        internal const string EnvironmentProperty = "GxMcpReorgScriptEnvironment";
        internal const string DeployToCloudProperty = "GxMcpReorgScriptDeployToCloud";
        internal const string GeneratorProperty = "GxMcpReorgScriptGenerator";
        internal const string GeneratorDeployToCloudProperty = "GxMcpReorgScriptGeneratorDeployToCloud";

        // What the report carries inline is bounded, so the answer stays readable whatever the size of the
        // reorganization; the files (the script, and the impact report of an export) are always complete.
        internal const int InlineTextLimit = 8000;
        internal const int InlineTableLimit = 50;
        internal const int InlineTableMessageLength = 200;
        internal const int InlineMessageLimit = 20;
        internal const int InlineMessageLength = 300;
        internal const int InlineNameLimit = 50;
        internal const int InlineOutputErrorLimit = 10;
        internal const int ImpactFileLimit = 5000;
        private const int DirectoryScanLimit = 5000;
        private const int BaselineFileLimit = 50000;
        private const int PathCandidatesPerLine = 6;
        private const int ExportNameAttempts = 100;

        // A file the run wrote can carry a timestamp slightly older than the instant the run started on a
        // volume with coarse timestamps; anything older than this is a leftover of an earlier run. A file
        // the snapshot taken before the run knows is judged by that snapshot instead.
        internal static readonly TimeSpan FreshnessTolerance = TimeSpan.FromSeconds(2);

        private const RegexOptions LineOptions =
            RegexOptions.Multiline | RegexOptions.IgnoreCase | RegexOptions.CultureInvariant;

        private static readonly Regex RxRefusedDeployToCloud = new Regex(
            @"error\s*:\s*" + @"\[GXMCP-REORG-SCRIPT\] refused=deploy-to-cloud\b", LineOptions);
        private static readonly Regex RxRefusedVersion = new Regex(
            @"error\s*:\s*" + @"\[GXMCP-REORG-SCRIPT\] refused=unsupported-version\b", LineOptions);
        private static readonly Regex RxRefusedGenerator = new Regex(
            @"error\s*:\s*" + @"\[GXMCP-REORG-SCRIPT\] refused=reorganization-generator\b", LineOptions);
        private static readonly Regex RxRefusedEnvironment = new Regex(
            @"error\s*:\s*" + @"\[GXMCP-REORG-SCRIPT\] refused=environment\b", LineOptions);
        // A name that can be written into the project as it is: nothing in it means anything to XML or MSBuild.
        private static readonly Regex RxPlainName = new Regex(@"^[\w.\-]+$", RegexOptions.CultureInvariant);
        private static readonly Regex RxEnvironment = new Regex(
            @"^[ \t]*\[GXMCP-REORG-SCRIPT\] environment=(?<value>[^\r\n]*?)[ \t]*\r?$", LineOptions);
        private static readonly Regex RxGenerator = new Regex(
            @"^[ \t]*\[GXMCP-REORG-SCRIPT\] reorganization-generator=(?<value>[^\r\n]*?)[ \t]*\r?$", LineOptions);
        private static readonly Regex RxStarted = new Regex(
            @"^\s*\[GXMCP-REORG-SCRIPT\] phase=reorganize-start\s*$", LineOptions);
        private static readonly Regex RxTaskSucceeded = new Regex(
            @"^\s*\[GXMCP-REORG-SCRIPT\] phase=reorganize-succeeded\s*$", LineOptions);
        // The SDK opens this output section only when the Reorganize task really ran against an open KB;
        // the name before ":-:" is the section's invariant key, not its localized title.
        private static readonly Regex RxReorganizeSection = new Regex(
            @"^\s*>SReorganize Task(?::-:|\s*$)", LineOptions);
        // The task closes its section in a finally block, with 1 or 0 for how it ended: the line is there
        // whenever the task returned, and missing when the process was stopped while it still worked.
        private static readonly Regex RxReorganizeEnded = new Regex(
            @"^\s*>E[01]Reorganize Task(?::-:|\s*$)", LineOptions);
        // The result line the SDK prints when FailIfReorg stops it. It is only reached after the
        // reorganization programs compiled.
        private static readonly Regex RxFailIfReorgStop = new Regex(@"^\s*>R.*\bFailIfReorg\b", LineOptions);
        // Any error line of the SDK's output protocol.
        private static readonly Regex RxOutputError = new Regex(@"^[ \t]*>R(?<text>[^\r\n]+?)[ \t]*\r?$", LineOptions);

        private static readonly char[] PathBoundaries = { ' ', '\t', '"', '\'' };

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
        /// deploy or database-install task belongs here. Everything before it only reads.
        /// </summary>
        internal static void AppendProjectTasks(StringBuilder sb, bool evolution3, string expectedEnvironment = null)
        {
            if (evolution3)
            {
                // The Evolution 3 Reorganize task has no FailIfReorg: nothing would keep it from running
                // the reorganization, so the task is never emitted for it.
                sb.AppendLine("    <Error Text=\"" + Marker + " refused=unsupported-version\" />");
                return;
            }
            // The run answers for the environment MSBuild finds active in the Knowledge Base it opened,
            // which need not be the one this Worker's session has active: the project says which it is.
            sb.AppendLine("    <GetActiveEnvironment>");
            sb.AppendLine("      <Output TaskParameter=\"EnvironmentName\" PropertyName=\"" + EnvironmentProperty + "\" />");
            sb.AppendLine("    </GetActiveEnvironment>");
            sb.AppendLine("    <Message Importance=\"High\" Text=\"" + Marker + " environment=$(" + EnvironmentProperty + ")\" />");
            // A caller that named an environment is answered for that one only: stop before any work when
            // another one is active. (MSBuild compares the two texts without regard to case.) A name that
            // cannot be written here as it is gets the same check after the run, in Evaluate.
            string expected = (expectedEnvironment ?? string.Empty).Trim();
            if (RxPlainName.IsMatch(expected))
                sb.AppendLine("    <Error Condition=\"'$(" + EnvironmentProperty + ")' != '" + expected + "'\" Text=\"" + Marker + " refused=environment\" />");
            // With Deploy to cloud the SDK asks the cloud service for the target database before the
            // analysis. Read the property through the SDK's own task and go on only when it says No; a
            // value that cannot be read stops the project at the read.
            sb.AppendLine("    <GetGeneratorProperty Name=\"DEPLOY_CLOUD\">");
            sb.AppendLine("      <Output TaskParameter=\"PropertyValue\" PropertyName=\"" + DeployToCloudProperty + "\" />");
            sb.AppendLine("    </GetGeneratorProperty>");
            sb.AppendLine("    <Error Condition=\"'$(" + DeployToCloudProperty + ")' != 'No'\" Text=\"" + Marker + " refused=deploy-to-cloud\" />");
            // The reorganization is run by the generator the environment names for it, which need not be
            // the default one, and not every generator stops at FailIfReorg: the RPG and COBOL ones run
            // the reorganization whatever the flags say. Every generator that declares Deploy to cloud
            // (C#, .NET, Java, Ruby) does stop, so the run goes on only when that generator has the
            // property, set to No. An empty name would make the SDK's task read the default generator
            // instead, so it is refused before the read.
            sb.AppendLine("    <GetEnvironmentProperty Name=\"ReorgEnvironment\" ContinueOnError=\"true\">");
            sb.AppendLine("      <Output TaskParameter=\"PropertyValue\" PropertyName=\"" + GeneratorProperty + "\" />");
            sb.AppendLine("    </GetEnvironmentProperty>");
            sb.AppendLine("    <Message Importance=\"High\" Text=\"" + Marker + " reorganization-generator=$(" + GeneratorProperty + ")\" />");
            sb.AppendLine("    <Error Condition=\"'$(" + GeneratorProperty + ")' == ''\" Text=\"" + Marker + " refused=reorganization-generator\" />");
            sb.AppendLine("    <GetGeneratorProperty Generator=\"$(" + GeneratorProperty + ")\" Name=\"DEPLOY_CLOUD\" ContinueOnError=\"true\">");
            sb.AppendLine("      <Output TaskParameter=\"PropertyValue\" PropertyName=\"" + GeneratorDeployToCloudProperty + "\" />");
            sb.AppendLine("    </GetGeneratorProperty>");
            sb.AppendLine("    <Error Condition=\"'$(" + GeneratorDeployToCloudProperty + ")' == ''\" Text=\"" + Marker + " refused=reorganization-generator\" />");
            sb.AppendLine("    <Error Condition=\"'$(" + GeneratorDeployToCloudProperty + ")' != 'No'\" Text=\"" + Marker + " refused=deploy-to-cloud\" />");
            sb.AppendLine("    <Message Importance=\"High\" Text=\"" + Marker + " phase=reorganize-start\" />");
            sb.AppendLine("    <Reorganize FailIfReorg=\"true\" DoNotExecuteReorg=\"true\" Output=\"IDE\" />");
            sb.AppendLine("    <Message Importance=\"High\" Text=\"" + Marker + " phase=reorganize-succeeded\" />");
        }

        /// <summary>What a run would do, for dryRun. Nothing is read or written to produce it.
        /// <paramref name="environment"/> is the one the request names, if it names one.</summary>
        internal static JObject DescribePlan(string outputDirectory, string environment = null)
        {
            return new JObject
            {
                ["status"] = "Planned",
                ["reorganizationExecuted"] = false,
                ["outputDir"] = outputDirectory == null ? JValue.CreateNull() : (JToken)outputDirectory,
                ["environment"] = environment == null ? JValue.CreateNull() : (JToken)environment,
                ["steps"] = new JArray(
                    "Open the Knowledge Base in a separate MSBuild process and read which environment is active in it."
                        + (environment == null ? string.Empty : " This request names '" + environment + "': the run is refused when another one is active."),
                    "Read Deploy to cloud of the environment's default generator and of the generator that runs its reorganization, and stop unless both say No (a generator without that property is not known to stop before executing).",
                    "Run the SDK's Reorganize task with FailIfReorg and DoNotExecuteReorg: impact analysis, then generation and compilation of the reorganization programs and their script. The reorganization itself is not run.",
                    outputDirectory == null
                        ? "Report the script and the per-table impact (no export requested)."
                        : "Copy the script and write the impact report to the export folder, which is created then."),
                ["effects"] = "Writes the impact files and the generated reorganization programs in the environment's folder, as a build that stops at the reorganization does. The database is not touched and the reorganization stays pending. When nothing needs reorganizing, the environment's copy of the model is refreshed as at the start of a build."
            };
        }

        /// <summary>What keeps two requests that differ in the export folder, or in the environment they
        /// name, from being coalesced.</summary>
        internal static string AdmissionVariant(ReorgScriptRequest request)
            => request == null
                ? null
                : "reorg_script:" + (request.OutputDirectory ?? string.Empty).ToLowerInvariant()
                  + "|" + (request.Environment ?? string.Empty).Trim().ToLowerInvariant();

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
            // The extended-length spelling names the same folder as the plain one, and is compared as the
            // plain one. Any other device path is not a folder path this action takes.
            if (trimmed.StartsWith(@"\\?\UNC\", StringComparison.OrdinalIgnoreCase)) trimmed = @"\\" + trimmed.Substring(8);
            else if (trimmed.StartsWith(@"\\?\", StringComparison.Ordinal)) trimmed = trimmed.Substring(4);
            else if (trimmed.StartsWith(@"\\.\", StringComparison.Ordinal)) return null;
            bool drivePath = trimmed.Length >= 3 && char.IsLetter(trimmed[0]) && trimmed[1] == ':'
                && (trimmed[2] == '\\' || trimmed[2] == '/');
            bool uncPath = trimmed.StartsWith(@"\\", StringComparison.Ordinal) && trimmed.Length > 2
                && trimmed[2] != '?' && trimmed[2] != '.';
            if (!drivePath && !uncPath) return null;
            try
            {
                string full = Path.GetFullPath(trimmed);
                // One folder, one spelling: a separator at the end is dropped, unless it is the root's own (D:\).
                string withoutSeparators = TrimSeparators(full);
                string root = Path.GetPathRoot(full);
                return root != null && withoutSeparators.Length < root.Length ? full : withoutSeparators;
            }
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
        /// in the Knowledge Base folder; writes only the export, and only when one was requested and the
        /// run ended with a verdict.
        /// </summary>
        internal static ReorgScriptOutcome Evaluate(ReorgScriptEvaluation run)
        {
            string output = run?.Output ?? string.Empty;
            // The environment the report names is the one the run itself found active in the Knowledge
            // Base it opened. The Worker's own view only stands in for a run that ended before saying it.
            string analysed = MarkerValue(RxEnvironment, output);
            string environment = analysed ?? (string.IsNullOrWhiteSpace(run?.Environment) ? null : run.Environment.Trim());
            var report = new JObject
            {
                ["status"] = ReorgScriptStatus.Failed,
                // Reorganize ran with DoNotExecuteReorg, or it never ran: either way no reorganization program was run.
                ["reorganizationExecuted"] = false,
                ["reorganizationPending"] = JValue.CreateNull(),
                ["environment"] = environment == null ? JValue.CreateNull() : (JToken)environment,
                ["msBuildExitCode"] = run?.ExitCode
            };
            if (run == null)
                return Finish(report, ReorgScriptStatus.Failed, ReorgScriptCodes.NotStarted, "The reorganization script task did not run.", null);

            string generator = MarkerValue(RxGenerator, output);
            if (generator != null) report["reorganizationGenerator"] = generator;

            if (run.TimedOut)
            {
                List<string> stopErrors = AttachOutputErrors(report, output);
                return Finish(report, ReorgScriptStatus.Failed, ReorgScriptCodes.TimedOut,
                    "The task was ended by the build timeout or by a watchdog (the task's error says which) before the run gave a verdict, so no script is reported from this run." + Quoted(stopErrors),
                    "If this Knowledge Base needs longer, raise GXMCP_BUILD_TIMEOUT_SEC (or GXMCP_BUILD_NOPROGRESS_SEC when the task was ended for making no progress), then run reorg_script again.");
            }
            if (RxRefusedVersion.IsMatch(output))
            {
                return Finish(report, ReorgScriptStatus.Refused, ReorgScriptCodes.NotSupported,
                    "reorg_script is not available on this GeneXus version: its Reorganize task cannot be kept from running the reorganization.",
                    "Use genexus_db action=reorg_preview for a read-only verdict on this version.");
            }
            if (RxRefusedEnvironment.IsMatch(output))
                return RefuseEnvironment(report, analysed, run.Request?.Environment, analysisRan: false);
            if (RxRefusedGenerator.IsMatch(output))
            {
                AttachOutputErrors(report, output);
                return Finish(report, ReorgScriptStatus.Refused, ReorgScriptCodes.GeneratorNotSupported,
                    generator == null
                        ? "The generator that runs the reorganization of the active environment could not be identified, so nothing shows that it would stop before executing the reorganization."
                        : "The reorganization of the active environment is run by generator '" + generator + "', and its Deploy to cloud property could not be read. The generators that declare that property (C#, .NET, Java, Ruby) stop at FailIfReorg; others, such as RPG and COBOL, run the reorganization whatever the flags say, so the task is not started for a generator without it.",
                    "Use genexus_db action=reorg_preview for a read-only verdict on this environment.");
            }
            if (RxRefusedDeployToCloud.IsMatch(output))
            {
                return Finish(report, ReorgScriptStatus.Refused, ReorgScriptCodes.DeployToCloud,
                    "The active environment has Deploy to cloud enabled, in its default generator or in the one that runs its reorganization (or the value could not be confirmed as No). With it the SDK contacts the cloud service for the target database before analysing the impact, so the script is not generated.",
                    "Set the generator's Deploy to cloud property to No for this environment (a Trial installation forces Yes), then run reorg_script again.");
            }
            if (!RxStarted.IsMatch(output))
            {
                List<string> startErrors = AttachOutputErrors(report, output);
                return Finish(report, ReorgScriptStatus.Failed, ReorgScriptCodes.NotStarted,
                    "The run ended before the impact analysis started: the Knowledge Base could not be opened by MSBuild, or a property of its active environment could not be read." + Quoted(startErrors),
                    "Read the build output (fullLogPath) for the failing step; genexus_doctor checks the installation.");
            }

            // A caller that named an environment gets an answer only for that one. The project already stops
            // before the analysis for a name it could carry; this is the same rule for any other name.
            string expected = run.Request?.Environment;
            if (!string.IsNullOrWhiteSpace(expected) && analysed != null
                && !string.Equals(expected.Trim(), analysed, StringComparison.OrdinalIgnoreCase))
            {
                return RefuseEnvironment(report, analysed, expected, analysisRan: true);
            }
            string sessionNote = string.Empty;
            if (analysed != null && !string.IsNullOrWhiteSpace(run.Environment)
                && !string.Equals(run.Environment.Trim(), analysed, StringComparison.OrdinalIgnoreCase))
            {
                report["sessionEnvironment"] = run.Environment.Trim();
                sessionNote = " The analysis ran for '" + analysed + "', the environment active in the Knowledge Base on disk; this session still has '" + run.Environment.Trim() + "' active.";
            }

            bool taskSucceeded = RxTaskSucceeded.IsMatch(output);
            if (!taskSucceeded && !RxReorganizeEnded.IsMatch(output))
            {
                List<string> stopErrors = AttachOutputErrors(report, output);
                return Finish(report, ReorgScriptStatus.Failed, ReorgScriptCodes.Interrupted,
                    "The run ended while the Reorganize task was still working: MSBuild exited, or was stopped, before the task returned. Nothing it left behind is reported as this run's script." + Quoted(stopErrors),
                    "Read the build output (fullLogPath) and run reorg_script again. Another impact analysis of the same Knowledge Base at the same time (the IDE's, for instance) makes the run end this way.");
            }

            ReorgScriptImpact impact = ReadImpact(run.KbPath, run.RunStartedUtc, run.Baseline);
            List<ReorgScriptTable> tables = impact.Tables;
            AttachTables(report, impact);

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
                if (impact.Files == 0)
                {
                    if (impact.ListingFailed)
                    {
                        return Finish(report, ReorgScriptStatus.Failed, ReorgScriptCodes.Unverified,
                            "The Reorganize task asked for no reorganization, but the folders that hold the impact files could not be listed, so whether the analysis listed any table is not known.",
                            "Check that this process can read the Knowledge Base folder, then run reorg_script again.");
                    }
                    return Deliver(report, ReorgScriptStatus.NoReorganizationNeeded,
                        "The impact analysis found nothing to reorganize: the Knowledge Base matches the schema GeneXus has on record for this environment (the database itself is not read). As at the start of any build, the environment's copy of the model was refreshed." + sessionNote,
                        null, null, null, tables, run);
                }

                // The analysis did write impact files, yet GeneXus generated no reorganization for them.
                // Say so instead of "nothing to reorganize", and keep what the analysis listed.
                return Deliver(report, ReorgScriptStatus.ImpactWithoutReorganization,
                    "The impact analysis listed " + impact.Files.ToString(CultureInfo.InvariantCulture)
                        + " table(s), but its result asked for no reorganization program, so GeneXus generated none and there is no script. As at the start of any build, GeneXus took the change as applied and refreshed the environment's copy of the model."
                        + DescribeIncomplete(impact) + sessionNote,
                    "Read tables and tableMessages. The statements the analysis listed for each table are in the exported impact report (outputDir) and in the impact files GeneXus keeps in the Knowledge Base folder.",
                    null, null, tables, run);
            }

            string scriptPath = FindFreshScript(output, run.KbPath, run.GeneratorOutputPath, run.RunStartedUtc, run.Baseline);
            if (scriptPath == null)
            {
                List<string> analysisErrors = AttachOutputErrors(report, output);
                return Finish(report, ReorgScriptStatus.Failed, ReorgScriptCodes.NotGenerated,
                    "The impact analysis ended without generating a reorganization script." + DescribeTableErrors(tables) + Quoted(analysisErrors),
                    "Read the errors and the build output (fullLogPath); an impact the specifier rejects has to be fixed in the Knowledge Base before a script exists.");
            }

            bool stoppedByFailIfReorg = RxFailIfReorgStop.IsMatch(output);
            report["reorganizationPending"] = true;
            report["stoppedBy"] = stoppedByFailIfReorg ? "FailIfReorg" : JValue.CreateNull();
            // FailIfReorg is only reached after the reorganization programs compiled.
            report["programCompiled"] = stoppedByFailIfReorg ? true : JValue.CreateNull();
            // The errors of a clean stop are the stop itself; any other ending is explained by them.
            if (!stoppedByFailIfReorg) AttachOutputErrors(report, output);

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
                : "The reorganization script was generated, but the run ended before the reorganization programs were confirmed to compile (see outputErrors and the task's errors). The reorganization is still pending; nothing was applied to the database.";
            return Deliver(report, ReorgScriptStatus.ScriptGenerated, message + DescribeIncomplete(impact) + sessionNote, null, scriptPath, script, tables, run);
        }

        private static ReorgScriptOutcome RefuseEnvironment(JObject report, string analysed, string expected, bool analysisRan)
        {
            string asked = (expected ?? string.Empty).Trim();
            string active = analysed == null ? "another environment" : "'" + analysed + "'";
            return Finish(report, ReorgScriptStatus.Refused, ReorgScriptCodes.EnvironmentNotSupported,
                "The Knowledge Base on disk has " + active + " as its active environment, not '" + asked
                    + "', and reorg_script answers for the active environment only"
                    + (analysisRan
                        ? ": the analysis ran for " + active + ", and its result is not handed over as the answer for '" + asked + "'."
                        : ", so nothing was analysed."),
                "Make '" + asked + "' the active environment (genexus_kb action=set_environment, or the IDE) and run reorg_script again, or leave environment out to get the script of the active one.");
        }

        /// <summary>End a run that has a verdict: export when asked to, then report.</summary>
        private static ReorgScriptOutcome Deliver(
            JObject report, string status, string message, string hint,
            string scriptPath, JObject script, List<ReorgScriptTable> tables, ReorgScriptEvaluation run)
        {
            string directory = run.Request?.OutputDirectory;
            if (!string.IsNullOrWhiteSpace(directory))
            {
                try
                {
                    report["export"] = Export(scriptPath, script, report, tables, run);
                }
                catch (Exception ex)
                {
                    report["export"] = new JObject { ["directory"] = directory, ["error"] = ex.Message };
                    return scriptPath != null
                        ? Finish(report, status, ReorgScriptCodes.ExportFailed,
                            "The reorganization script was generated at '" + scriptPath + "' but could not be exported to '" + directory + "': " + ex.Message,
                            "Copy the script from script.path, or run reorg_script again with a folder this process can write to.")
                        : Finish(report, status, ReorgScriptCodes.ExportFailed,
                            message + " The impact report could not be exported to '" + directory + "': " + ex.Message,
                            "Run reorg_script again with a folder this process can write to; the impact files stay in the Knowledge Base folder until the next analysis.");
                }
            }
            return Finish(report, status, null, message, hint);
        }

        /// <summary>The verdict when reading the run itself failed: never a success.</summary>
        internal static ReorgScriptOutcome EvaluationFailed(int? exitCode, string reason)
        {
            var report = new JObject
            {
                ["reorganizationExecuted"] = false,
                ["reorganizationPending"] = JValue.CreateNull(),
                ["msBuildExitCode"] = exitCode
            };
            return Finish(report, ReorgScriptStatus.Failed, ReorgScriptCodes.Unverified,
                "The run ended, but what it left behind could not be read: " + reason,
                "Read the build output (fullLogPath) and run reorg_script again.");
        }

        /// <summary>The verdict of a run that was not started because another impact analysis of the same
        /// Knowledge Base was under way in this Worker.</summary>
        internal static ReorgScriptOutcome Busy(string environment)
        {
            var report = new JObject
            {
                ["reorganizationExecuted"] = false,
                ["reorganizationPending"] = JValue.CreateNull(),
                ["environment"] = string.IsNullOrWhiteSpace(environment) ? JValue.CreateNull() : (JToken)environment.Trim(),
                ["msBuildExitCode"] = JValue.CreateNull()
            };
            return Finish(report, ReorgScriptStatus.Failed, ReorgScriptCodes.Busy,
                "Another database impact analysis of this Knowledge Base (reorg_preview, or reorg_impact with deep=true) is running in this Worker, and the two write the same analysis files, so the script generation was not started.",
                "Run reorg_script again when that analysis has ended.");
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

        private static string DescribeIncomplete(ReorgScriptImpact impact)
            => impact.Incomplete ? " The table list is incomplete: " + IncompleteReason(impact) + "." : string.Empty;

        internal static string IncompleteReason(ReorgScriptImpact impact)
        {
            var reasons = new List<string>();
            if (impact.Unreadable > 0)
                reasons.Add(impact.Unreadable.ToString(CultureInfo.InvariantCulture) + " impact file(s) of this run could not be read as a table's specification");
            if (impact.LimitReached)
                reasons.Add("the run wrote more than " + impact.FileLimit.ToString(CultureInfo.InvariantCulture) + " impact files and the rest was not read");
            if (impact.ListingFailed)
                reasons.Add("part of the Knowledge Base folder could not be listed");
            return string.Join("; ", reasons);
        }

        // ---- what the run printed --------------------------------------------------------------------

        private static string MarkerValue(Regex marker, string output)
        {
            Match match = marker.Match(output ?? string.Empty);
            if (!match.Success) return null;
            string value = match.Groups["value"].Value.Trim();
            return value.Length == 0 ? null : value;
        }

        /// <summary>The error lines of the SDK's output, without the stop FailIfReorg itself asks for.</summary>
        internal static List<string> OutputErrors(string output)
        {
            var errors = new List<string>();
            foreach (Match match in RxOutputError.Matches(output ?? string.Empty))
            {
                if (RxFailIfReorgStop.IsMatch(match.Value)) continue;
                string text = match.Groups["text"].Value.Trim();
                if (text.Length > 0) errors.Add(text);
            }
            return errors;
        }

        private static List<string> AttachOutputErrors(JObject report, string output)
        {
            List<string> errors = OutputErrors(output);
            if (errors.Count > 0)
            {
                report["outputErrors"] = new JArray(errors.Take(InlineOutputErrorLimit).Select(e => Head(e, InlineMessageLength)));
                report["outputErrorsTotal"] = errors.Count;
            }
            return errors;
        }

        private static string Quoted(List<string> errors)
            => errors.Count == 0 ? string.Empty : " The run's output reported: \"" + Head(errors[0], InlineMessageLength) + "\".";

        // ---- which files are this run's --------------------------------------------------------------

        /// <summary>
        /// The candidate files as they are now, to be taken right before the run starts: every script the
        /// search would look at and every impact file under the Knowledge Base folder.
        /// </summary>
        internal static ReorgScriptBaseline CaptureBaseline(string kbPath, string generatorOutputPath)
        {
            var baseline = new ReorgScriptBaseline();
            try
            {
                if (!string.IsNullOrWhiteSpace(generatorOutputPath))
                    baseline.Record(Path.Combine(generatorOutputPath, ScriptFileName));
                foreach (string script in ScanForScripts(kbPath)) baseline.Record(script);
                if (!string.IsNullOrWhiteSpace(kbPath))
                {
                    foreach (string file in ImpactFiles(kbPath, null))
                    {
                        if (baseline.Count >= BaselineFileLimit) break;
                        baseline.Record(file);
                    }
                }
            }
            catch (Exception) { /* a file the snapshot misses is judged by its time */ }
            return baseline;
        }

        /// <summary>
        /// A file is this run's when the run wrote it. A file the snapshot knows was written by the run
        /// exactly when it is no longer as the snapshot recorded it; a file the snapshot does not know
        /// (it did not exist, or was out of the snapshot's reach) counts when written since the run started.
        /// </summary>
        private static bool IsThisRuns(FileInfo info, DateTime threshold, ReorgScriptBaseline baseline)
        {
            DateTime written = info.LastWriteTimeUtc;
            if (baseline != null && baseline.Knows(info.FullName)) return !baseline.Unchanged(info.FullName, written);
            return written >= threshold;
        }

        // ---- the script -------------------------------------------------------------------------------

        /// <summary>
        /// The script this run wrote, or null. Only a file the run wrote counts, so a script left by an
        /// earlier run is never reported as this one's. The strongest evidence wins: a path this run's
        /// own output names, then the active environment's output folder, then a shallow scan of the
        /// Knowledge Base folder.
        /// </summary>
        internal static string FindFreshScript(
            string output, string kbPath, string generatorOutputPath, DateTime runStartedUtc, ReorgScriptBaseline baseline = null)
        {
            DateTime threshold = runStartedUtc - FreshnessTolerance;

            var named = new List<string>();
            foreach (string logged in ScriptPathsInOutput(output))
            {
                if (IsRooted(logged)) AddCandidate(named, logged, null);
                else if (!string.IsNullOrWhiteSpace(kbPath)) AddCandidate(named, kbPath, logged);
            }
            string script = NewestFresh(named, threshold, baseline);
            if (script != null) return script;

            var ownFolder = new List<string>();
            if (!string.IsNullOrWhiteSpace(generatorOutputPath))
                AddCandidate(ownFolder, generatorOutputPath, ScriptFileName);
            script = NewestFresh(ownFolder, threshold, baseline);
            if (script != null) return script;

            return NewestFresh(ScanForScripts(kbPath), threshold, baseline);
        }

        private static string NewestFresh(IEnumerable<string> candidates, DateTime threshold, ReorgScriptBaseline baseline)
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
                    if (!IsThisRuns(info, threshold, baseline)) continue;
                    DateTime written = info.LastWriteTimeUtc;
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
        /// Paths the generator output may be naming for the script, the shortest reading of each line
        /// first. A path can hold spaces, so every place it could begin (after a space or a quote) is a
        /// candidate; only one that names an existing script this run wrote is ever used. The SDK prints
        /// paths with every backslash doubled; the doubling is undone here because path resolution only
        /// forgives it inside a path, not in the two backslashes that open a network path.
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
                    int end = head.Length;
                    for (int emitted = 0; emitted < PathCandidatesPerLine && end > 0;)
                    {
                        int boundary = head.LastIndexOfAny(PathBoundaries, end - 1);
                        int start = boundary + 1;
                        if (start < head.Length && Array.IndexOf(PathBoundaries, head[start]) < 0)
                        {
                            emitted++;
                            yield return head.Substring(start).Replace(@"\\", @"\");
                        }
                        end = boundary;
                    }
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
                ["text"] = Head(text, InlineTextLimit),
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

        /// <summary>The first <paramref name="limit"/> characters of a text, never ending in half of a
        /// surrogate pair (the cut text is serialized, and half a pair is not valid there).</summary>
        internal static string Head(string text, int limit)
        {
            if (text == null || text.Length <= limit) return text;
            int end = limit > 0 && char.IsHighSurrogate(text[limit - 1]) ? limit - 1 : limit;
            return text.Substring(0, end);
        }

        // ---- the per-table impact ---------------------------------------------------------------------

        /// <summary>
        /// The impact analysis of this run, one entry per table: the files the specifier writes for the
        /// IDE's Impact Analysis Report (&lt;KB&gt;\&lt;user&gt;\MDL&lt;model&gt;\GEN&lt;generator&gt;\&lt;Table&gt;Conversion.xml).
        /// Only what the run wrote is read, and what could not be read is counted, not dropped.
        /// </summary>
        internal static ReorgScriptImpact ReadImpact(
            string kbPath, DateTime runStartedUtc, ReorgScriptBaseline baseline = null, int fileLimit = ImpactFileLimit)
        {
            var impact = new ReorgScriptImpact { FileLimit = fileLimit };
            if (string.IsNullOrWhiteSpace(kbPath)) return impact;
            DateTime threshold = runStartedUtc - FreshnessTolerance;
            foreach (string file in ImpactFiles(kbPath, () => impact.ListingFailed = true))
            {
                try
                {
                    var info = new FileInfo(file);
                    if (!info.Exists || !IsThisRuns(info, threshold, baseline)) continue;
                }
                catch (Exception)
                {
                    // Whether the run wrote it is not known: it counts against the list's completeness.
                    impact.Unreadable++;
                    continue;
                }
                if (impact.Files >= fileLimit)
                {
                    impact.LimitReached = true;
                    break;
                }
                impact.Files++;
                try
                {
                    ReorgScriptTable table = ParseConversion(Decode(File.ReadAllBytes(file)));
                    if (table != null) impact.Tables.Add(table);
                    else impact.Unreadable++;
                }
                catch (Exception) { impact.Unreadable++; }
            }
            impact.Tables = impact.Tables.OrderBy(t => t.Table ?? string.Empty, StringComparer.OrdinalIgnoreCase).ToList();
            return impact;
        }

        /// <summary>Every impact file under the Knowledge Base folder. <paramref name="listingFailed"/> is
        /// told when a folder on the way could not be listed.</summary>
        private static IEnumerable<string> ImpactFiles(string kbPath, Action listingFailed)
        {
            foreach (string userDirectory in Listed(() => Directory.GetDirectories(kbPath), listingFailed))
                foreach (string modelDirectory in Listed(() => Directory.GetDirectories(userDirectory, "MDL*"), listingFailed))
                    foreach (string generatorDirectory in Listed(() => Directory.GetDirectories(modelDirectory, "GEN*"), listingFailed))
                        foreach (string file in Listed(() => Directory.GetFiles(generatorDirectory, "*Conversion.xml"), listingFailed))
                            yield return file;
        }

        private static string[] Listed(Func<string[]> list, Action listingFailed)
        {
            try { return list(); }
            catch (Exception)
            {
                listingFailed?.Invoke();
                return new string[0];
            }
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
        private static void AttachTables(JObject report, ReorgScriptImpact impact)
        {
            List<ReorgScriptTable> tables = impact.Tables;
            var listed = new JArray();
            foreach (ReorgScriptTable table in tables.Take(InlineTableLimit))
            {
                listed.Add(new JObject
                {
                    ["table"] = table.Table,
                    ["code"] = table.Code,
                    ["message"] = Head(table.Message, InlineTableMessageLength),
                    ["needsConversionProgram"] = table.NeedsConversionProgram,
                    ["statementCount"] = table.Statements.Count,
                    ["warningCount"] = table.Warnings.Count,
                    ["errorCount"] = table.Errors.Count
                });
            }
            report["tables"] = listed;
            report["tablesTotal"] = tables.Count;
            report["tablesTruncated"] = tables.Count > listed.Count;
            // Truncated is about what the report shows; incomplete is about what could be read at all.
            report["tablesIncomplete"] = impact.Incomplete;
            if (impact.Incomplete) report["tablesIncompleteReason"] = IncompleteReason(impact);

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
                            ["message"] = Head(text, InlineMessageLength)
                        });
                    }
                }
            }
            report["tableMessages"] = messages;
            report["tableMessagesTotal"] = total;
            report["tableMessagesTruncated"] = total > messages.Count;
        }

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

        // Another export already uses this name: take the next one.
        private sealed class ExportNameTaken : Exception { }

        /// <summary>
        /// Write the complete impact report to the export folder and, when a script exists, its copy
        /// next to it, byte for byte. A file that is already there is never opened or overwritten, the
        /// two files always share their name, and when the export cannot be completed nothing of it stays
        /// in the folder: a copy that is not the script <paramref name="script"/> describes, a script
        /// without its report or a report without its script would each pass for something it is not.
        /// </summary>
        internal static JObject Export(
            string scriptPath, JObject script, JObject report, List<ReorgScriptTable> tables, ReorgScriptEvaluation run)
        {
            string directory = run.Request.OutputDirectory;
            Directory.CreateDirectory(directory);

            string kbName = string.IsNullOrWhiteSpace(run.KbPath) ? null : Path.GetFileName(TrimSeparators(run.KbPath));
            // The environment the run analysed, as the report already names it.
            string environment = report?["environment"]?.Type == JTokenType.String ? (string)report["environment"] : run.Environment;
            string stem = FileNamePart(kbName, "kb") + "_" + FileNamePart(environment, "environment") + "_"
                + run.NowLocal.ToString("yyyyMMdd-HHmmss", CultureInfo.InvariantCulture);

            for (int attempt = 1; attempt <= ExportNameAttempts; attempt++)
            {
                string unique = attempt == 1 ? stem : stem + "-" + attempt.ToString(CultureInfo.InvariantCulture);
                string scriptCopy = Path.Combine(directory, unique + "_reorganization.sql");
                string impactPath = Path.Combine(directory, unique + "_impact.json");

                // Creating the impact report is what takes the name: CreateNew never opens a file that
                // is already there, so two exports cannot share a name whatever their timing.
                FileStream impactFile;
                try { impactFile = new FileStream(impactPath, FileMode.CreateNew, FileAccess.Write, FileShare.None); }
                catch (IOException ex) when (IsAlreadyThere(ex)) { continue; }

                bool scriptCopied = false;
                try
                {
                    using (impactFile)
                    {
                        JToken scriptEntry = JValue.CreateNull();
                        if (scriptPath == null)
                        {
                            // A script an earlier export left under this name must not end up next to
                            // this report as if it were its script.
                            if (File.Exists(scriptCopy)) throw new ExportNameTaken();
                        }
                        else
                        {
                            try { File.Copy(scriptPath, scriptCopy, overwrite: false); }
                            catch (IOException ex) when (IsAlreadyThere(ex)) { throw new ExportNameTaken(); }
                            scriptCopied = true;
                            string copiedHash = Sha256(File.ReadAllBytes(scriptCopy));
                            if (!string.Equals(copiedHash, script["sha256"]?.ToString(), StringComparison.Ordinal))
                                throw new IOException("the exported copy does not match the generated script, which changed while it was being copied");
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
                            ["environment"] = environment,
                            ["analysedAtUtc"] = run.RunStartedUtc.ToString("o", CultureInfo.InvariantCulture),
                            ["reorganizationExecuted"] = false,
                            ["reorganizationPending"] = report?["reorganizationPending"],
                            ["stoppedBy"] = report?["stoppedBy"],
                            ["programCompiled"] = report?["programCompiled"],
                            ["script"] = scriptEntry,
                            ["tablesIncomplete"] = report?["tablesIncomplete"],
                            ["tables"] = new JArray(tables.Select(DescribeTableInFull))
                        };
                        byte[] content = new UTF8Encoding(false).GetBytes(impact.ToString(Formatting.Indented) + Environment.NewLine);
                        impactFile.Write(content, 0, content.Length);
                    }
                }
                catch (Exception ex)
                {
                    var left = new List<string>();
                    if (!TryDelete(impactPath)) left.Add(impactPath);
                    if (scriptCopied && !TryDelete(scriptCopy)) left.Add(scriptCopy);
                    if (ex is ExportNameTaken && left.Count == 0) continue;
                    throw new IOException(
                        (ex is ExportNameTaken ? "the export name was taken by another writer" : ex.Message.TrimEnd('.'))
                        + (left.Count == 0
                            ? "; nothing of this export was left in the folder."
                            : "; '" + string.Join("', '", left) + "' could not be removed and must not be used."),
                        ex);
                }

                return new JObject
                {
                    ["directory"] = directory,
                    ["script"] = scriptPath == null ? JValue.CreateNull() : (JToken)scriptCopy,
                    ["impact"] = impactPath
                };
            }
            throw new IOException("no free file name was found for this export in '" + directory + "'.");
        }

        // ERROR_FILE_EXISTS (80) and ERROR_ALREADY_EXISTS (183): the name is in use, which is not a failure
        // of the export, only a reason to take another name.
        private static bool IsAlreadyThere(IOException ex)
        {
            int win32 = ex.HResult & 0xFFFF;
            return win32 == 80 || win32 == 183;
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
