using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Linq;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using GxMcp.Common.SharedHost;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using Xunit;

namespace GxMcp.Worker.Tests
{
    public sealed class SharedWorkerHostSecurityTests
    {
        [Fact]
        public void GenerateAttachToken_ProducesUnique256BitLowercaseHexTokens()
        {
            string tokenA = SharedWorkerHostProtocol.GenerateAttachToken();
            string tokenB = SharedWorkerHostProtocol.GenerateAttachToken();

            Assert.True(SharedWorkerHostProtocol.IsValidAttachToken(tokenA));
            Assert.True(SharedWorkerHostProtocol.IsValidAttachToken(tokenB));
            Assert.Equal(64, tokenA.Length);
            Assert.Equal(64, tokenB.Length);
            Assert.NotEqual(tokenA, tokenB);
        }

        [Fact]
        public void FixedTimeEquals_MatchesExactStringsAndRejectsMismatches()
        {
            string token = SharedWorkerHostProtocol.GenerateAttachToken();
            string copy = new string(token.ToCharArray());
            char flippedFirst = token[0] == 'a' ? 'b' : 'a';
            char flippedLast = token[token.Length - 1] == 'a' ? 'b' : 'a';

            Assert.True(SharedWorkerHostProtocol.FixedTimeEquals(token, copy));
            Assert.False(SharedWorkerHostProtocol.FixedTimeEquals(token, flippedFirst + token.Substring(1)));
            Assert.False(SharedWorkerHostProtocol.FixedTimeEquals(token, token.Substring(0, token.Length - 1) + flippedLast));
            Assert.False(SharedWorkerHostProtocol.FixedTimeEquals(token, token.Substring(0, token.Length - 1)));
            Assert.False(SharedWorkerHostProtocol.FixedTimeEquals(token, token + "0"));
            Assert.False(SharedWorkerHostProtocol.FixedTimeEquals(token, string.Empty));
            Assert.False(SharedWorkerHostProtocol.FixedTimeEquals(string.Empty, token));
            Assert.False(SharedWorkerHostProtocol.FixedTimeEquals(null, token));
            Assert.False(SharedWorkerHostProtocol.FixedTimeEquals(token, null));
        }

        [Fact]
        public void TryValidateAttach_RejectsMissingEmptyOrMismatchedToken_WithoutLeakingExpectedToken()
        {
            string identityKey = new string('a', 64);
            string expectedToken = SharedWorkerHostProtocol.GenerateAttachToken();
            string wrongToken = SharedWorkerHostProtocol.GenerateAttachToken();

            SharedWorkerEnvelope missing = ParseAttachEnvelope(identityKey, attachToken: null);
            Assert.False(SharedWorkerHostProtocol.TryValidateAttach(missing, identityKey, expectedToken, out string error));
            Assert.Contains("missing", error, StringComparison.OrdinalIgnoreCase);
            Assert.DoesNotContain(expectedToken, error, StringComparison.Ordinal);

            SharedWorkerEnvelope empty = ParseAttachEnvelope(identityKey, attachToken: "   ");
            Assert.False(SharedWorkerHostProtocol.TryValidateAttach(empty, identityKey, expectedToken, out error));
            Assert.Contains("missing", error, StringComparison.OrdinalIgnoreCase);
            Assert.DoesNotContain(expectedToken, error, StringComparison.Ordinal);

            SharedWorkerEnvelope mismatched = ParseAttachEnvelope(identityKey, attachToken: wrongToken);
            Assert.False(SharedWorkerHostProtocol.TryValidateAttach(mismatched, identityKey, expectedToken, out error));
            Assert.Contains("mismatch", error, StringComparison.OrdinalIgnoreCase);
            Assert.DoesNotContain(expectedToken, error, StringComparison.Ordinal);
            Assert.DoesNotContain(wrongToken, error, StringComparison.Ordinal);

            SharedWorkerEnvelope valid = ParseAttachEnvelope(identityKey, attachToken: expectedToken);
            Assert.False(SharedWorkerHostProtocol.TryValidateAttach(valid, identityKey, string.Empty, out error));
            Assert.Contains("not configured", error, StringComparison.OrdinalIgnoreCase);

            Assert.True(SharedWorkerHostProtocol.TryValidateAttach(valid, identityKey, expectedToken, out error), error);
            Assert.Equal(string.Empty, error);
        }

        [Fact]
        public void RuntimeAttach_RequiresPersistedHostAttachToken()
        {
            var options = CreateOptions();
            var settings = SharedHostSettingsResolver.Resolve(null, false, string.Empty, _ => null);
            var clock = new FakeClock();
            var launcher = new FakeChildLauncher();
            var writer = new RecordingRecordWriter();
            var mutexFactory = new AlwaysGrantMutexFactory();

            using (var runtime = new SharedWorkerHostRuntime(
                options, settings, clock, launcher, writer, mutexFactory, null, runBackgroundThreads: false))
            {
                Assert.True(runtime.Start());
                Assert.NotNull(writer.LastRecord);
                Assert.Equal(runtime.AttachToken, writer.LastRecord.AttachToken);
                Assert.True(SharedWorkerHostProtocol.IsValidAttachToken(writer.LastRecord.AttachToken));

                var unauthenticated = new FakeAttachment();
                Assert.False(runtime.Attach(unauthenticated, ParseAttachEnvelope(options.IdentityKey, null), out string missingError));
                Assert.Contains("missing", missingError, StringComparison.OrdinalIgnoreCase);
                Assert.Empty(unauthenticated.Sent);

                var wrongToken = new FakeAttachment();
                Assert.False(runtime.Attach(wrongToken, ParseAttachEnvelope(options.IdentityKey, SharedWorkerHostProtocol.GenerateAttachToken()), out string mismatchError));
                Assert.Contains("mismatch", mismatchError, StringComparison.OrdinalIgnoreCase);
                Assert.Empty(wrongToken.Sent);

                var valid = new FakeAttachment();
                Assert.True(runtime.Attach(valid, ParseAttachEnvelope(options.IdentityKey, writer.LastRecord.AttachToken), out string validError), validError);
                Assert.False(string.IsNullOrEmpty(valid.AttachmentId));
                Assert.Single(valid.Sent);
            }
        }

        [Fact]
        public void CreateOwnerOnlyPipeSecurity_ProtectsDaclAndAllowsOnlyCurrentUserFullControl()
        {
            if (Environment.OSVersion.Platform != PlatformID.Win32NT) return;

            PipeSecurity security = SharedWorkerHostRuntime.CreateOwnerOnlyPipeSecurity();
            Assert.True(security.AreAccessRulesProtected);

            using (var identity = WindowsIdentity.GetCurrent())
            {
                SecurityIdentifier currentUser = identity.User;
                Assert.NotNull(currentUser);

                AuthorizationRuleCollection rules = security.GetAccessRules(
                    includeExplicit: true,
                    includeInherited: true,
                    targetType: typeof(SecurityIdentifier));
                var rule = Assert.IsType<PipeAccessRule>(Assert.Single(rules));
                Assert.Equal(currentUser, rule.IdentityReference);
                Assert.Equal(AccessControlType.Allow, rule.AccessControlType);
                Assert.Equal(PipeAccessRights.FullControl, rule.PipeAccessRights);
                Assert.True((rule.PipeAccessRights & PipeAccessRights.CreateNewInstance) == PipeAccessRights.CreateNewInstance);
                Assert.True((rule.PipeAccessRights & PipeAccessRights.ReadWrite) == PipeAccessRights.ReadWrite);
            }
        }

        [Fact]
        public void SharedHostFileRecordWriter_WritesProtectedOwnerOnlyFileDacl()
        {
            if (Environment.OSVersion.Platform != PlatformID.Win32NT) return;

            string root = Path.Combine(Path.GetTempPath(), "gxmcp-record-acl-" + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(root);
            try
            {
                string path = Path.Combine(root, new string('c', 64) + ".json");
                string token = SharedWorkerHostProtocol.GenerateAttachToken();
                var writer = new SharedHostFileRecordWriter(path);
                writer.Write(new SharedHostRecord
                {
                    KbKey = new string('c', 64),
                    HostPid = Process.GetCurrentProcess().Id,
                    HostStartTimeUtcTicks = Process.GetCurrentProcess().StartTime.ToUniversalTime().Ticks,
                    PipeName = "GxMcpShared2_" + new string('c', 64),
                    AttachToken = token,
                    Generation = 1,
                    State = SharedHostRecordState.Ready,
                    UpdatedUtc = DateTime.UtcNow
                });

                FileSecurity security = File.GetAccessControl(path);
                Assert.True(security.AreAccessRulesProtected);
                using (var identity = WindowsIdentity.GetCurrent())
                {
                    AuthorizationRuleCollection rules = security.GetAccessRules(
                        includeExplicit: true,
                        includeInherited: true,
                        targetType: typeof(SecurityIdentifier));
                    var rule = Assert.IsType<FileSystemAccessRule>(Assert.Single(rules));
                    Assert.Equal(identity.User, rule.IdentityReference);
                    Assert.Equal(AccessControlType.Allow, rule.AccessControlType);
                    Assert.Equal(FileSystemRights.FullControl, rule.FileSystemRights);
                }

                RecordReadResult read = RecordReadResult.ReadFile(path);
                Assert.Equal(RecordReadStatus.Parsed, read.Status);
                Assert.Equal(token, read.Record.AttachToken);
            }
            finally
            {
                Directory.Delete(root, recursive: true);
            }
        }

        [Fact]
        public async Task LivePipe_EnforcesOwnerOnlyAcl_RejectsBadTokens_AndAllowsConcurrentSameUserAttachments()
        {
            if (Environment.OSVersion.Platform != PlatformID.Win32NT) return;

            string root = Path.Combine(Path.GetTempPath(), "gxmcp-pipe-acl-" + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(root);
            try
            {
                var options = CreateOptions(registryDir: root);
                var settings = SharedHostSettingsResolver.Resolve(null, false, string.Empty, _ => null);
                var recordPath = SharedWorkerHostRuntime.ResolveRecordPathV2(options);
                var writer = new SharedHostFileRecordWriter(recordPath);
                var launcher = new FakeChildLauncher();

                using (var runtime = new SharedWorkerHostRuntime(
                    options,
                    settings,
                    SharedHostSystemClock.Instance,
                    launcher,
                    writer,
                    new AlwaysGrantMutexFactory(),
                    null,
                    runBackgroundThreads: true))
                {
                    Assert.True(runtime.Start());
                    runtime.OnChildLine(launcher.Started.Last(), new JObject
                    {
                        ["jsonrpc"] = "2.0",
                        ["method"] = "notifications/worker/sdk_ready"
                    }.ToString(Formatting.None));

                    RecordReadResult persisted = RecordReadResult.ReadFile(recordPath);
                    Assert.Equal(RecordReadStatus.Parsed, persisted.Status);
                    string attachToken = persisted.Record.AttachToken;
                    Assert.True(SharedWorkerHostProtocol.IsValidAttachToken(attachToken));

                    // 1. Inspect the live named pipe DACL and reject an attach frame without a token.
                    using (var missingClient = await ConnectPipeAsync(options.PipeName))
                    {
                        PipeSecurity liveSecurity = missingClient.GetAccessControl();
                        Assert.True(liveSecurity.AreAccessRulesProtected);
                        using (var identity = WindowsIdentity.GetCurrent())
                        {
                            AuthorizationRuleCollection rules = liveSecurity.GetAccessRules(
                                includeExplicit: true,
                                includeInherited: true,
                                targetType: typeof(SecurityIdentifier));
                            var rule = Assert.IsType<PipeAccessRule>(Assert.Single(rules));
                            Assert.Equal(identity.User, rule.IdentityReference);
                            Assert.Equal(AccessControlType.Allow, rule.AccessControlType);
                            Assert.Equal(PipeAccessRights.FullControl, rule.PipeAccessRights);
                        }

                        JObject reply = await SendAttachAndReadReplyAsync(missingClient, options.IdentityKey, attachToken: null);
                        Assert.Equal("host_error", (string)reply["type"]);
                        Assert.Contains("missing", (string)reply["message"], StringComparison.OrdinalIgnoreCase);
                    }

                    // 2. Reject an attach frame with a mismatched token.
                    using (var wrongClient = await ConnectPipeAsync(options.PipeName))
                    {
                        JObject reply = await SendAttachAndReadReplyAsync(
                            wrongClient, options.IdentityKey, SharedWorkerHostProtocol.GenerateAttachToken());
                        Assert.Equal("host_error", (string)reply["type"]);
                        Assert.Contains("mismatch", (string)reply["message"], StringComparison.OrdinalIgnoreCase);
                    }

                    // 3. Allow multiple concurrent same-user attachments carrying the persisted attach token.
                    using (var clientA = await ConnectPipeAsync(options.PipeName))
                    using (var clientB = await ConnectPipeAsync(options.PipeName))
                    {
                        JObject ackA = await SendAttachAndReadReplyAsync(clientA, options.IdentityKey, attachToken);
                        JObject ackB = await SendAttachAndReadReplyAsync(clientB, options.IdentityKey, attachToken);

                        Assert.Equal("attach_ack", (string)ackA["type"]);
                        Assert.Equal("attach_ack", (string)ackB["type"]);
                        Assert.False(string.IsNullOrEmpty((string)ackA["attachId"]));
                        Assert.False(string.IsNullOrEmpty((string)ackB["attachId"]));
                        Assert.NotEqual((string)ackA["attachId"], (string)ackB["attachId"]);
                    }
                }
            }
            finally
            {
                try { Directory.Delete(root, recursive: true); } catch { }
            }
        }

        [Fact]
        public async Task LivePipe_HandshakeTimeout_DeliversTheReasonBeforeClosing()
        {
            if (Environment.OSVersion.Platform != PlatformID.Win32NT) return;

            string root = Path.Combine(Path.GetTempPath(), "gxmcp-pipe-timeout-" + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(root);
            try
            {
                var options = CreateOptions(registryDir: root, attachTimeoutMs: 100);
                var settings = SharedHostSettingsResolver.Resolve(null, false, string.Empty, _ => null);
                using (var runtime = new SharedWorkerHostRuntime(
                    options,
                    settings,
                    SharedHostSystemClock.Instance,
                    new FakeChildLauncher(),
                    new SharedHostFileRecordWriter(SharedWorkerHostRuntime.ResolveRecordPathV2(options)),
                    new AlwaysGrantMutexFactory(),
                    null,
                    runBackgroundThreads: true))
                {
                    Assert.True(runtime.Start());
                    using (var silentClient = await ConnectPipeAsync(options.PipeName))
                    using (var reader = new StreamReader(silentClient, new UTF8Encoding(false), false, 4096, leaveOpen: true))
                    {
                        Task<string> read = reader.ReadLineAsync();
                        Assert.Same(read, await Task.WhenAny(read, Task.Delay(5000)));
                        string line = await read;
                        Assert.False(string.IsNullOrWhiteSpace(line));
                        JObject reply = JObject.Parse(line);
                        Assert.Equal("host_error", (string)reply["type"]);
                        Assert.Contains("timed out", (string)reply["message"], StringComparison.OrdinalIgnoreCase);
                    }
                }
            }
            finally
            {
                try { Directory.Delete(root, recursive: true); } catch { }
            }
        }

        private static async Task<NamedPipeClientStream> ConnectPipeAsync(string pipeName)
        {
            var deadline = DateTime.UtcNow.AddSeconds(5);
            while (true)
            {
                var client = new NamedPipeClientStream(
                    ".",
                    pipeName,
                    PipeAccessRights.ReadWrite | PipeAccessRights.ReadPermissions,
                    PipeOptions.Asynchronous,
                    TokenImpersonationLevel.None,
                    HandleInheritability.None);
                try
                {
                    await client.ConnectAsync(500).ConfigureAwait(false);
                    return client;
                }
                catch when (DateTime.UtcNow < deadline)
                {
                    client.Dispose();
                    await Task.Delay(25).ConfigureAwait(false);
                }
            }
        }

        private static async Task<JObject> SendAttachAndReadReplyAsync(
            NamedPipeClientStream pipe, string identityKey, string attachToken)
        {
            using (var writer = new StreamWriter(pipe, new UTF8Encoding(false), 4096, leaveOpen: true) { AutoFlush = true, NewLine = "\n" })
            using (var reader = new StreamReader(pipe, new UTF8Encoding(false), false, 4096, leaveOpen: true))
            {
                await writer.WriteLineAsync(BuildAttachFrame(identityKey, attachToken)).ConfigureAwait(false);
                Task<string> read = reader.ReadLineAsync();
                Task completed = await Task.WhenAny(read, Task.Delay(5000)).ConfigureAwait(false);
                Assert.Same(read, completed);
                string line = await read.ConfigureAwait(false);
                Assert.False(string.IsNullOrWhiteSpace(line));
                return JObject.Parse(line);
            }
        }

        private static string BuildAttachFrame(string identityKey, string attachToken)
        {
            using (var self = Process.GetCurrentProcess())
            {
                var frame = new JObject
                {
                    ["type"] = "attach",
                    ["gxmcp"] = "attach",
                    ["protocolVersion"] = SharedWorkerHostProtocol.ProtocolVersion,
                    ["version"] = SharedWorkerHostProtocol.ProtocolVersion,
                    ["identityKey"] = identityKey,
                    ["key"] = identityKey,
                    ["gatewayPid"] = self.Id,
                    ["gatewayStartTimeUtcTicks"] = self.StartTime.ToUniversalTime().Ticks,
                    ["attachNonce"] = Guid.NewGuid().ToString("N")
                };
                if (attachToken != null)
                    frame["attachToken"] = attachToken;
                return frame.ToString(Formatting.None);
            }
        }

        private static SharedWorkerEnvelope ParseAttachEnvelope(string identityKey, string attachToken)
        {
            string line = BuildAttachFrame(identityKey, attachToken);
            Assert.True(SharedWorkerHostProtocol.TryParseEnvelope(line, out SharedWorkerEnvelope envelope, out string error), error);
            return envelope;
        }

        private static SharedWorkerHostOptions CreateOptions(string registryDir = null, int? attachTimeoutMs = null)
        {
            string uniqueKb = Path.Combine(Path.GetTempPath(), "gxmcp-sec-kb-" + Guid.NewGuid().ToString("N"));
            var args = new List<string>
            {
                "--shared-host",
                "--worker-executable", @"C:\Worker\GxMcp.Worker.exe",
                "--kb", uniqueKb,
                "--installation", @"C:\GeneXus18",
                "--driver", "native-sdk",
                "--major", "18"
            };
            if (!string.IsNullOrWhiteSpace(registryDir))
            {
                args.Add("--registry-dir");
                args.Add(registryDir);
            }
            if (attachTimeoutMs != null)
            {
                args.Add("--attach-timeout-ms");
                args.Add(attachTimeoutMs.Value.ToString(System.Globalization.CultureInfo.InvariantCulture));
            }
            return SharedWorkerHostOptions.Parse(args.ToArray());
        }

        private sealed class RecordingRecordWriter : ISharedHostRecordWriter
        {
            public SharedHostRecord LastRecord { get; private set; }
            public void Write(SharedHostRecord record) => LastRecord = record;
            public void Delete() { }
        }

        private sealed class AlwaysGrantMutexFactory : ISharedHostMutexFactory
        {
            public IDisposable TryAcquire(string name) => new Handle();
            private sealed class Handle : IDisposable { public void Dispose() { } }
        }

        private sealed class FakeAttachment : ISharedHostAttachment
        {
            public string ConnectionId { get; } = Guid.NewGuid().ToString("N");
            public string AttachmentId { get; set; } = string.Empty;
            public List<string> Sent { get; } = new List<string>();
            private long _seq;
            public long NextSequence() => Interlocked.Increment(ref _seq);
            public bool Enqueue(string line) { Sent.Add(line); return true; }
            public void Stop() { }
        }

        private sealed class FakeClock : ISharedHostClock
        {
            public long NowMs => 1000;
            public ISharedHostTimer CreateTimer(Action callback) => new NoopTimer();
            private sealed class NoopTimer : ISharedHostTimer
            {
                public void Change(long? dueAtMs) { }
                public void Dispose() { }
            }
        }

        private sealed class FakeChildLauncher : ISharedHostChildLauncher
        {
            private int _nextPid = 7000;
            public List<FakeChild> Started { get; } = new List<FakeChild>();
            public ISharedHostChild Start(ProcessStartInfo startInfo)
            {
                var child = new FakeChild(++_nextPid);
                Started.Add(child);
                return child;
            }
        }

        private sealed class FakeChild : ISharedHostChild
        {
            private readonly ManualResetEvent _exited = new ManualResetEvent(false);
            private readonly MemoryStream _stdout = new MemoryStream();
            private readonly MemoryStream _stderr = new MemoryStream();

            public FakeChild(int pid)
            {
                Pid = pid;
                StartTimeUtcTicks = DateTime.UtcNow.Ticks;
                StandardOutput = new StreamReader(_stdout);
                StandardError = new StreamReader(_stderr);
            }

            public int Pid { get; }
            public long StartTimeUtcTicks { get; }
            public long WorkingSetBytes => 0;
            public long PrivateBytes => 0;
            public bool HasExited { get; private set; }
            public int ExitCode => 0;
            public WaitHandle ExitedHandle => _exited;
            public TextReader StandardOutput { get; }
            public TextReader StandardError { get; }
            public void WriteLine(string line) { }
            public void Kill() { HasExited = true; _exited.Set(); }
            public void Dispose() { Kill(); _exited.Dispose(); }
        }
    }
}
