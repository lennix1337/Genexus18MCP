using System;
using System.Diagnostics;
using System.Threading;
using System.Threading.Tasks;

namespace GxMcp.Gateway
{
    /// <summary>
    /// Result of one timeout-bounded child process invocation.
    /// </summary>
    internal readonly struct ChildProcessRun
    {
        internal ChildProcessRun(
            string standardOutput,
            string standardError,
            int? exitCode,
            bool timedOut,
            int timeoutSeconds,
            long elapsedMs)
        {
            StandardOutput = standardOutput;
            StandardError = standardError;
            ExitCode = exitCode;
            TimedOut = timedOut;
            TimeoutSeconds = timeoutSeconds;
            ElapsedMs = elapsedMs;
        }

        internal string StandardOutput { get; }
        internal string StandardError { get; }

        /// <summary>
        /// The child's exit code, or <c>null</c> when it was terminated by the
        /// budget or its exit code could not be read (#593).
        /// </summary>
        internal int? ExitCode { get; }

        /// <summary>True when the budget expired and the child was terminated.</summary>
        internal bool TimedOut { get; }

        internal int TimeoutSeconds { get; }

        /// <summary>Wall-clock time the run took, including a timed-out run.</summary>
        internal long ElapsedMs { get; }
    }

    /// <summary>
    /// Shared runner for child processes with redirected stdout and stderr
    /// under a wall-clock budget. Enforces the two hardened properties from
    /// issue #498:
    ///
    /// 1. Both pipes are drained concurrently. Reading stdout to end and only
    ///    then stderr deadlocks as soon as the child fills the stderr pipe
    ///    buffer, because the child blocks writing stderr while the gateway
    ///    blocks reading stdout.
    /// 2. On expiry the process tree is killed before returning. The caller
    ///    must never learn that the budget expired while the child is still
    ///    running.
    /// </summary>
    internal static class ChildProcessRunner
    {
        internal static async Task<ChildProcessRun> RunAsync(Process proc, int timeoutSeconds)
        {
            if (proc == null) throw new ArgumentNullException(nameof(proc));
            if (timeoutSeconds <= 0) throw new ArgumentOutOfRangeException(nameof(timeoutSeconds));

            using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(timeoutSeconds));
            var stopwatch = Stopwatch.StartNew();

            Task<string> stdoutTask = proc.StandardOutput.ReadToEndAsync(cts.Token);
            Task<string> stderrTask = proc.StandardError.ReadToEndAsync(cts.Token);

            try
            {
                Task exitTask = proc.WaitForExitAsync(cts.Token);
                await Task.WhenAll(stdoutTask, stderrTask, exitTask).ConfigureAwait(false);
            }
            catch (OperationCanceledException)
            {
                // Kill first, then report: the caller must never learn that the
                // budget expired while the child is still running.
                TryKillProcessTree(proc);
                return new ChildProcessRun(
                    standardOutput: string.Empty,
                    standardError: string.Empty,
                    exitCode: null,
                    timedOut: true,
                    timeoutSeconds: timeoutSeconds,
                    elapsedMs: stopwatch.ElapsedMilliseconds);
            }

            return new ChildProcessRun(
                standardOutput: stdoutTask.Result,
                standardError: stderrTask.Result,
                exitCode: TryReadExitCode(proc),
                timedOut: false,
                timeoutSeconds: timeoutSeconds,
                elapsedMs: stopwatch.ElapsedMilliseconds);
        }

        /// <summary>
        /// The exit code is read here, while the handle is known to be valid, so
        /// the caller never has to touch the <see cref="Process"/> after the run
        /// and turn a reporting step into an <see cref="InvalidOperationException"/>.
        /// </summary>
        internal static int? TryReadExitCode(Process proc)
        {
            if (proc == null) return null;
            try
            {
                return proc.HasExited ? proc.ExitCode : (int?)null;
            }
            catch (InvalidOperationException)
            {
                return null;
            }
        }

        /// <summary>
        /// Best-effort kill of the child and anything it spawned. Never throws:
        /// a process that already exited, or one the caller cannot kill, must not
        /// turn a timeout into an unhandled exception.
        /// </summary>
        internal static void TryKillProcessTree(Process? proc)
        {
            if (proc == null) return;
            try
            {
                if (!proc.HasExited) proc.Kill(entireProcessTree: true);
            }
            catch (InvalidOperationException)
            {
                // Already exited or never started.
            }
            catch (NotSupportedException)
            {
                // Process tree termination unavailable on this host.
            }
            catch (System.ComponentModel.Win32Exception)
            {
                // Access denied or the handle is gone.
            }
        }
    }
}
