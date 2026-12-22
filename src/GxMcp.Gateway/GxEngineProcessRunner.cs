using System;
using System.Diagnostics;
using System.Threading;
using System.Threading.Tasks;

namespace GxMcp.Gateway
{
    /// <summary>Result of one gx-engine invocation.</summary>
    internal readonly struct GxEngineProcessRun
    {
        internal GxEngineProcessRun(string standardOutput, string standardError, int? exitCode, bool timedOut, int timeoutSeconds)
        {
            StandardOutput = standardOutput;
            StandardError = standardError;
            ExitCode = exitCode;
            TimedOut = timedOut;
            TimeoutSeconds = timeoutSeconds;
        }

        internal string StandardOutput { get; }
        internal string StandardError { get; }

        /// <summary>Exit code, or null when the budget expired and the child was killed.</summary>
        internal int? ExitCode { get; }

        /// <summary>True when the budget expired and the child was terminated.</summary>
        internal bool TimedOut { get; }

        internal int TimeoutSeconds { get; }
    }

    /// <summary>
    /// Thin facade for running gx-engine under a wall-clock budget. Delegates
    /// concurrent pipe draining, timeout cancellation, exit-code reading, and
    /// process-tree termination to <see cref="ChildProcessRunner"/>.
    /// </summary>
    internal static class GxEngineProcessRunner
    {
        internal static async Task<GxEngineProcessRun> RunAsync(Process proc, int timeoutSeconds)
        {
            ChildProcessRun run = await ChildProcessRunner.RunAsync(proc, timeoutSeconds).ConfigureAwait(false);
            return new GxEngineProcessRun(
                standardOutput: run.StandardOutput,
                standardError: run.StandardError,
                exitCode: run.ExitCode,
                timedOut: run.TimedOut,
                timeoutSeconds: run.TimeoutSeconds);
        }

        internal static async Task<bool> StopAndWaitAsync(Process proc)
        {
            TryKillProcessTree(proc);
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(5));
            try
            {
                await proc.WaitForExitAsync(timeout.Token).ConfigureAwait(false);
                return true;
            }
            catch (Exception ex) when (ex is OperationCanceledException || ex is InvalidOperationException
                || ex is System.ComponentModel.Win32Exception)
            {
                return false;
            }
        }

        internal static void TryKillProcessTree(Process? proc) =>
            ChildProcessRunner.TryKillProcessTree(proc);
    }
}
