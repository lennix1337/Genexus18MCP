using System;
using System.IO;
using System.IO.Pipes;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using GxMcp.Common.SharedHost;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using Xunit;

namespace GxMcp.Gateway.Tests
{
    public class SharedWorkerConnectionTests
    {
        private static SharedWorkerIdentity Identity() => SharedWorkerIdentity.Create(
            @"C:\Worker\GxMcp.Worker.exe",
            @"C:\KBs\Shared",
            @"C:\GeneXus18",
            "native-sdk",
            "18");

        [Fact]
        public void AttachRequestCarriesIdentityAndGatewayProcessMetadata()
        {
            var frame = SharedWorkerConnection.BuildAttachRequest(
                Identity(), "client-a", 123, 456, "nonce-a");

            Assert.Equal("attach", frame["gxmcp"]?.ToString());
            Assert.Equal(SharedWorkerConnection.ProtocolVersion, frame.Value<int>("version"));
            Assert.Equal(Identity().Key, frame["key"]?.ToString());
            Assert.Equal("client-a", frame["clientId"]?.ToString());
            Assert.Equal(123, frame.Value<int>("gatewayPid"));
            Assert.Equal(456, frame.Value<long>("gatewayStartTimeUtcTicks"));
            Assert.Null(frame["attachToken"]);
        }

        [Fact]
        public void AttachRequestIncludesAttachTokenWhenProvided()
        {
            string token = new string('e', 64);
            var frame = SharedWorkerConnection.BuildAttachRequest(
                Identity(), "client-a", 123, 456, "nonce-a", token);

            Assert.Equal(token, frame["attachToken"]?.ToString());
        }

        [Fact]
        public void TryParseAttachAckSurfacesHostErrorRejectionReason()
        {
            var identity = Identity();
            string line = new JObject
            {
                ["gxmcp"] = "host_error",
                ["type"] = "host_error",
                ["version"] = SharedWorkerConnection.ProtocolVersion,
                ["protocolVersion"] = SharedWorkerConnection.ProtocolVersion,
                ["message"] = "attach token mismatch"
            }.ToString(Formatting.None);

            Assert.False(SharedWorkerConnection.TryParseAttachAck(line, identity, out _, out string error));
            Assert.Equal("attach token mismatch", error);
        }

        [Fact]
        public async Task ConnectSendsAttachTokenFromSharedHostRecordAndRejectsMismatchedToken()
        {
            var identity = Identity();
            string expectedToken = new string('f', 64);
            string pipeName = "GxMcpAttachTokenTest_" + Guid.NewGuid().ToString("N");
            using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(10));

            Task serverTask = Task.Run(async () =>
            {
                for (int i = 0; i < 2; i++)
                {
                    using var server = new NamedPipeServerStream(
                        pipeName,
                        PipeDirection.InOut,
                        1,
                        PipeTransmissionMode.Byte,
                        PipeOptions.Asynchronous);
                    await server.WaitForConnectionAsync(cts.Token).ConfigureAwait(false);
                    using var reader = new StreamReader(server, new UTF8Encoding(false), false, 4096, leaveOpen: true);
                    using var writer = new StreamWriter(server, new UTF8Encoding(false), 4096, leaveOpen: true) { AutoFlush = true, NewLine = "\n" };
                    string? line = await reader.ReadLineAsync(cts.Token).ConfigureAwait(false);
                    var request = JObject.Parse(line!);
                    string receivedToken = request["attachToken"]?.ToString() ?? string.Empty;
                    if (!string.Equals(receivedToken, expectedToken, StringComparison.Ordinal))
                    {
                        var err = new JObject
                        {
                            ["gxmcp"] = "host_error",
                            ["type"] = "host_error",
                            ["version"] = SharedWorkerConnection.ProtocolVersion,
                            ["message"] = string.IsNullOrEmpty(receivedToken) ? "attach token is missing" : "attach token mismatch"
                        };
                        await writer.WriteLineAsync(err.ToString(Formatting.None)).ConfigureAwait(false);
                    }
                    else
                    {
                        var ack = new JObject
                        {
                            ["gxmcp"] = "attach_ack",
                            ["version"] = SharedWorkerConnection.ProtocolVersion,
                            ["key"] = identity.Key,
                            ["attachId"] = "attach-auth-ok",
                            ["hostPid"] = 10,
                            ["hostStartTimeUtcTicks"] = 11,
                            ["workerPid"] = 12,
                            ["workerStartTimeUtcTicks"] = 13,
                            ["generation"] = 1,
                            ["ready"] = true
                        };
                        await writer.WriteLineAsync(ack.ToString(Formatting.None)).ConfigureAwait(false);
                        // Wait for detach/close from client
                        await reader.ReadLineAsync(cts.Token).ConfigureAwait(false);
                    }
                }
            }, cts.Token);

            // 1. Mismatched token is rejected with the host_error message.
            using (var badConn = new SharedWorkerConnection(
                identity,
                new SharedHostRecord { KbKey = identity.KbKey, PipeName = pipeName, AttachToken = new string('0', 64) },
                "client-bad"))
            {
                var ex = Assert.Throws<InvalidOperationException>(() => badConn.Connect(5000));
                Assert.Contains("attach token mismatch", ex.Message, StringComparison.Ordinal);
            }

            // 2. Matching token from SharedHostRecord succeeds.
            using (var goodConn = new SharedWorkerConnection(
                identity,
                new SharedHostRecord { KbKey = identity.KbKey, PipeName = pipeName, AttachToken = expectedToken },
                "client-good"))
            {
                goodConn.Connect(5000);
                Assert.True(goodConn.IsConnected);
                Assert.Equal("attach-auth-ok", goodConn.AttachId);
            }

            await serverTask;
        }

        [Fact]
        public void AttachAckRequiresMatchingIdentityAndCompleteProcessIdentity()
        {
            var identity = Identity();
            string line = new JObject
            {
                ["gxmcp"] = "attach_ack",
                ["version"] = SharedWorkerConnection.ProtocolVersion,
                ["key"] = identity.Key,
                ["attachId"] = "attach-a",
                ["hostPid"] = 10,
                ["hostStartTimeUtcTicks"] = 11,
                ["workerPid"] = 12,
                ["workerStartTimeUtcTicks"] = 13,
                ["generation"] = 2,
                ["ready"] = true
            }.ToString(Newtonsoft.Json.Formatting.None);

            Assert.True(SharedWorkerConnection.TryParseAttachAck(line, identity, out var info, out var error));
            Assert.Empty(error);
            Assert.Equal("attach-a", info!.AttachId);
            Assert.Equal(12, info.WorkerPid);
            Assert.Equal(2, info.Generation);
            Assert.True(info.SdkReady);
        }

        [Fact]
        public void AttachAckRejectsDifferentIdentity()
        {
            var identity = Identity();
            string line = new JObject
            {
                ["gxmcp"] = "attach_ack",
                ["version"] = SharedWorkerConnection.ProtocolVersion,
                ["key"] = "wrong",
                ["attachId"] = "attach-a",
                ["hostPid"] = 10,
                ["hostStartTimeUtcTicks"] = 11,
                ["workerPid"] = 12,
                ["workerStartTimeUtcTicks"] = 13,
                ["generation"] = 2
            }.ToString(Newtonsoft.Json.Formatting.None);

            Assert.False(SharedWorkerConnection.TryParseAttachAck(line, identity, out _, out var error));
            Assert.Contains("identity", error, StringComparison.OrdinalIgnoreCase);
        }

        [Fact]
        public void ControlFrameDetectionDoesNotTreatJsonRpcAsHostControl()
        {
            Assert.True(SharedWorkerConnection.IsControlFrame(
                JObject.Parse("{\"gxmcp\":\"heartbeat_ack\"}"), "heartbeat_ack"));
            Assert.False(SharedWorkerConnection.IsControlFrame(
                JObject.Parse("{\"jsonrpc\":\"2.0\",\"method\":\"ping\"}"), "heartbeat_ack"));
        }
    }
}
