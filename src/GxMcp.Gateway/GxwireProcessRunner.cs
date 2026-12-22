using System;
using System.Diagnostics;
using System.Threading.Tasks;

namespace GxMcp.Gateway
{
    /// <summary>
    /// Result of one gxwire invocation.
    /// </summary>
    internal readonly struct GxwireProcessRun
    {
        internal GxwireProcessRun(
            string standardOutput,
            string standardError,
            bool timedOut,
            int timeoutSeconds,
            int? exitCode = null,
            long elapsedMs = 0)
        {
            StandardOutput = standardOutput;
            StandardError = standardError;
            TimedOut = timedOut;
            TimeoutSeconds = timeoutSeconds;
            ExitCode = exitCode;
            ElapsedMs = elapsedMs;
        }

        internal string StandardOutput { get; }
        internal string StandardError { get; }

        /// <summary>True when the budget expired and the child was terminated.</summary>
        internal bool TimedOut { get; }

        internal int TimeoutSeconds { get; }

        /// <summary>
        /// The child's exit code, or <c>null</c> when it was terminated by the
        /// budget and never reported one of its own (#593).
        /// </summary>
        internal int? ExitCode { get; }

        /// <summary>Wall-clock time the run took, including a timed-out run.</summary>
        internal long ElapsedMs { get; }
    }

    /// <summary>
    /// Runs gxwire to completion under a wall-clock budget.
    ///
    /// Two properties matter and were both absent before issue #498:
    ///
    /// 1. Both pipes are drained concurrently. Reading stdout to end and only
    ///    then stderr deadlocks as soon as the child fills the stderr pipe
    ///    buffer, because the child blocks writing stderr while the gateway
    ///    blocks reading stdout. gxwire is chatty on stderr, so that is the
    ///    normal case, not an edge case.
    /// 2. On expiry the process tree is killed. Previously the gateway returned
    ///    `GxwireException` and left a running, ownerless gxwire.exe behind.
    /// </summary>
    internal static class GxwireProcessRunner
    {
        /// <summary>Budget for ordinary query actions.</summary>
        internal const int DefaultQueryTimeoutSeconds = 30;

        /// <summary>
        /// Budget for `index`, which is the only action that parses the whole
        /// Knowledge Base. A 15k-object export takes minutes, so the old shared
        /// 30s budget reported failure for work that then completed unobserved.
        /// </summary>
        internal const int DefaultIndexTimeoutSeconds = 900;

        internal const string TimeoutEnvVar = "GXMCP_GXWIRE_TIMEOUT_SECONDS";

        internal static int ResolveTimeoutSeconds(string action)
        {
            int fallback = string.Equals(action, "index", StringComparison.OrdinalIgnoreCase)
                ? DefaultIndexTimeoutSeconds
                : DefaultQueryTimeoutSeconds;

            string? configured = Environment.GetEnvironmentVariable(TimeoutEnvVar);
            if (string.IsNullOrWhiteSpace(configured)) return fallback;
            if (!int.TryParse(configured.Trim(), out int seconds) || seconds <= 0) return fallback;
            return seconds;
        }

        internal static async Task<GxwireProcessRun> RunAsync(Process proc, int timeoutSeconds)
        {
            ChildProcessRun run = await ChildProcessRunner.RunAsync(proc, timeoutSeconds).ConfigureAwait(false);
            return new GxwireProcessRun(
                standardOutput: run.StandardOutput,
                standardError: run.StandardError,
                timedOut: run.TimedOut,
                timeoutSeconds: run.TimeoutSeconds,
                exitCode: run.ExitCode,
                elapsedMs: run.ElapsedMs);
        }

        internal static void TryKillProcessTree(Process? proc) =>
            ChildProcessRunner.TryKillProcessTree(proc);
    }
}
