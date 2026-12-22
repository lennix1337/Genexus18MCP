using System;
using System.Diagnostics;
using System.Threading.Tasks;
using Xunit;

namespace GxMcp.Gateway.Tests
{
    public class ChildProcessRunnerTests
    {
        [Fact]
        public async Task RunAsync_RejectsNullProcess()
        {
            var ex = await Assert.ThrowsAsync<ArgumentNullException>(() =>
                ChildProcessRunner.RunAsync(null!, 5));
            Assert.Equal("proc", ex.ParamName);
        }

        [Theory]
        [InlineData(0)]
        [InlineData(-1)]
        [InlineData(-30)]
        public async Task RunAsync_RejectsNonPositiveTimeout(int timeoutSeconds)
        {
            using var proc = new Process();
            var ex = await Assert.ThrowsAsync<ArgumentOutOfRangeException>(() =>
                ChildProcessRunner.RunAsync(proc, timeoutSeconds));
            Assert.Equal("timeoutSeconds", ex.ParamName);
        }

        [Fact]
        public async Task Facades_PreserveArgumentValidation()
        {
            using var proc = new Process();

            await Assert.ThrowsAsync<ArgumentNullException>(() =>
                GxEngineProcessRunner.RunAsync(null!, 5));
            await Assert.ThrowsAsync<ArgumentOutOfRangeException>(() =>
                GxEngineProcessRunner.RunAsync(proc, 0));

            await Assert.ThrowsAsync<ArgumentNullException>(() =>
                GxwireProcessRunner.RunAsync(null!, 5));
            await Assert.ThrowsAsync<ArgumentOutOfRangeException>(() =>
                GxwireProcessRunner.RunAsync(proc, 0));
        }

        [Fact]
        public async Task RunAsync_CapturesStdoutStderrExitCodeAndElapsedMs()
        {
            using var proc = StartPython("-c", "import sys;print('out-ok');sys.stderr.write('err-ok');sys.exit(7)");

            ChildProcessRun run = await ChildProcessRunner.RunAsync(proc, 30);

            Assert.False(run.TimedOut);
            Assert.Equal(7, run.ExitCode);
            Assert.Equal(30, run.TimeoutSeconds);
            Assert.Equal("out-ok", run.StandardOutput.Trim());
            Assert.Equal("err-ok", run.StandardError.Trim());
            Assert.True(run.ElapsedMs >= 0);
        }

        [Fact]
        public async Task RunAsync_DrainsBothPipesConcurrently_WithoutDeadlock()
        {
            using var proc = StartPython(
                "-c",
                "import sys;sys.stderr.write('E'*400000);sys.stderr.flush();sys.stdout.write('O'*400000);sys.stdout.flush()");

            ChildProcessRun run = await ChildProcessRunner.RunAsync(proc, 30);

            Assert.False(run.TimedOut);
            Assert.Equal(0, run.ExitCode);
            Assert.Equal(400000, run.StandardOutput.Length);
            Assert.Equal(400000, run.StandardError.Length);
        }

        [Fact]
        public async Task RunAsync_KillsProcessTreeOnTimeout_AndReportsNoExitCode()
        {
            using var proc = StartPython("-c", "import time;time.sleep(120)");
            Assert.False(proc.HasExited);

            ChildProcessRun run = await ChildProcessRunner.RunAsync(proc, 1);

            Assert.True(run.TimedOut);
            Assert.Null(run.ExitCode);
            Assert.Equal(1, run.TimeoutSeconds);
            Assert.Equal(string.Empty, run.StandardOutput);
            Assert.Equal(string.Empty, run.StandardError);
            Assert.True(run.ElapsedMs >= 900, $"elapsed should cover the budget, got {run.ElapsedMs} ms");
            Assert.True(WaitForExit(proc, TimeSpan.FromSeconds(10)), "timed-out child must be terminated");
        }

        [Fact]
        public void TryReadExitCode_ReturnsExitCodeForExitedProcess()
        {
            using var proc = StartPython("-c", "import sys;sys.exit(42)");
            Assert.True(proc.WaitForExit(10_000));

            Assert.Equal(42, ChildProcessRunner.TryReadExitCode(proc));
        }

        [Fact]
        public void TryReadExitCode_ReturnsNullForRunningUnstartedDisposedOrNullProcess()
        {
            Assert.Null(ChildProcessRunner.TryReadExitCode(null!));

            using var unstarted = new Process();
            Assert.Null(ChildProcessRunner.TryReadExitCode(unstarted));

            var disposed = new Process();
            disposed.Dispose();
            Assert.Null(ChildProcessRunner.TryReadExitCode(disposed));

            using var running = StartPython("-c", "import time;time.sleep(60)");
            try
            {
                Assert.Null(ChildProcessRunner.TryReadExitCode(running));
            }
            finally
            {
                ChildProcessRunner.TryKillProcessTree(running);
                WaitForExit(running, TimeSpan.FromSeconds(10));
            }
        }

        [Fact]
        public void TryKillProcessTree_IsSafeForNullUnstartedAlreadyExitedAndRunningProcesses()
        {
            ChildProcessRunner.TryKillProcessTree(null);
            GxEngineProcessRunner.TryKillProcessTree(null);

            using var unstarted = new Process();
            ChildProcessRunner.TryKillProcessTree(unstarted);

            using var exited = StartPython("-c", "pass");
            Assert.True(exited.WaitForExit(10_000));
            ChildProcessRunner.TryKillProcessTree(exited);

            using var running = StartPython("-c", "import time;time.sleep(60)");
            Assert.False(running.HasExited);
            ChildProcessRunner.TryKillProcessTree(running);
            Assert.True(WaitForExit(running, TimeSpan.FromSeconds(10)));
        }

        [Fact]
        public async Task GxEngineProcessRunner_DelegatesExecutionToChildProcessRunner()
        {
            using var proc = StartPython("-c", "import sys;print('engine-out');sys.stderr.write('engine-err');sys.exit(5)");

            GxEngineProcessRun run = await GxEngineProcessRunner.RunAsync(proc, 15);

            Assert.False(run.TimedOut);
            Assert.Equal(5, run.ExitCode);
            Assert.Equal(15, run.TimeoutSeconds);
            Assert.Equal("engine-out", run.StandardOutput.Trim());
            Assert.Equal("engine-err", run.StandardError.Trim());
        }

        [Fact]
        public async Task GxwireProcessRunner_DelegatesExecutionToChildProcessRunner()
        {
            using var proc = StartPython("-c", "import sys;print('wire-out');sys.stderr.write('wire-err');sys.exit(4)");

            GxwireProcessRun run = await GxwireProcessRunner.RunAsync(proc, 15);

            Assert.False(run.TimedOut);
            Assert.Equal(4, run.ExitCode);
            Assert.Equal(15, run.TimeoutSeconds);
            Assert.Equal("wire-out", run.StandardOutput.Trim());
            Assert.Equal("wire-err", run.StandardError.Trim());
            Assert.True(run.ElapsedMs >= 0);
        }

        private static bool WaitForExit(Process proc, TimeSpan timeout)
        {
            try
            {
                proc.WaitForExit((int)timeout.TotalMilliseconds);
            }
            catch (InvalidOperationException)
            {
                return false;
            }
            return proc.HasExited;
        }

        private static Process StartPython(params string[] pythonArgs)
        {
            var psi = new ProcessStartInfo
            {
                FileName = "python",
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                UseShellExecute = false,
                CreateNoWindow = true,
            };
            foreach (string arg in pythonArgs) psi.ArgumentList.Add(arg);

            var proc = Process.Start(psi);
            Assert.NotNull(proc);
            return proc;
        }
    }
}
