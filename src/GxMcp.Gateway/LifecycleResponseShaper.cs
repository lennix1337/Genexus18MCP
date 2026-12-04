using System;
using System.Linq;
using Newtonsoft.Json.Linq;

namespace GxMcp.Gateway
{
    // v2.3.8 (Task 6.1) — friction report 2026-05-15 #9: a failed build's
    // BuildService.GetStatus payload (full Errors[], Warnings[], Output) blows
    // the assistant's tool-result budget. Compact mode replaces it with counts,
    // top-10 errors, and warning dedup (one entry per message + sampleLocations).
    // Triggered when the lifecycle tool args carry compact != false; default true.
    public static class LifecycleResponseShaper
    {
        public const int ErrorCap = 10;
        public const int WarningSampleCap = 3;
        // #830 item 2: one MSBuild line can carry a long path list. Each listed line is capped so the
        // error list stays readable; the cut keeps the start, where the file and the error code are.
        public const int LineCap = 300;

        internal static string CapLine(string text)
            => text.Length <= LineCap
                ? text
                : text.Substring(0, LineCap) + "… [+" + (text.Length - LineCap) + " chars]";

        // Errors arrive as message strings, or as objects with a message (the shape the tests and
        // some Worker builds use). Only the message text is capped; other fields are kept as they are.
        internal static JToken CapErrorItem(JToken? item)
        {
            if (item is JValue text && text.Type == JTokenType.String)
                return new JValue(CapLine(text.ToString()));
            if (item is JObject entry && entry["message"] is JValue message && message.Type == JTokenType.String)
            {
                var copy = (JObject)entry.DeepClone();
                copy["message"] = CapLine(message.ToString());
                return copy;
            }
            return item?.DeepClone() ?? JValue.CreateNull();
        }

        /// <summary>
        /// True when the payload is a worker BuildTaskStatus (raw or already reshaped). A job's result
        /// of another kind, such as an edit, has no build counts and must keep all its fields.
        /// </summary>
        public static bool IsBuildTaskPayload(JObject? obj)
            => obj != null
               && (obj["Errors"] != null || obj["errors"] != null
                   || obj["ErrorCount"] != null || obj["errorCount"] != null
                   || obj["Warnings"] != null || obj["warnings"] != null
                   || obj["newWarnings"] != null);

        public static string Compact(string rawJson, bool compact)
        {
            if (!compact || string.IsNullOrWhiteSpace(rawJson)) return rawJson;

            JObject obj;
            try { obj = JObject.Parse(rawJson); }
            catch { return rawJson; }

            // Only reshape worker BuildTaskStatus shapes (have ErrorCount or Errors array).
            // Anything else (job envelopes, KB-side payloads, etc.) passes through verbatim.
            if (obj["Errors"] == null && obj["Warnings"] == null && obj["ErrorCount"] == null)
                return rawJson;

            return CompactObject(obj).ToString(Newtonsoft.Json.Formatting.None);
        }

        /// <summary>
        /// Convert a stored terminal Worker result into the status delta surface.
        /// JobRegistry keeps the final payload for action=result, but action=status
        /// must not resend its complete warning list on every poll.  The optional
        /// cursor accepts the same `warnings:N`/`warningCursor=N` forms as Worker
        /// status polling; without one, the first status call reports all retained
        /// warnings once.
        /// </summary>
        internal static JObject BuildStatusWarningDelta(JObject source, string? since)
        {
            var result = (JObject)(source ?? new JObject()).DeepClone();
            var fullWarnings = result["Warnings"] as JArray ?? result["warnings"] as JArray;
            var existingDelta = result["newWarnings"] as JArray;
            var warnings = fullWarnings != null && fullWarnings.Count > 0
                ? fullWarnings
                : existingDelta ?? fullWarnings ?? new JArray();
            int cursor = ParseStatusWarningCursor(since);
            int available = warnings.Count;
            int start = Math.Min(Math.Max(cursor, 0), available);
            int total = result["WarningCount"]?.ToObject<int?>()
                ?? result["warningCount"]?.ToObject<int?>()
                ?? result["warningTotal"]?.ToObject<int?>()
                ?? available;

            var delta = new JArray(warnings.Skip(start).Cast<object>().ToArray());
            result["newWarnings"] = delta;
            result["warningCount"] = total;
            result["warningTotal"] = total;
            result["warningCursor"] = available;
            result["warnings"] = new JArray();
            result.Remove("Warnings");
            result.Remove("warningsAggregated");

            var meta = result["_meta"] as JObject ?? new JObject();
            meta["warningCursor"] = available;
            meta["warningCount"] = total;
            result["_meta"] = meta;
            return result;
        }

        private static int ParseStatusWarningCursor(string? since)
        {
            if (string.IsNullOrWhiteSpace(since)) return 0;
            string value = since.Trim();
            if (value.StartsWith("warnings:", StringComparison.OrdinalIgnoreCase))
                value = value.Substring("warnings:".Length);
            else if (value.StartsWith("warningCursor=", StringComparison.OrdinalIgnoreCase))
                value = value.Substring("warningCursor=".Length);
            if (int.TryParse(value, out int parsed) && parsed >= 0) return parsed;
            try
            {
                if (JObject.Parse(since)["warningCursor"]?.ToObject<int?>() is int cursor && cursor >= 0)
                    return cursor;
            }
            catch { }
            return 0;
        }

        // The Worker keeps a specify_only receipt's diagnostics complete (compact=false returns them all); the
        // compact shape bounds them like it bounds a build's errors. The verdict's own diagnostic comes first,
        // so the cut never removes it.
        public const int SpecifyOnlyDiagnosticCap = 50;

        internal static JObject CompactSpecifyOnlyReceipt(JObject receipt)
        {
            var copy = (JObject)receipt.DeepClone();
            if (copy["diagnostics"] is JArray diagnostics)
            {
                var kept = new JArray(diagnostics.Take(SpecifyOnlyDiagnosticCap).Select(CapErrorItem));
                copy["diagnostics"] = kept;
                if (diagnostics.Count > kept.Count)
                {
                    copy["diagnosticsTotal"] = diagnostics.Count;
                    copy["diagnosticsOmitted"] = diagnostics.Count - kept.Count;
                }
            }
            return copy;
        }

        // PERFORMANCE (perf-review round 3): tree-based core shared with the gateway
        // dispatch paths — callers holding an in-memory JObject skip the
        // serialize→parse round-trip the string overload used to force.
        public static JObject CompactObject(JObject obj)
        {
            var errors = obj["Errors"] as JArray ?? obj["errors"] as JArray ?? new JArray();
            bool hasWarningDelta = obj["newWarnings"] != null;
            var warnings = hasWarningDelta
                ? obj["newWarnings"] as JArray ?? new JArray()
                : obj["Warnings"] as JArray ?? obj["warnings"] as JArray ?? new JArray();
            int errCount = obj["ErrorCount"]?.Value<int?>() ?? obj["errorCount"]?.Value<int?>() ?? errors.Count;
            int warnCount = obj["WarningCount"]?.Value<int?>() ?? obj["warningCount"]?.Value<int?>() ?? warnings.Count;

            var dedupedWarnings = new JArray();
            var groups = warnings
                .GroupBy(w => (w is JObject jo ? jo["message"]?.ToString() : w?.ToString()) ?? "")
                .ToList();
            foreach (var g in groups)
            {
                var sample = g.Take(WarningSampleCap)
                    .Select(w => w is JObject jo ? (jo["location"]?.ToString() ?? jo.ToString(Newtonsoft.Json.Formatting.None)) : w?.ToString())
                    .OfType<string>()
                    .Where(s => s.Length > 0)
                    .ToArray();
                dedupedWarnings.Add(new JObject
                {
                    ["message"] = g.Key,
                    ["count"] = g.Count(),
                    ["sampleLocations"] = new JArray(sample)
                });
            }

            // The error block comes first: a size cut on the envelope must not remove the verdict and the
            // error list (#830 item 2). Each line is capped; the total count and the omitted count are exact.
            int shownErrors = Math.Min(errors.Count, ErrorCap);
            var compactObj = new JObject
            {
                ["errorCount"] = errCount,
                ["totalErrors"] = errCount,
                ["shownErrors"] = shownErrors,
                ["omittedErrors"] = Math.Max(0, errCount - shownErrors),
                ["truncated"] = errCount > ErrorCap,
                ["errors"] = new JArray(errors.Take(ErrorCap).Select(CapErrorItem)),
                ["Status"] = obj["Status"] ?? obj["status"],
                ["Phase"] = obj["Phase"],
                ["TaskId"] = obj["TaskId"],
                ["ExitCode"] = obj["ExitCode"],
                ["buildMode"] = obj["buildMode"] ?? obj["BuildMode"],
                ["kbOpened"] = obj["kbOpened"] ?? obj["KbOpened"],
                ["buildAllDone"] = obj["buildAllDone"] ?? obj["BuildAllDone"],
                ["buildEvents"] = obj["buildEvents"] ?? obj["BuildEvents"],
                ["reorgRequired"] = obj["reorgRequired"] ?? obj["ReorgRequired"],
                ["msBuildExitCode"] = obj["msBuildExitCode"] ?? obj["MsBuildExitCode"],
                ["fullLogPath"] = obj["fullLogPath"] ?? obj["FullLogPath"],
                ["hint"] = obj["hint"] ?? obj["Hint"],
                ["operationId"] = obj["operationId"] ?? obj["OperationId"],
                ["queuePosition"] = obj["queuePosition"] ?? obj["QueuePosition"],
                ["queuedMs"] = obj["queuedMs"] ?? obj["QueuedMs"],
                ["warningCount"] = warnCount,
                ["warningTotal"] = obj["warningTotal"]?.ToObject<int?>() ?? obj["WarningCount"]?.ToObject<int?>() ?? warnCount,
                ["warnings"] = hasWarningDelta ? new JArray() : dedupedWarnings,
                ["newWarnings"] = hasWarningDelta ? (warnings.DeepClone()) : new JArray(),
                ["summary"] = $"{errCount} errors / {warnCount} warnings",
                ["compact"] = true
            };

            // The list above is cut at ErrorCap (and the task keeps only its first lines):
            // when it is shorter than the count, say where the rest is (#656).
            if (errCount > shownErrors)
            {
                compactObj["errorsHint"] = "The first " + shownErrors + " of " + errCount
                    + " errors are listed, each line capped at " + LineCap + " characters; the complete list is in the build log (fullLogPath). Pass log_offset/log_limit on action=status or result to page the log.";
            }

            // The published lifecycle schema allows an optional string, not null.
            var error = obj["error"] ?? obj["Error"];
            if (error != null && error.Type != JTokenType.Null)
                compactObj["error"] = error;

            if (obj["Environment"] != null)
                compactObj["Environment"] = obj["Environment"];

            if (obj["failureOrigin"] != null || obj["FailureOrigin"] != null)
                compactObj["failureOrigin"] = obj["failureOrigin"] ?? obj["FailureOrigin"];
            // #654: what a specify validated, and whether that copy predates the last edit.
            if (obj["validatedSource"] != null)
                compactObj["validatedSource"] = obj["validatedSource"];
            if (obj["staleEnvironmentCopy"] != null)
                compactObj["staleEnvironmentCopy"] = obj["staleEnvironmentCopy"];
            if (obj["watchdogTriggered"] != null || obj["WatchdogTriggered"] != null)
                compactObj["watchdogTriggered"] = obj["watchdogTriggered"] ?? obj["WatchdogTriggered"];
            if (obj["watchdogType"] != null || obj["WatchdogType"] != null)
                compactObj["watchdogType"] = obj["watchdogType"] ?? obj["WatchdogType"];
            if (obj["childProcessState"] != null || obj["ChildProcessState"] != null)
                compactObj["childProcessState"] = obj["childProcessState"] ?? obj["ChildProcessState"];
            if (obj["confirmedStages"] != null || obj["ConfirmedStages"] != null)
                compactObj["confirmedStages"] = obj["confirmedStages"] ?? obj["ConfirmedStages"];

            // compile_check metadata is attached to the raw BuildTaskStatus with
            // PascalCase property names. Preserve it in the compact polling/result
            // shape; otherwise async status silently loses caller-cap evidence.
            if (obj["CompileCheck"]?.ToObject<bool?>() == true || obj["compileCheck"] != null)
            {
                var compileCheck = obj["compileCheck"] as JObject;
                if (compileCheck != null)
                {
                    compactObj["compileCheck"] = compileCheck;
                }
                else
                {
                    var compileCheckPayload = new JObject
                    {
                        ["callers"] = obj["CompileCheckCallersRequested"],
                        ["callerCap"] = obj["CompileCheckCallerCap"],
                        ["callersAdded"] = obj["CompileCheckCallers"] ?? JValue.CreateNull(),
                        ["truncated"] = obj["CompileCheckTruncated"],
                        ["callerGraphAvailable"] = obj["CompileCheckGraphAvailable"]
                            ?? obj["compileCheckGraphAvailable"]
                    };
                    compactObj["compileCheck"] = compileCheckPayload;
                }
            }

            // FR (2026-05-21): when CS0246/CS2001 fired, BuildService already extracted
            // the missing object names into SuggestedRebuildTargets. Surface them as a
            // ready-to-fire retry hint so the agent doesn't have to scrape the paths
            // out of error[] by hand.
            var suggested = obj["SuggestedRebuildTargets"] as JArray;
            if (suggested != null && suggested.Count > 0)
            {
                var names = suggested.Select(t => t?.ToString())
                    .Where(s => !string.IsNullOrEmpty(s))
                    .Distinct(StringComparer.OrdinalIgnoreCase)
                    .ToArray();
                if (names.Length > 0)
                {
                    compactObj["suggested_retry"] = new JObject
                    {
                        ["action"] = "build",
                        ["target"] = string.Join(",", names),
                        ["includeCallees"] = "direct",
                        ["hint"] = "CS0246/CS2001 referenced these objects — rebuild them (and direct callees) before retrying the full build."
                    };
                }
            }

            // Friction 2026-05-22: surface PhaseFailure / PartialSuccess so callers
            // get a real signal instead of "Build Failed: 0 errors, 0 warnings".
            var phaseFailure = obj["PhaseFailure"] as JObject;
            if (phaseFailure != null)
            {
                compactObj["phase_failure"] = phaseFailure;
                // No SuggestedRebuildTargets in this scenario — offer a different retry path.
                if (compactObj["suggested_retry"] == null)
                {
                    string failName = phaseFailure["Name"]?.ToString() ?? "";
                    string hint;
                    if (failName.IndexOf("WebAppConfig", StringComparison.OrdinalIgnoreCase) >= 0)
                    {
                        hint = "WebAppConfig step failed (often a missing template/config). The Generation/Compilation steps may already have updated the DLL — try running the object once before rebuilding, or run a full Build via the IDE to regenerate the config.";
                    }
                    else
                    {
                        hint = $"Late MSBuild step '{failName}' failed. Generation/Compilation may have succeeded — check phase_failure.Message before rerunning the whole build.";
                    }
                    compactObj["suggested_retry"] = new JObject
                    {
                        ["action"] = "build",
                        ["hint"] = hint,
                        ["recoverable"] = obj["PartialSuccess"]?.ToObject<bool?>() ?? false
                    };
                }
            }
            if (obj["PartialSuccess"]?.ToObject<bool?>() == true)
            {
                compactObj["partial_success"] = true;
                // Override Status so a caller branching on it gets a clear signal.
                compactObj["effective_status"] = "PartialSuccess";
            }

            // issue #42 — build-evidence gate. The worker attaches GenerateEvidence
            // to a Succeeded build when it verified the generated .cs. Surface it and,
            // when the gate found a gap (ok=false), mark effective_status so a caller
            // branching on Status doesn't treat a gapped build as a clean success.
            var genEvidence = obj["GenerateEvidence"] as JObject;
            if (genEvidence != null)
            {
                compactObj["generateEvidence"] = genEvidence;
                bool gateOk = genEvidence["ok"]?.ToObject<bool?>() ?? true;
                if (!gateOk && compactObj["effective_status"] == null)
                {
                    // Still isError=false (the build itself succeeded) but the agent
                    // sees a distinct, actionable signal instead of a clean Succeeded.
                    compactObj["effective_status"] = "SucceededWithGaps";
                }
                if (obj["Hint"] != null && compactObj["hint"] == null)
                    compactObj["hint"] = obj["Hint"];
            }

            // issue #42 (P5) — objects edited but not yet successfully rebuilt.
            var stale = obj["staleGenerated"] as JArray;
            if (stale != null && stale.Count > 0) compactObj["staleGenerated"] = stale;

            // lifecycle action=specify_only: the two answers a caller reads first and the receipt behind them
            // (versions, steps run, what was persisted, diagnostics, evidence). Absent for every other task.
            if (obj["outcome"] != null) compactObj["outcome"] = obj["outcome"];
            if (obj["specified"] != null) compactObj["specified"] = obj["specified"];
            if (obj["specifyOnly"] is JObject specifyOnlyReceipt)
                compactObj["specifyOnly"] = CompactSpecifyOnlyReceipt(specifyOnlyReceipt);

            // lifecycle action=reorg_script: the report is the answer (script, per-table impact, export). The
            // Worker already bounds it (inline script text, tables listed), so it passes through as it is.
            if (obj["reorgScript"] is JObject reorgScriptReport)
                compactObj["reorgScript"] = reorgScriptReport;

            // Surface taskId/jobId for callers that want to fetch the raw payload later via action=result&compact=false.
            if (obj["jobId"] != null) compactObj["jobId"] = obj["jobId"];
            if (obj["ElapsedSeconds"] != null) compactObj["ElapsedSeconds"] = obj["ElapsedSeconds"];
            if (obj["_meta"] != null) compactObj["_meta"] = obj["_meta"];
            if (obj["warningCursor"] != null) compactObj["warningCursor"] = obj["warningCursor"];
            if (obj["_meta"]?["warningCursor"] != null && compactObj["warningCursor"] == null)
                compactObj["warningCursor"] = obj["_meta"]!["warningCursor"]!.DeepClone();

            return compactObj;
        }

        /// <summary>
        /// Three-way classification of a terminal build payload (worker's
        /// BuildTaskStatus, optionally already passed through Compact). Friction
        /// 2026-05-22 item 10: a "Build succeeded: 0 warnings, 0 errors" was
        /// returning inside an <c>&lt;e&gt;error{…}&gt;</c> envelope because the
        /// async path was matching JobEntry.Status against "completed" while the
        /// registry actually stamps "succeeded". Centralize the rule so every
        /// caller (sync fast-path, async job-id long-poll, wait_until_done) ends
        /// up on the same envelope shape.
        /// </summary>
        public enum BuildOutcome
        {
            /// <summary>ExitCode=0, ErrorCount=0, WarningCount=0 → MCP isError=false.</summary>
            Success,
            /// <summary>partial_success=true (Generation+Compilation OK, late MSBuild step failed)
            /// → MCP isError=false but envelope carries partial_success/warning markers.</summary>
            PartialSuccess,
            /// <summary>Any real failure (ErrorCount&gt;0, non-zero ExitCode without partial_success,
            /// or non-terminal/unknown state) → MCP isError=true.</summary>
            Error
        }

        /// <summary>
        /// Inspect a (possibly shaped) build payload and decide whether the MCP
        /// envelope should be success, warning, or error. Accepts either the
        /// post-Compact shape (lowercase errorCount/warningCount, partial_success)
        /// or the raw BuildTaskStatus (PascalCase). status/Status terminal labels
        /// are honored: "Succeeded" → Success regardless of counts; "Failed" with
        /// partial_success=true → PartialSuccess; otherwise count/ExitCode drive
        /// the classification.
        /// </summary>
        public static BuildOutcome ClassifyBuildOutcome(JObject buildPayload)
        {
            if (buildPayload == null) return BuildOutcome.Error;

            int errCount = buildPayload["errorCount"]?.ToObject<int?>()
                           ?? buildPayload["ErrorCount"]?.ToObject<int?>()
                           ?? -1;
            int warnCount = buildPayload["warningCount"]?.ToObject<int?>()
                            ?? buildPayload["WarningCount"]?.ToObject<int?>()
                            ?? 0;
            int? exitCode = buildPayload["ExitCode"]?.ToObject<int?>()
                            ?? buildPayload["exitCode"]?.ToObject<int?>();
            string? status = (buildPayload["status"] ?? buildPayload["Status"])?.ToString();
            bool partial = buildPayload["partial_success"]?.ToObject<bool?>()
                           ?? buildPayload["PartialSuccess"]?.ToObject<bool?>()
                           ?? false;
            bool isBuildAll = string.Equals(buildPayload["buildMode"]?.ToString(), "BuildAll", StringComparison.OrdinalIgnoreCase)
                           || string.Equals(buildPayload["BuildMode"]?.ToString(), "BuildAll", StringComparison.OrdinalIgnoreCase)
                           || string.Equals(buildPayload["Action"]?.ToString(), "BuildAll", StringComparison.OrdinalIgnoreCase);
            bool reorgRequired = buildPayload["reorgRequired"]?.ToObject<bool?>()
                              ?? buildPayload["ReorgRequired"]?.ToObject<bool?>()
                              ?? string.Equals(status, "ReorgRequired", StringComparison.OrdinalIgnoreCase);
            bool buildAllDone = buildPayload["buildAllDone"]?.ToObject<bool?>()
                             ?? buildPayload["BuildAllDone"]?.ToObject<bool?>()
                             ?? !isBuildAll;

            if (isBuildAll && (reorgRequired || !buildAllDone)) return BuildOutcome.Error;
            if (partial) return BuildOutcome.PartialSuccess;

            // Explicit terminal labels win when present.
            if (!string.IsNullOrEmpty(status))
            {
                if (string.Equals(status, "Succeeded", StringComparison.OrdinalIgnoreCase)
                    || string.Equals(status, "succeeded", StringComparison.OrdinalIgnoreCase))
                    return BuildOutcome.Success;
                if (string.Equals(status, "Failed", StringComparison.OrdinalIgnoreCase)
                    || string.Equals(status, "Error", StringComparison.OrdinalIgnoreCase)
                    || string.Equals(status, "Cancelled", StringComparison.OrdinalIgnoreCase)
                    || string.Equals(status, "ReorgRequired", StringComparison.OrdinalIgnoreCase)
                    || string.Equals(status, "failed", StringComparison.OrdinalIgnoreCase)
                    || string.Equals(status, "cancelled", StringComparison.OrdinalIgnoreCase)
                    || string.Equals(status, "stalled", StringComparison.OrdinalIgnoreCase))
                    return BuildOutcome.Error;
            }

            // Fall back to numeric signals: 0/0/0 with no explicit status is success.
            if (errCount == 0 && warnCount == 0 && (exitCode ?? 0) == 0)
                return BuildOutcome.Success;
            if (errCount <= 0 && (exitCode ?? 0) == 0)
                return BuildOutcome.Success; // counts unknown but exit clean.

            return BuildOutcome.Error;
        }

        public static bool ShouldCompact(JObject? toolArgs)
        {
            if (toolArgs == null) return true;
            var v = toolArgs["compact"];
            if (v == null) return true;
            if (v.Type == JTokenType.Boolean) return v.Value<bool>();
            if (v.Type == JTokenType.String)
            {
                var s = v.ToString();
                return !string.Equals(s, "false", StringComparison.OrdinalIgnoreCase) && !string.Equals(s, "0", StringComparison.Ordinal);
            }
            return true;
        }
    }
}
