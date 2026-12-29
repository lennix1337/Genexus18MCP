using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using GxMcp.Worker;
using GxMcp.TestSupport;
using Xunit;

namespace GxMcp.Worker.Tests
{
    /// <summary>
    /// The child-process launch settings were written out four times - in
    /// <c>BlameService</c>, <c>GithubService</c>, <c>PrDescriptionService</c> and
    /// <c>TimeTravelService</c> - and are now <c>ProcessLauncher</c>.
    ///
    /// Each setting is load-bearing and each was added because leaving it out broke
    /// something, so the launcher is tested against real processes rather than
    /// against a mock: the deadlock it prevents needs two full pipes, and the
    /// "killed, not abandoned" guarantee needs a process that outlives its
    /// timeout.
    ///
    /// The timeout path is the branch a normal run never takes, which is exactly
    /// why it is worth holding: it is what a copy of this block silently loses.
    /// </summary>
    public class ProcessLauncherTests
    {
        private const string Cmd = "cmd.exe";

        [Fact]
        public void StdoutIsCapturedAndTheExitCodeIsReturned()
        {
            var outcome = ProcessLauncher.Run(Cmd, "/c echo hello", Environment.CurrentDirectory, 15000);

            Assert.False(outcome.StartFailed);
            Assert.False(outcome.TimedOut);
            Assert.Equal(0, outcome.ExitCode);
            Assert.Contains("hello", outcome.StdOut);
        }

        [Fact]
        public void ANonZeroExitIsReportedRatherThanThrown()
        {
            var outcome = ProcessLauncher.Run(Cmd, "/c exit 3", Environment.CurrentDirectory, 15000);

            Assert.False(outcome.StartFailed);
            Assert.False(outcome.TimedOut);
            Assert.Equal(3, outcome.ExitCode);
        }

        [Fact]
        public void StderrIsCapturedSeparatelyFromStdout()
        {
            var onStdout = ProcessLauncher.Run(Cmd, "/c echo out", Environment.CurrentDirectory, 15000);
            Assert.Contains("out", onStdout.StdOut);

            var onStderr = ProcessLauncher.Run(Cmd, "/c echo err 1>&2", Environment.CurrentDirectory, 15000);
            Assert.Contains("err", onStderr.StdErr);
        }

        [Fact]
        public void AProcessThatOutlivesItsTimeoutIsKilledAndReported()
        {
            // ping 127.0.0.1 30 times is comfortably longer than the 700 ms budget
            // below and needs no network: loopback replies immediately.
            var started = DateTime.UtcNow;
            var outcome = ProcessLauncher.Run("ping.exe", "-n 30 127.0.0.1", Environment.CurrentDirectory, 700);
            var elapsed = DateTime.UtcNow - started;

            Assert.False(outcome.StartFailed);
            Assert.True(outcome.TimedOut, "expected a timeout, not a clean exit");
            Assert.Equal(-1, outcome.ExitCode);
            Assert.True(elapsed.TotalSeconds < 20,
                "the launcher waited for the child instead of killing it: " + elapsed);
        }

        [Fact]
        public void ATimedOutChildIsKilledNotMerelyAbandoned()
        {
            CheckSignaledChild(releaseBeforeTimeout: true);
            CheckSignaledChild(releaseBeforeTimeout: false);
        }

        private static void CheckSignaledChild(bool releaseBeforeTimeout)
        {
            var id = Guid.NewGuid().ToString("N");
            var directory = Path.Combine(Path.GetTempPath(), "gxmcp-launcher-" + id);
            Directory.CreateDirectory(directory);
            var marker = Path.Combine(directory, "completed");
            var pidFile = Path.Combine(directory, "pid");
            var readyName = "gxmcp-ready-" + id;
            var releaseName = "gxmcp-release-" + id;
            using (var ready = new EventWaitHandle(false, EventResetMode.ManualReset, readyName))
            using (var release = new EventWaitHandle(false, EventResetMode.ManualReset, releaseName))
            {
                // The direct child identifies itself before waiting. This proves the kill
                // against that process, without sleeping and hoping a marker appears later.
                var script = "$ErrorActionPreference='Stop'; " +
                    "$ready=[Threading.EventWaitHandle]::OpenExisting($env:GXMCP_TEST_READY); " +
                    "$release=[Threading.EventWaitHandle]::OpenExisting($env:GXMCP_TEST_RELEASE); " +
                    "[IO.File]::WriteAllText($env:GXMCP_TEST_PID,[string]$PID); " +
                    "$null=$ready.Set(); " +
                    "if($release.WaitOne(30000)){[IO.File]::WriteAllText($env:GXMCP_TEST_MARKER,'completed')}";
                var executable = Path.Combine(Environment.SystemDirectory, "WindowsPowerShell", "v1.0", "powershell.exe");
                var arguments = "-NoProfile -NonInteractive -EncodedCommand " + Convert.ToBase64String(Encoding.Unicode.GetBytes(script));
                // Dedicated thread: a busy thread pool late in the suite must not delay the launch
                // past the readiness deadline below.
                var task = Task.Factory.StartNew(() => ProcessLauncher.Run(executable, arguments, directory,
                    releaseBeforeTimeout ? 10000 : 3000, environment: new Dictionary<string, string>
                    {
                        ["GXMCP_TEST_READY"] = readyName,
                        ["GXMCP_TEST_RELEASE"] = releaseName,
                        ["GXMCP_TEST_PID"] = pidFile,
                        ["GXMCP_TEST_MARKER"] = marker
                    }), System.Threading.CancellationToken.None, TaskCreationOptions.LongRunning, TaskScheduler.Default);
                Process child = null;
                try
                {
                    Assert.True(ready.WaitOne(10000), "the child did not reach its wait; the kill check would be vacuous");
                    child = Process.GetProcessById(int.Parse(File.ReadAllText(pidFile)));
                    _ = child.Handle; // Hold this process identity even if its PID is later reused.
                    if (releaseBeforeTimeout) release.Set();
                    Assert.True(task.Wait(10000), "the launcher did not return within the test deadline");
                    var outcome = task.GetAwaiter().GetResult();
                    Assert.False(outcome.StartFailed);
                    Assert.Equal(!releaseBeforeTimeout, outcome.TimedOut);
                    Assert.True(child.WaitForExit(3000), "the timed-out child was abandoned rather than killed");
                    Assert.Equal(releaseBeforeTimeout, File.Exists(marker));
                    if (releaseBeforeTimeout) Assert.Equal(0, outcome.ExitCode);
                }
                finally
                {
                    release.Set();
                    if (child != null)
                    {
                        if (!child.WaitForExit(5000)) child.Kill();
                        child.Dispose();
                    }
                    task.Wait(15000);
                    Directory.Delete(directory, recursive: true);
                }
            }
        }

        [Fact]
        public void AMissingExecutableSurfacesAsAPlatformError()
        {
            // Behaviour preserved from the four blocks this replaced: they all
            // tested `p == null`, which never happens on Windows - Process.Start
            // raises before a process exists. So a missing tool propagates, and
            // that is deliberate here rather than a swallowed configuration error.
            Assert.ThrowsAny<Exception>(() => ProcessLauncher.Run(
                "definitely-not-a-real-executable-9f2c.exe", string.Empty, Environment.CurrentDirectory, 5000));
        }

        [Fact]
        public void AChildCannotBlockOnTheInheritedStandardInput()
        {
            // The worker runs behind the Gateway's MCP stdio pipe. A child that
            // probes stdin there would hang until the timeout; stdin is redirected
            // and closed for exactly that reason, so `more` runs out of input and
            // returns at once instead of waiting.
            var started = DateTime.UtcNow;
            var outcome = ProcessLauncher.Run(Cmd, "/c more", Environment.CurrentDirectory, 8000);
            var elapsed = DateTime.UtcNow - started;

            Assert.False(outcome.TimedOut, "the child blocked on stdin and had to be killed");
            Assert.True(elapsed.TotalSeconds < 8, "took " + elapsed);
        }

        [Fact]
        public void OutputLargerThanOnePipeBufferIsFullyDrained()
        {
            // A sequential ReadToEnd/ReadToEnd/WaitForExit deadlocks once one pipe
            // fills while the other is being read. This writes ~400 KB, well past
            // the 64 KB Windows pipe buffer, so a sequential drain would hang.
            var outcome = ProcessLauncher.Run(
                Cmd, "/c (for /L %i in (1,1,4000) do @echo aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa)",
                Environment.CurrentDirectory, 25000);

            Assert.False(outcome.TimedOut, "deadlocked draining a full pipe");
            var lines = outcome.StdOut.Split(new[] { '\r', '\n' }, StringSplitOptions.RemoveEmptyEntries);
            Assert.Equal(4000, lines.Length);
        }

        [Fact]
        public void TheWorkingDirectoryIsApplied()
        {
            var outcome = ProcessLauncher.Run(Cmd, "/c cd", Environment.CurrentDirectory, 15000);

            Assert.False(outcome.TimedOut);
            Assert.False(string.IsNullOrWhiteSpace(outcome.StdOut));
        }

        [Fact]
        public void TheEnvironmentDictionaryReachesTheChild()
        {
            var outcome = ProcessLauncher.Run(
                Cmd, "/c echo %GXMCP_TEST_PROBE%", Environment.CurrentDirectory, 15000,
                null,
                new Dictionary<string, string> { { "GXMCP_TEST_PROBE", "propagated" } });

            Assert.Contains("propagated", outcome.StdOut);
        }

        [Fact]
        public void NoEncodingIsForcedWhenTheCallerDoesNotAskForOne()
        {
            // BlameService has always read git's output in the console codepage.
            // Defaulting to UTF-8 here would silently change what it sees, so the
            // launcher leaves it unset.
            string helper = RepoSource.Read("src", "GxMcp.Worker", "Helpers", "ProcessLauncher.cs");

            Assert.Contains("if (outputEncoding != null)", helper);
            Assert.DoesNotContain("StandardOutputEncoding = Encoding.UTF8", helper);
        }

        [Fact]
        public void TheLauncherNeverUsesAShell()
        {
            // With UseShellExecute left true, the argument string is re-parsed by
            // cmd.exe and the quoting Argv got right is undone before the child
            // sees it. This is the one setting that makes the whole helper safe.
            string helper = RepoSource.Read("src", "GxMcp.Worker", "Helpers", "ProcessLauncher.cs");

            Assert.Contains("UseShellExecute = false", helper);
            Assert.DoesNotContain("UseShellExecute = true", helper);
            Assert.DoesNotContain("cmd.exe /c", helper);
            Assert.DoesNotContain("/c \"", helper);
        }

        [Fact]
        public void TheGitFamilyNoLongerBuildsItsOwnLaunchBlock()
        {
            // Four copies, one implementation. A fourth copy of these settings -
            // most likely to lose the timeout branch - re-opens what this removed.
            foreach (string file in new[] { "BlameService.cs", "PrDescriptionService.cs", "TimeTravelService.cs" })
            {
                string src = RepoSource.Read("src", "GxMcp.Worker", "Services", file);
                Assert.Contains("ProcessLauncher.RunGit(", src);
                Assert.DoesNotContain("ProcessLauncher.Run(", src);
                Assert.DoesNotContain("new ProcessStartInfo(", src);
                Assert.DoesNotContain("BeginOutputReadLine", src);
                Assert.DoesNotContain("GitTimeoutMs", src);
                Assert.DoesNotContain("NonInteractiveGitEnv", src);
                Assert.DoesNotContain("GIT_TERMINAL_PROMPT", src);
                Assert.DoesNotContain("GIT_PAGER", src);
                Assert.DoesNotContain("--no-pager", src);
                Assert.DoesNotContain("color.ui=false", src);
            }

            string githubSrc = RepoSource.Read("src", "GxMcp.Worker", "Services", "GithubService.cs");
            Assert.Contains("ProcessLauncher.Run(", githubSrc);
            Assert.DoesNotContain("new ProcessStartInfo(", githubSrc);
            Assert.DoesNotContain("BeginOutputReadLine", githubSrc);

            string helper = RepoSource.Read("src", "GxMcp.Worker", "Helpers", "ProcessLauncher.cs");
            Assert.Equal(1, SourceAssert.Count(helper, "internal static ProcessOutcome Run("));
            Assert.Equal(1, SourceAssert.Count(helper, "internal static ProcessOutcome RunGit("));
        }

        [Fact]
        public void RunGitCentralizesNonInteractiveDefaultsAndPreservesEncodingChoice()
        {
            Assert.Equal(30000, ProcessLauncher.DefaultGitTimeoutMs);
            Assert.Equal("--no-pager -c color.ui=false", ProcessLauncher.NonInteractiveGitPrefix);
            Assert.Equal("0", ProcessLauncher.NonInteractiveGitEnv["GIT_TERMINAL_PROMPT"]);
            Assert.Equal("cat", ProcessLauncher.NonInteractiveGitEnv["GIT_PAGER"]);
            Assert.Equal(2, ProcessLauncher.NonInteractiveGitEnv.Count);

            Assert.Equal("--no-pager -c color.ui=false", ProcessLauncher.BuildGitArguments(null));
            Assert.Equal("--no-pager -c color.ui=false", ProcessLauncher.BuildGitArguments(string.Empty));
            Assert.Equal("--no-pager -c color.ui=false", ProcessLauncher.BuildGitArguments("   "));
            Assert.Equal("--no-pager -c color.ui=false status --short", ProcessLauncher.BuildGitArguments("status --short"));

            // BlameService keeps inheriting the console codepage (outputEncoding: null),
            // while PrDescriptionService and TimeTravelService explicitly request UTF-8.
            Assert.Contains("outputEncoding: null", RepoSource.Read("src", "GxMcp.Worker", "Services", "BlameService.cs"));
            Assert.Contains("ProcessLauncher.NonInteractiveGitPrefix", RepoSource.Read("src", "GxMcp.Worker", "Services", "BlameService.cs"));
            Assert.Contains("Encoding.UTF8", RepoSource.Read("src", "GxMcp.Worker", "Services", "PrDescriptionService.cs"));
            Assert.Contains("Encoding.UTF8", RepoSource.Read("src", "GxMcp.Worker", "Services", "TimeTravelService.cs"));
        }

        [Fact]
        public void RunGitAppliesNonInteractiveFlagsAndEnvironmentToGitProcess()
        {
            var colorOutcome = ProcessLauncher.RunGit("config --get color.ui", Environment.CurrentDirectory, Encoding.UTF8);
            Assert.False(colorOutcome.StartFailed);
            Assert.False(colorOutcome.TimedOut);
            Assert.Equal(0, colorOutcome.ExitCode);
            Assert.Equal("false", colorOutcome.StdOut.Trim());

            var pagerOutcome = ProcessLauncher.RunGit("var GIT_PAGER", Environment.CurrentDirectory, Encoding.UTF8);
            Assert.False(pagerOutcome.StartFailed);
            Assert.False(pagerOutcome.TimedOut);
            Assert.Equal(0, pagerOutcome.ExitCode);
            Assert.Equal("cat", pagerOutcome.StdOut.Trim());

            // Default outputEncoding: null works without forcing UTF-8.
            var versionOutcome = ProcessLauncher.RunGit("--version", Environment.CurrentDirectory);
            Assert.False(versionOutcome.StartFailed);
            Assert.False(versionOutcome.TimedOut);
            Assert.Equal(0, versionOutcome.ExitCode);
            Assert.Contains("git version", versionOutcome.StdOut);

            // Empty or null arguments run without a trailing space or crash.
            var emptyOutcome = ProcessLauncher.RunGit(null, Environment.CurrentDirectory, outputEncoding: null);
            Assert.False(emptyOutcome.StartFailed);
            Assert.False(emptyOutcome.TimedOut);
        }

        [Fact]
        public void EachCallerKeepsItsOwnOutcomeMapping()
        {
            // The launch is shared; what a timeout or a failed start MEANS is not.
            // TimeTravelService returns -1 with a message, PrDescriptionService
            // throws, and BlameService uses its own text - so consolidating these
            // would change behaviour even though the launch is identical.
            Assert.Contains("stderr = \"git timed out\"", RepoSource.Read("src", "GxMcp.Worker", "Services", "TimeTravelService.cs"));
            Assert.Contains("throw new TimeoutException", RepoSource.Read("src", "GxMcp.Worker", "Services", "PrDescriptionService.cs"));
            Assert.Contains("stderr = \"Failed to start git process.\"", RepoSource.Read("src", "GxMcp.Worker", "Services", "BlameService.cs"));
            Assert.Contains("stderr = \"gh timed out\"", RepoSource.Read("src", "GxMcp.Worker", "Services", "GithubService.cs"));
        }

        }
}
