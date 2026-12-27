#nullable enable

using System;

namespace GxMcp.Common.SharedHost
{
    /// <summary>
    /// Single source of truth for SDK lane liveness thresholds, environment variable
    /// parsing, five-state lane classification, stall-reason mapping, and stalled-state
    /// recovery checks shared by <c>GxMcp.Gateway</c> and <c>GxMcp.Worker</c>.
    /// </summary>
    internal static class SdkLivenessClassifier
    {
        /// <summary>
        /// How long a busy SDK lane may go without reporting movement before it counts as
        /// stalled. A build that emits progress every few seconds stays well inside this.
        /// Generous on purpose: being wrong in the "stalled" direction recycles a Worker
        /// that was about to finish, which costs the in-flight work.
        /// </summary>
        internal const int SdkStallAfterMs = 90_000;

        /// <summary>
        /// Issue #371. How long a busy SDK lane that has never reported progress may run
        /// before it counts as stalled.
        ///
        /// <para>
        /// The progress marker is reset when each command starts and is only set by
        /// <c>ProgressEmitter</c>, so it is set by builds and bulk indexing - the
        /// operations that emit progress notifications. Most SDK calls never emit any: a
        /// single object read, a save, an inspect, or a COM call blocked behind a modal
        /// dialog.
        /// </para>
        ///
        /// <para>
        /// This ceiling is deliberately several times <see cref="SdkStallAfterMs"/>: a
        /// lane that has proved it reports progress is trusted to keep doing so on a much
        /// shorter window, while one that has never spoken is given a long grace period
        /// before being called stuck.
        /// </para>
        /// </summary>
        internal const int NoProgressStallAfterMsDefault = 600_000;

        internal const string NoProgressStallEnvVar = "GXMCP_SDK_NO_PROGRESS_STALL_MS";

        internal static readonly int NoProgressStallAfterMs = ResolveNoProgressStallAfterMs();

        internal static int ResolveNoProgressStallAfterMs()
            => ResolveNoProgressStallAfterMs(Environment.GetEnvironmentVariable(NoProgressStallEnvVar));

        internal static int ResolveNoProgressStallAfterMs(string? raw)
        {
            if (int.TryParse(raw, out int configured) && configured > 0) return configured;
            return NoProgressStallAfterMsDefault;
        }

        /// <summary>
        /// Classifies the SDK lane into one of five states:
        /// <c>idle</c>, <c>busy-unproven</c>, <c>busy-stalled-unproven</c>,
        /// <c>busy-stalled</c>, or <c>busy-progressing</c>.
        /// </summary>
        internal static string Classify(
            bool active,
            bool sawProgress,
            long? lastProgressMs,
            long? elapsedMs = null)
            => Classify(
                active,
                sawProgress,
                lastProgressMs,
                elapsedMs,
                SdkStallAfterMs,
                NoProgressStallAfterMs);

        internal static string Classify(
            bool active,
            bool sawProgress,
            long? lastProgressMs,
            long? elapsedMs,
            int sdkStallAfterMs,
            int noProgressStallAfterMs)
        {
            if (!active) return "idle";

            // Busy, and we have never seen it move (either sawProgress is false, or
            // lastProgressMs is absent / negative sentinel -1).
            if (!sawProgress || !lastProgressMs.HasValue || lastProgressMs.Value < 0)
            {
                return elapsedMs.HasValue && elapsedMs.Value >= noProgressStallAfterMs
                    ? "busy-stalled-unproven"
                    : "busy-unproven";
            }

            return lastProgressMs.Value >= sdkStallAfterMs
                ? "busy-stalled"
                : "busy-progressing";
        }

        /// <summary>
        /// Maps a classified SDK lane state to its stall reason (<c>no-progress-ceiling</c>
        /// or <c>progress-stopped</c>), or <c>null</c> when the lane is not stalled.
        /// </summary>
        internal static string? StallReason(string? sdkState)
        {
            if (string.Equals(sdkState, "busy-stalled-unproven", StringComparison.Ordinal))
                return "no-progress-ceiling";
            if (string.Equals(sdkState, "busy-stalled", StringComparison.Ordinal))
                return "progress-stopped";
            return null;
        }

        /// <summary>
        /// Whether a classified SDK lane state represents a stalled recovery candidate.
        /// </summary>
        internal static bool IsStalled(string? sdkState)
            => string.Equals(sdkState, "busy-stalled", StringComparison.Ordinal)
                || string.Equals(sdkState, "busy-stalled-unproven", StringComparison.Ordinal);
    }
}
