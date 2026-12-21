using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Threading.Tasks;
using GxMcp.Gateway;
using Newtonsoft.Json.Linq;
using Xunit;

namespace GxMcp.Gateway.Tests
{
    [Collection("Gateway route state")]
    public sealed class GatewayPolicyAndKbPathGuardsTests : IDisposable
    {
        private readonly string _directory = Path.Combine(
            Path.GetTempPath(),
            "gxmcp-gateway-policy-" + Guid.NewGuid().ToString("N"));
        private readonly List<IDisposable> _disposables = new();
        private readonly string _session = "gateway-policy-" + Guid.NewGuid().ToString("N");

        public GatewayPolicyAndKbPathGuardsTests()
        {
            Directory.CreateDirectory(_directory);
        }

        private string CreatePlausibleKb(string name, bool withSampleObject = false)
        {
            string kbPath = Path.Combine(_directory, name);
            Directory.CreateDirectory(kbPath);
            File.WriteAllText(Path.Combine(kbPath, name + ".gxw"), "");
            Directory.CreateDirectory(Path.Combine(kbPath, "Objects"));
            if (withSampleObject)
            {
                string objDir = Path.Combine(kbPath, "Objects", "Procedure", "SampleProc");
                Directory.CreateDirectory(objDir);
                File.WriteAllText(Path.Combine(objDir, "Source.txt"), "// sample " + name);
            }
            return kbPath;
        }

        private string CreateNonKbDirectory(string name)
        {
            string dirPath = Path.Combine(_directory, name);
            Directory.CreateDirectory(dirPath);
            File.WriteAllText(Path.Combine(dirPath, "notes.txt"), "not a kb");
            return dirPath;
        }

        private const string SdkReady = "{\"jsonrpc\":\"2.0\",\"method\":\"notifications/worker/sdk_ready\"}";

        private (Configuration Config, string ConfigDir, string SourceKb, string TargetKb) StartGateway(
            bool openOnlyConfiguredKbs = false)
        {
            Program.ResetIndexStateMirrorForTest();
            Program.IndexBootstrapTriggerForTest = () => { };

            string sourceKb = CreatePlausibleKb("SourceKB", withSampleObject: true);
            string targetKb = CreatePlausibleKb("TargetKB", withSampleObject: false);
            string configPath = Path.Combine(_directory, "config.json");
            File.WriteAllText(configPath, "{}");

            var config = new Configuration
            {
                Server = new ServerConfig
                {
                    OpenOnlyConfiguredKbs = openOnlyConfiguredKbs
                },
                Environment = new EnvironmentConfig
                {
                    ResolutionPolicy = "strict",
                    DefaultKb = "source",
                    KBPath = sourceKb
                }
            };
            config.Environment.KBs.Add(new KbEntry { Alias = "source", Path = sourceKb });
            config.Environment.KBs.Add(new KbEntry { Alias = "target", Path = targetKb });

            _disposables.Add(Program.ConfigureRouteStateForTest(config, configPath, handle =>
            {
                var worker = new WorkerProcess(config, handle);
                worker.SetProcessStateForTest(alive: true, exitConfirmed: false);
                worker.FakeWorkerForTest = rpc => new JObject
                {
                    ["jsonrpc"] = "2.0",
                    ["id"] = rpc["id"],
                    ["result"] = new JObject { ["status"] = "Success" }
                };
                worker.HandleWorkerRpcResponseForTest(SdkReady);
                return worker;
            }));
            _disposables.Add(Program.AttachWorkerResponseRoutingForTest());

            return (config, _directory, sourceKb, targetKb);
        }

        private async Task SelectSessionKbAsync(string alias)
        {
            var openResp = await CallToolAsync("genexus_kb", new JObject { ["action"] = "open", ["alias"] = alias });
            AssertToolSucceeded(openResp);
            var selectResp = await CallToolAsync("genexus_kb", new JObject { ["action"] = "select", ["alias"] = alias });
            AssertToolSucceeded(selectResp);
        }

        private async Task<JObject> CallToolAsync(string toolName, JObject arguments)
        {
            var response = await Program.ProcessMcpRequest(new JObject
            {
                ["jsonrpc"] = "2.0",
                ["id"] = "policy-" + Guid.NewGuid().ToString("N"),
                ["method"] = "tools/call",
                ["params"] = new JObject
                {
                    ["name"] = toolName,
                    ["arguments"] = arguments
                }
            }, _session);
            Assert.NotNull(response);
            return response!;
        }

        private static void AssertToolSucceeded(JObject response)
        {
            Assert.True(response["error"] == null, $"Unexpected JSON-RPC error: {response}");
            Assert.False(response["result"]?["isError"]?.Value<bool>() ?? false, response.ToString());
        }

        private static void AssertToolFailed(JObject response)
        {
            Assert.True(response["error"] == null, $"Expected tool error envelope, got JSON-RPC error: {response}");
            Assert.True(response["result"]?["isError"]?.Value<bool>() == true, response.ToString());
        }

        private static JObject ParseToolPayload(JObject response)
        {
            string? text = response.SelectToken("result.content[0].text")?.ToString();
            Assert.False(string.IsNullOrWhiteSpace(text), $"Expected tool text content in response: {response}");
            return JObject.Parse(text!);
        }

        [Fact]
        public async Task ReadOnlyMode_BlocksSandboxCreateAndRemove_WithoutTouchingFilesystem()
        {
            var (_, configDir, _, _) = StartGateway();
            await SelectSessionKbAsync("source");
            string sandboxRoot = Path.Combine(configDir, "sandboxes");
            string existingSandbox = Path.Combine(sandboxRoot, "keep-me");
            Directory.CreateDirectory(existingSandbox);
            string markerFile = Path.Combine(existingSandbox, "marker.txt");
            File.WriteAllText(markerFile, "keep");

            ReadOnlyMode.Override.Value = ReadOnlyMode.Parse("1");
            try
            {
                var createResp = await CallToolAsync("genexus_sandbox", new JObject
                {
                    ["action"] = "create",
                    ["name"] = "blocked-box",
                    ["from"] = "source"
                });
                Assert.True(createResp["result"]?["isError"]?.Value<bool>() == true, createResp.ToString());
                var createPayload = ParseToolPayload(createResp);
                Assert.Equal("WriteBlockedReadOnlyMode", createPayload["code"]?.ToString());
                Assert.False(createPayload["wrote"]?.Value<bool>() ?? true);
                Assert.False(createPayload["persisted"]?.Value<bool>() ?? true);
                Assert.False(Directory.Exists(Path.Combine(sandboxRoot, "blocked-box")));

                var removeResp = await CallToolAsync("genexus_sandbox", new JObject
                {
                    ["action"] = "remove",
                    ["name"] = "keep-me"
                });
                Assert.True(removeResp["result"]?["isError"]?.Value<bool>() == true, removeResp.ToString());
                var removePayload = ParseToolPayload(removeResp);
                Assert.Equal("WriteBlockedReadOnlyMode", removePayload["code"]?.ToString());
                Assert.False(removePayload["wrote"]?.Value<bool>() ?? true);
                Assert.True(File.Exists(markerFile));
            }
            finally
            {
                ReadOnlyMode.Override.Value = null;
            }
        }

        [Fact]
        public async Task ReadOnlyMode_BlocksKbImportAndWorkerReload_WithoutModifyingTargetKb()
        {
            var (_, _, _, targetKb) = StartGateway();
            await SelectSessionKbAsync("source");

            ReadOnlyMode.Override.Value = ReadOnlyMode.Parse("1");
            try
            {
                var importResp = await CallToolAsync("genexus_kb_import", new JObject
                {
                    ["from"] = "source",
                    ["to"] = "target",
                    ["type"] = "Procedure",
                    ["name"] = "SampleProc"
                });
                Assert.True(importResp["result"]?["isError"]?.Value<bool>() == true, importResp.ToString());
                var importPayload = ParseToolPayload(importResp);
                Assert.Equal("WriteBlockedReadOnlyMode", importPayload["code"]?.ToString());
                Assert.False(importPayload["wrote"]?.Value<bool>() ?? true);
                Assert.False(Directory.Exists(Path.Combine(targetKb, "Objects", "Procedure", "SampleProc")));

                var reloadResp = await CallToolAsync("genexus_worker_reload", new JObject());
                Assert.True(reloadResp["result"]?["isError"]?.Value<bool>() == true, reloadResp.ToString());
                var reloadPayload = ParseToolPayload(reloadResp);
                Assert.Equal("WriteBlockedReadOnlyMode", reloadPayload["code"]?.ToString());
            }
            finally
            {
                ReadOnlyMode.Override.Value = null;
            }
        }

        [Fact]
        public async Task ReadOnlyMode_AllowsReadOnlyGatewayTools_IncludingKbDiff()
        {
            StartGateway();
            await SelectSessionKbAsync("source");

            ReadOnlyMode.Override.Value = ReadOnlyMode.Parse("1");
            try
            {
                var whoami = await CallToolAsync("genexus_whoami", new JObject());
                AssertToolSucceeded(whoami);

                var kbList = await CallToolAsync("genexus_kb", new JObject { ["action"] = "list" });
                AssertToolSucceeded(kbList);

                var telemetry = await CallToolAsync("genexus_telemetry", new JObject { ["action"] = "executions" });
                AssertToolSucceeded(telemetry);

                var diff = await CallToolAsync("genexus_kb_diff", new JObject
                {
                    ["kbA"] = "source",
                    ["kbB"] = "target"
                });
                AssertToolSucceeded(diff);
                var diffPayload = ParseToolPayload(diff);
                Assert.NotNull(diffPayload["onlyInA"]);
            }
            finally
            {
                ReadOnlyMode.Override.Value = null;
            }
        }

        [Fact]
        public async Task OpenOnlyConfiguredKbs_RefusesUnconfiguredPathsAndAliases_InSandboxDiffAndImport()
        {
            var (_, configDir, _, targetKb) = StartGateway(openOnlyConfiguredKbs: true);
            await SelectSessionKbAsync("source");
            string unconfiguredKb = CreatePlausibleKb("UnconfiguredKB", withSampleObject: true);

            // genexus_sandbox: unconfigured path and unconfigured alias
            var sandboxPathResp = await CallToolAsync("genexus_sandbox", new JObject
            {
                ["action"] = "create",
                ["name"] = "unconfigured-box",
                ["from"] = unconfiguredKb
            });
            AssertOpenOnlyConfiguredError(sandboxPathResp);
            Assert.False(Directory.Exists(Path.Combine(configDir, "sandboxes", "unconfigured-box")));

            var sandboxAliasResp = await CallToolAsync("genexus_sandbox", new JObject
            {
                ["action"] = "create",
                ["name"] = "unknown-alias-box",
                ["from"] = "not-declared"
            });
            AssertOpenOnlyConfiguredError(sandboxAliasResp);

            // genexus_kb_diff: unconfigured kbA and unconfigured kbB
            var diffAResp = await CallToolAsync("genexus_kb_diff", new JObject
            {
                ["kbA"] = unconfiguredKb,
                ["kbB"] = "target"
            });
            AssertOpenOnlyConfiguredError(diffAResp);

            var diffBResp = await CallToolAsync("genexus_kb_diff", new JObject
            {
                ["kbA"] = "source",
                ["kbB"] = unconfiguredKb
            });
            AssertOpenOnlyConfiguredError(diffBResp);

            // genexus_kb_import: unconfigured from and unconfigured to
            var importFromResp = await CallToolAsync("genexus_kb_import", new JObject
            {
                ["from"] = unconfiguredKb,
                ["to"] = "target",
                ["type"] = "Procedure",
                ["name"] = "SampleProc"
            });
            AssertOpenOnlyConfiguredError(importFromResp);
            Assert.False(Directory.Exists(Path.Combine(targetKb, "Objects", "Procedure", "SampleProc")));

            var importToResp = await CallToolAsync("genexus_kb_import", new JObject
            {
                ["from"] = "source",
                ["to"] = unconfiguredKb,
                ["type"] = "Procedure",
                ["name"] = "SampleProc"
            });
            AssertOpenOnlyConfiguredError(importToResp);
        }

        [Fact]
        public async Task OpenOnlyConfiguredKbs_AllowsDeclaredAliases_InDiffSandboxAndImport()
        {
            var (_, configDir, _, targetKb) = StartGateway(openOnlyConfiguredKbs: true);
            await SelectSessionKbAsync("source");

            var diffResp = await CallToolAsync("genexus_kb_diff", new JObject
            {
                ["kbA"] = "source",
                ["kbB"] = "target"
            });
            AssertToolSucceeded(diffResp);

            var sandboxResp = await CallToolAsync("genexus_sandbox", new JObject
            {
                ["action"] = "create",
                ["name"] = "allowed-alias-box",
                ["from"] = "source"
            });
            AssertToolSucceeded(sandboxResp);
            Assert.True(Directory.Exists(Path.Combine(configDir, "sandboxes", "allowed-alias-box")));

            var importResp = await CallToolAsync("genexus_kb_import", new JObject
            {
                ["from"] = "source",
                ["to"] = "target",
                ["type"] = "Procedure",
                ["name"] = "SampleProc"
            });
            AssertToolSucceeded(importResp);
            Assert.True(File.Exists(Path.Combine(targetKb, "Objects", "Procedure", "SampleProc", "Source.txt")));
        }

        [Fact]
        public async Task NonKbDirectory_IsRejectedEvenWhenOpenOnlyConfiguredKbsIsFalse()
        {
            var (_, configDir, sourceKb, _) = StartGateway(openOnlyConfiguredKbs: false);
            await SelectSessionKbAsync("source");
            string nonKbDir = CreateNonKbDirectory("PlainFolder");
            string plausibleAdHocKb = CreatePlausibleKb("AdHocKB", withSampleObject: false);

            var sandboxResp = await CallToolAsync("genexus_sandbox", new JObject
            {
                ["action"] = "create",
                ["name"] = "non-kb-box",
                ["from"] = nonKbDir
            });
            Assert.True(sandboxResp["result"]?["isError"]?.Value<bool>() == true, sandboxResp.ToString());
            Assert.False(Directory.Exists(Path.Combine(configDir, "sandboxes", "non-kb-box")));

            var diffAResp = await CallToolAsync("genexus_kb_diff", new JObject
            {
                ["kbA"] = nonKbDir,
                ["kbB"] = sourceKb
            });
            Assert.True(diffAResp["result"]?["isError"]?.Value<bool>() == true, diffAResp.ToString());

            var diffBResp = await CallToolAsync("genexus_kb_diff", new JObject
            {
                ["kbA"] = sourceKb,
                ["kbB"] = nonKbDir
            });
            Assert.True(diffBResp["result"]?["isError"]?.Value<bool>() == true, diffBResp.ToString());

            var importFromResp = await CallToolAsync("genexus_kb_import", new JObject
            {
                ["from"] = nonKbDir,
                ["to"] = plausibleAdHocKb,
                ["type"] = "Procedure",
                ["name"] = "SampleProc"
            });
            Assert.True(importFromResp["result"]?["isError"]?.Value<bool>() == true, importFromResp.ToString());

            var importToResp = await CallToolAsync("genexus_kb_import", new JObject
            {
                ["from"] = sourceKb,
                ["to"] = nonKbDir,
                ["type"] = "Procedure",
                ["name"] = "SampleProc"
            });
            Assert.True(importToResp["result"]?["isError"]?.Value<bool>() == true, importToResp.ToString());
            Assert.False(Directory.Exists(Path.Combine(nonKbDir, "Objects", "Procedure", "SampleProc")));

            // Plausible KB literal paths still work when OpenOnlyConfiguredKbs is false.
            var allowedDiff = await CallToolAsync("genexus_kb_diff", new JObject
            {
                ["kbA"] = sourceKb,
                ["kbB"] = plausibleAdHocKb
            });
            Assert.False(allowedDiff["result"]?["isError"]?.Value<bool>() ?? false, allowedDiff.ToString());
        }

        [Fact]
        public async Task WriteKbAllowlist_BlocksDisallowedTargetInKbImport_AndAllowsMatchingTarget()
        {
            var (_, _, _, targetKb) = StartGateway(openOnlyConfiguredKbs: false);
            await SelectSessionKbAsync("source");
            string allowedKb = CreatePlausibleKb("AllowedTargetKB", withSampleObject: false);

            WriteKbAllowlist.Override.Value = WriteKbAllowlist.Parse(allowedKb);
            try
            {
                var refused = await CallToolAsync("genexus_kb_import", new JObject
                {
                    ["from"] = "source",
                    ["to"] = "target",
                    ["type"] = "Procedure",
                    ["name"] = "SampleProc"
                });
                Assert.True(refused["result"]?["isError"]?.Value<bool>() == true, refused.ToString());
                var refusedPayload = ParseToolPayload(refused);
                Assert.Equal("WriteBlockedKbNotAllowed", refusedPayload["code"]?.ToString());
                Assert.False(refusedPayload["wrote"]?.Value<bool>() ?? true);
                Assert.False(refusedPayload["persisted"]?.Value<bool>() ?? true);
                Assert.False(Directory.Exists(Path.Combine(targetKb, "Objects", "Procedure", "SampleProc")));

                var allowed = await CallToolAsync("genexus_kb_import", new JObject
                {
                    ["from"] = "source",
                    ["to"] = allowedKb,
                    ["type"] = "Procedure",
                    ["name"] = "SampleProc"
                });
                Assert.False(allowed["result"]?["isError"]?.Value<bool>() ?? false, allowed.ToString());
                Assert.True(File.Exists(Path.Combine(allowedKb, "Objects", "Procedure", "SampleProc", "Source.txt")));
            }
            finally
            {
                WriteKbAllowlist.Override.Value = null;
            }
        }

        [Fact]
        public async Task WriteKbAllowlist_BlocksDisallowedSandboxCreateAndRemove_AndAllowsWhenSandboxRootMatches()
        {
            var (_, configDir, _, _) = StartGateway(openOnlyConfiguredKbs: false);
            await SelectSessionKbAsync("source");
            string sandboxRoot = Path.Combine(configDir, "sandboxes");
            string existingSandbox = Path.Combine(sandboxRoot, "existing-box");
            Directory.CreateDirectory(existingSandbox);
            string markerFile = Path.Combine(existingSandbox, "keep.txt");
            File.WriteAllText(markerFile, "keep");

            WriteKbAllowlist.Override.Value = WriteKbAllowlist.Parse(Path.Combine(_directory, "OnlyOtherDir", "*"));
            try
            {
                var createRefused = await CallToolAsync("genexus_sandbox", new JObject
                {
                    ["action"] = "create",
                    ["name"] = "disallowed-box",
                    ["from"] = "source"
                });
                Assert.True(createRefused["result"]?["isError"]?.Value<bool>() == true, createRefused.ToString());
                var createPayload = ParseToolPayload(createRefused);
                Assert.Equal("WriteBlockedKbNotAllowed", createPayload["code"]?.ToString());
                Assert.False(createPayload["wrote"]?.Value<bool>() ?? true);
                Assert.False(Directory.Exists(Path.Combine(sandboxRoot, "disallowed-box")));

                var removeRefused = await CallToolAsync("genexus_sandbox", new JObject
                {
                    ["action"] = "remove",
                    ["name"] = "existing-box"
                });
                Assert.True(removeRefused["result"]?["isError"]?.Value<bool>() == true, removeRefused.ToString());
                var removePayload = ParseToolPayload(removeRefused);
                Assert.Equal("WriteBlockedKbNotAllowed", removePayload["code"]?.ToString());
                Assert.True(File.Exists(markerFile));
            }
            finally
            {
                WriteKbAllowlist.Override.Value = null;
            }

            WriteKbAllowlist.Override.Value = WriteKbAllowlist.Parse(Path.Combine(sandboxRoot, "*"));
            try
            {
                var createAllowed = await CallToolAsync("genexus_sandbox", new JObject
                {
                    ["action"] = "create",
                    ["name"] = "allowed-box",
                    ["from"] = "source"
                });
                Assert.False(createAllowed["result"]?["isError"]?.Value<bool>() ?? false, createAllowed.ToString());
                Assert.True(Directory.Exists(Path.Combine(sandboxRoot, "allowed-box")));

                var removeAllowed = await CallToolAsync("genexus_sandbox", new JObject
                {
                    ["action"] = "remove",
                    ["name"] = "allowed-box"
                });
                Assert.False(removeAllowed["result"]?["isError"]?.Value<bool>() ?? false, removeAllowed.ToString());
                Assert.False(Directory.Exists(Path.Combine(sandboxRoot, "allowed-box")));
            }
            finally
            {
                WriteKbAllowlist.Override.Value = null;
            }
        }

        private static void AssertOpenOnlyConfiguredError(JObject response)
        {
            AssertToolFailed(response);
            var payload = ParseToolPayload(response);
            Assert.Equal("KB_OPEN_ONLY_CONFIGURED", payload["code"]?.ToString());
            Assert.Equal("KB_OPEN_ONLY_CONFIGURED", payload["error"]?["code"]?.ToString());
            var aliases = payload["configuredAliases"]?.Values<string>().ToArray() ?? Array.Empty<string>();
            Assert.Contains("source", aliases);
            Assert.Contains("target", aliases);
        }

        public void Dispose()
        {
            ReadOnlyMode.Override.Value = null;
            WriteKbAllowlist.Override.Value = null;
            Program.ClearSessionSelectedKb(_session);
            Program.IndexBootstrapTriggerForTest = null;
            for (int i = _disposables.Count - 1; i >= 0; i--)
                _disposables[i].Dispose();
            try { Directory.Delete(_directory, true); } catch { }
        }
    }
}
