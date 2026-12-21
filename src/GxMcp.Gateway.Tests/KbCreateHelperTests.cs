using System;
using System.IO;
using System.Linq;
using System.Threading.Tasks;
using System.Xml.Linq;
using GxMcp.Gateway;
using Newtonsoft.Json.Linq;
using Xunit;

namespace GxMcp.Gateway.Tests
{
    [Collection("Gateway route state")]
    public class KbCreateHelperTests
    {
        [Fact]
        public async Task CreateKbAsync_MissingPath_ReturnsPathRequiredError()
        {
            var options = new KbCreateHelper.CreateOptions { Path = "" };
            var result = await KbCreateHelper.CreateKbAsync(
                options, null, "session1", false, null, null, null);

            Assert.Equal("Error", result["status"]?.ToString());
            Assert.Equal("PathRequired", result["code"]?.ToString());
        }

        [Fact]
        public async Task CreateKbAsync_InvalidPath_ReturnsInvalidPathError()
        {
            var options = new KbCreateHelper.CreateOptions { Path = "invalid\0path" };
            var result = await KbCreateHelper.CreateKbAsync(
                options, null, "session1", false, null, null, null);

            Assert.Equal("Error", result["status"]?.ToString());
            Assert.Equal("InvalidPath", result["code"]?.ToString());
        }

        [Fact]
        public async Task CreateKbAsync_DryRun_ReturnsPlanWithoutCreatingDirectory()
        {
            string tempDir = Path.Combine(Path.GetTempPath(), "gxmcp_test_create_" + Guid.NewGuid().ToString("N"));
            try
            {
                var options = new KbCreateHelper.CreateOptions
                {
                    Path = tempDir,
                    DryRun = true
                };

                var result = await KbCreateHelper.CreateKbAsync(
                    options, null, "session1", false, null, null, null);

                Assert.Equal("Plan", result["status"]?.ToString());
                Assert.True(result["dryRun"]?.Value<bool>());
                Assert.Equal(Path.GetFileName(tempDir).ToLowerInvariant(), result["alias"]?.ToString());
                Assert.Equal(Path.GetFileName(tempDir), result["name"]?.ToString());
                Assert.Equal($"(LocalDB)\\MSSQLLocalDB", result["dbServer"]?.ToString());
                Assert.Equal($"gx_kb_{Path.GetFileName(tempDir)}", result["dbName"]?.ToString());
                Assert.NotNull(result["plan"]);
                Assert.False(Directory.Exists(tempDir), "DryRun must not create the directory on disk.");
            }
            finally
            {
                if (Directory.Exists(tempDir)) Directory.Delete(tempDir, true);
            }
        }

        [Fact]
        public async Task CreateKbAsync_ExistingNonEmptyDirectory_ReturnsDirectoryNotEmptyError()
        {
            string tempDir = Path.Combine(Path.GetTempPath(), "gxmcp_test_nonempty_" + Guid.NewGuid().ToString("N"));
            try
            {
                Directory.CreateDirectory(tempDir);
                File.WriteAllText(Path.Combine(tempDir, "existing.txt"), "hello");

                var options = new KbCreateHelper.CreateOptions
                {
                    Path = tempDir
                };

                var result = await KbCreateHelper.CreateKbAsync(
                    options, null, "session1", false, null, null, null);

                Assert.Equal("Error", result["status"]?.ToString());
                Assert.Equal("DirectoryNotEmpty", result["code"]?.ToString());
            }
            finally
            {
                if (Directory.Exists(tempDir)) Directory.Delete(tempDir, true);
            }
        }

        [Fact]
        public async Task CreateKbAsync_ExplicitOptions_RespectedInPlan()
        {
            string targetPath = @"C:\FakeKbs\CustomKb";
            var options = new KbCreateHelper.CreateOptions
            {
                Path = targetPath,
                Name = "MyCustomName",
                Alias = "myalias",
                DbServer = "CUSTOM_SERVER",
                DbName = "custom_db",
                DbUser = "sa",
                DbPassword = "secret" + "Password123!",
                DryRun = true
            };

            var result = await KbCreateHelper.CreateKbAsync(
                options, null, "session1", false, null, null, null);

            Assert.Equal("Plan", result["status"]?.ToString());
            Assert.Equal("MyCustomName", result["name"]?.ToString());
            Assert.Equal("myalias", result["alias"]?.ToString());
            Assert.Equal("CUSTOM_SERVER", result["dbServer"]?.ToString());
            Assert.Equal("custom_db", result["dbName"]?.ToString());
            Assert.NotNull(result["plan"]);
            var plan = result["plan"] as JObject;
            Assert.NotNull(plan);
            Assert.Equal("sa", plan?["dbUser"]?.ToString());
        }

        [Theory]
        [InlineData(false)]
        [InlineData(true)]
        public async Task CreateKbAsync_UntrustedLocalSdkPath_ReturnsSdkPathNotAllowedAndCreatesNothing(bool dryRun)
        {
            string root = Path.Combine(Path.GetTempPath(), "gxmcp_test_untrusted_sdk_" + Guid.NewGuid().ToString("N"));
            string untrustedSdk = Path.Combine(root, "attacker-sdk");
            string allowedSdk = Path.Combine(root, "allowed-sdk");
            string targetKb = Path.Combine(root, "NewKb");
            try
            {
                Directory.CreateDirectory(untrustedSdk);
                Directory.CreateDirectory(allowedSdk);
                File.WriteAllText(Path.Combine(untrustedSdk, "Genexus.MsBuild.Tasks.dll"), "fake");
                File.WriteAllText(Path.Combine(untrustedSdk, "Genexus.Tasks.targets"), "<Project />");

                var config = new Configuration
                {
                    GeneXus = new GeneXusConfig { InstallationPath = allowedSdk }
                };

                var options = new KbCreateHelper.CreateOptions
                {
                    Path = targetKb,
                    SdkPath = untrustedSdk,
                    DryRun = dryRun
                };

                var result = await KbCreateHelper.CreateKbAsync(
                    options, config, "session1", false, null, null, null);

                Assert.Equal("Error", result["status"]?.ToString());
                Assert.Equal("SdkPathNotAllowed", result["code"]?.ToString());
                Assert.False(Directory.Exists(targetKb), "Rejected sdkPath must never create the target KB directory.");
            }
            finally
            {
                if (Directory.Exists(root)) Directory.Delete(root, true);
            }
        }

        [Theory]
        [InlineData(@"\\attacker-server\share\gx18")]
        [InlineData("//attacker-server/share/gx18")]
        [InlineData(@"\\?\UNC\attacker-server\share\gx18")]
        [InlineData(@"..\relative-traversal\gx18")]
        [InlineData("relative/sdk/path")]
        public async Task CreateKbAsync_UncOrTraversalSdkPath_ReturnsInvalidSdkPath(string maliciousSdkPath)
        {
            string targetKb = Path.Combine(Path.GetTempPath(), "gxmcp_test_unc_sdk_" + Guid.NewGuid().ToString("N"));
            try
            {
                var options = new KbCreateHelper.CreateOptions
                {
                    Path = targetKb,
                    SdkPath = maliciousSdkPath,
                    DryRun = false
                };

                var result = await KbCreateHelper.CreateKbAsync(
                    options, null, "session1", false, null, null, null);

                Assert.Equal("Error", result["status"]?.ToString());
                Assert.Equal("InvalidSdkPath", result["code"]?.ToString());
                Assert.False(Directory.Exists(targetKb));
            }
            finally
            {
                if (Directory.Exists(targetKb)) Directory.Delete(targetKb, true);
            }
        }

        [Fact]
        public async Task CreateKbAsync_ConfiguredSdkPathAndConfiguredKbInstallRoot_AreAccepted()
        {
            string root = Path.Combine(Path.GetTempPath(), "gxmcp_test_allowed_sdk_" + Guid.NewGuid().ToString("N"));
            string mainSdk = Path.Combine(root, "gx18");
            string kbSdk = Path.Combine(root, "gx17");
            string targetKb = Path.Combine(root, "NewKb");
            try
            {
                Directory.CreateDirectory(Path.Combine(mainSdk, "Templates"));
                Directory.CreateDirectory(Path.Combine(kbSdk, "Templates"));
                File.WriteAllText(Path.Combine(mainSdk, "Templates", "netcore.kbtemplate"), "");
                File.WriteAllText(Path.Combine(kbSdk, "Templates", "csharp.kbtemplate"), "");

                var config = new Configuration
                {
                    GeneXus = new GeneXusConfig { InstallationPath = mainSdk },
                    Environment = new EnvironmentConfig()
                };
                config.Environment.KBs.Add(new KbEntry
                {
                    Alias = "legacy",
                    Path = Path.Combine(root, "LegacyKb"),
                    InstallationPath = kbSdk
                });

                var mainResult = await KbCreateHelper.CreateKbAsync(
                    new KbCreateHelper.CreateOptions { Path = targetKb, SdkPath = mainSdk + Path.DirectorySeparatorChar, DryRun = true },
                    config, "session1", false, null, null, null);
                Assert.Equal("Plan", mainResult["status"]?.ToString());
                Assert.Equal(Path.GetFullPath(mainSdk), mainResult["sdkPath"]?.ToString());

                var kbRootResult = await KbCreateHelper.CreateKbAsync(
                    new KbCreateHelper.CreateOptions { Path = targetKb, SdkPath = kbSdk, DryRun = true },
                    config, "session1", false, null, null, null);
                Assert.Equal("Plan", kbRootResult["status"]?.ToString());
                Assert.Equal(Path.GetFullPath(kbSdk), kbRootResult["sdkPath"]?.ToString());
            }
            finally
            {
                if (Directory.Exists(root)) Directory.Delete(root, true);
            }
        }

        [Theory]
        [InlineData(@"\\attacker\share\evil.kbtemplate")]
        [InlineData("//attacker/share/evil.kbtemplate")]
        [InlineData(@"..\..\outside.kbtemplate")]
        [InlineData("csharp/../../outside.kbtemplate")]
        public async Task CreateKbAsync_UncOrTraversalTemplate_ReturnsInvalidTemplatePath(string maliciousTemplate)
        {
            string root = Path.Combine(Path.GetTempPath(), "gxmcp_test_bad_tpl_" + Guid.NewGuid().ToString("N"));
            string sdkDir = Path.Combine(root, "gx18");
            string targetKb = Path.Combine(root, "NewKb");
            try
            {
                Directory.CreateDirectory(Path.Combine(sdkDir, "Templates"));
                var config = new Configuration { GeneXus = new GeneXusConfig { InstallationPath = sdkDir } };

                var result = await KbCreateHelper.CreateKbAsync(
                    new KbCreateHelper.CreateOptions
                    {
                        Path = targetKb,
                        SdkPath = sdkDir,
                        Template = maliciousTemplate,
                        DryRun = true
                    },
                    config, "session1", false, null, null, null);

                Assert.Equal("Error", result["status"]?.ToString());
                Assert.Equal("InvalidTemplatePath", result["code"]?.ToString());
            }
            finally
            {
                if (Directory.Exists(root)) Directory.Delete(root, true);
            }
        }

        [Fact]
        public async Task CreateKbAsync_RootedTemplateOutsideSdkTemplatesDir_ReturnsInvalidTemplatePath()
        {
            string root = Path.Combine(Path.GetTempPath(), "gxmcp_test_outside_tpl_" + Guid.NewGuid().ToString("N"));
            string sdkDir = Path.Combine(root, "gx18");
            string outsideTemplate = Path.Combine(root, "outside.kbtemplate");
            string targetKb = Path.Combine(root, "NewKb");
            try
            {
                Directory.CreateDirectory(Path.Combine(sdkDir, "Templates"));
                File.WriteAllText(outsideTemplate, "");
                var config = new Configuration { GeneXus = new GeneXusConfig { InstallationPath = sdkDir } };

                var result = await KbCreateHelper.CreateKbAsync(
                    new KbCreateHelper.CreateOptions
                    {
                        Path = targetKb,
                        SdkPath = sdkDir,
                        Template = outsideTemplate,
                        DryRun = true
                    },
                    config, "session1", false, null, null, null);

                Assert.Equal("Error", result["status"]?.ToString());
                Assert.Equal("InvalidTemplatePath", result["code"]?.ToString());
            }
            finally
            {
                if (Directory.Exists(root)) Directory.Delete(root, true);
            }
        }

        [Fact]
        public void BuildCreateProjectXml_EscapesSpecialXmlCharactersAndPreventsElementInjection()
        {
            string maliciousTargets = @"C:\SDK\a"" /><Target Name=""Pwn""><Exec Command=""calc"" /></Target><Import Project=""b&<>'";
            string maliciousTasks = @"C:\SDK\tasks"" & <evil>.dll";

            string xml = KbCreateHelper.BuildCreateProjectXml(maliciousTargets, maliciousTasks);

            XDocument parsed = XDocument.Parse(xml);
            XNamespace ns = "http://schemas.microsoft.com/developer/msbuild/2003";

            Assert.Equal(ns + "Project", parsed.Root?.Name);
            var imports = parsed.Root!.Elements(ns + "Import").ToList();
            var usingTasks = parsed.Root.Elements(ns + "UsingTask").ToList();
            var targets = parsed.Root.Elements(ns + "Target").ToList();

            Assert.Single(imports);
            Assert.Single(usingTasks);
            Assert.Single(targets);
            Assert.Empty(parsed.Descendants(ns + "Exec"));
            Assert.Equal(maliciousTargets, imports[0].Attribute("Project")?.Value);
            Assert.Equal(maliciousTasks, usingTasks[0].Attribute("AssemblyFile")?.Value);
            Assert.Contains("&quot;", xml);
            Assert.Contains("&amp;", xml);
            Assert.Contains("&lt;", xml);
            Assert.Contains("&gt;", xml);
        }

        [Fact]
        public async Task Gateway_KbCreate_InReadOnlyMode_ReturnsWriteBlockedReadOnlyModeAndCreatesNothing()
        {
            string root = Path.Combine(Path.GetTempPath(), "gxmcp_test_ro_create_" + Guid.NewGuid().ToString("N"));
            string targetKb = Path.Combine(root, "NewKb");
            string configPath = Path.Combine(root, "config.json");
            Directory.CreateDirectory(root);
            File.WriteAllText(configPath, "{}");

            var config = new Configuration
            {
                Server = new ServerConfig { OpenOnlyConfiguredKbs = false },
                Environment = new EnvironmentConfig { ResolutionPolicy = "strict" }
            };

            ReadOnlyMode.Override.Value = ReadOnlyMode.Parse("1");
            try
            {
                using var routeScope = Program.ConfigureRouteStateForTest(config, configPath, handle => new WorkerProcess(config, handle));

                var response = await Program.ProcessMcpRequest(new JObject
                {
                    ["jsonrpc"] = "2.0",
                    ["id"] = "kb-create-ro",
                    ["method"] = "tools/call",
                    ["params"] = new JObject
                    {
                        ["name"] = "genexus_kb",
                        ["arguments"] = new JObject
                        {
                            ["action"] = "create",
                            ["path"] = targetKb
                        }
                    }
                }, "session-ro-" + Guid.NewGuid().ToString("N"));

                Assert.NotNull(response);
                Assert.True(response!.SelectToken("result.isError")?.Value<bool>());
                var payload = JObject.Parse(response.SelectToken("result.content[0].text")!.ToString());
                Assert.Equal("WriteBlockedReadOnlyMode", payload.SelectToken("$..code")?.ToString());
                Assert.False(Directory.Exists(targetKb));
            }
            finally
            {
                ReadOnlyMode.Override.Value = null;
                if (Directory.Exists(root)) Directory.Delete(root, true);
            }
        }

        [Fact]
        public async Task Gateway_KbCreate_InReadOnlyMode_AllowsDryRunPreview_StillRejectsUntrustedSdkPath()
        {
            string root = Path.Combine(Path.GetTempPath(), "gxmcp_test_ro_dryrun_" + Guid.NewGuid().ToString("N"));
            string targetKb = Path.Combine(root, "PreviewKb");
            string untrustedSdk = Path.Combine(root, "untrusted-sdk");
            string configPath = Path.Combine(root, "config.json");
            Directory.CreateDirectory(untrustedSdk);
            File.WriteAllText(configPath, "{}");

            var config = new Configuration
            {
                Server = new ServerConfig { OpenOnlyConfiguredKbs = false },
                Environment = new EnvironmentConfig { ResolutionPolicy = "strict" }
            };

            ReadOnlyMode.Override.Value = ReadOnlyMode.Parse("1");
            try
            {
                using var routeScope = Program.ConfigureRouteStateForTest(config, configPath, handle => new WorkerProcess(config, handle));

                var previewResponse = await Program.ProcessMcpRequest(new JObject
                {
                    ["jsonrpc"] = "2.0",
                    ["id"] = "kb-create-ro-dryrun",
                    ["method"] = "tools/call",
                    ["params"] = new JObject
                    {
                        ["name"] = "genexus_kb",
                        ["arguments"] = new JObject
                        {
                            ["action"] = "create",
                            ["path"] = targetKb,
                            ["dryRun"] = true
                        }
                    }
                }, "session-ro-dry-" + Guid.NewGuid().ToString("N"));

                Assert.NotNull(previewResponse);
                Assert.False(previewResponse!.SelectToken("result.isError")?.Value<bool>() ?? false, previewResponse.ToString());
                var previewPayload = JObject.Parse(previewResponse.SelectToken("result.content[0].text")!.ToString());
                Assert.Equal("Plan", previewPayload["status"]?.ToString());
                Assert.False(Directory.Exists(targetKb));

                var untrustedResponse = await Program.ProcessMcpRequest(new JObject
                {
                    ["jsonrpc"] = "2.0",
                    ["id"] = "kb-create-ro-dryrun-bad-sdk",
                    ["method"] = "tools/call",
                    ["params"] = new JObject
                    {
                        ["name"] = "genexus_kb",
                        ["arguments"] = new JObject
                        {
                            ["action"] = "create",
                            ["path"] = targetKb,
                            ["sdkPath"] = untrustedSdk,
                            ["dryRun"] = true
                        }
                    }
                }, "session-ro-dry-" + Guid.NewGuid().ToString("N"));

                Assert.NotNull(untrustedResponse);
                Assert.True(untrustedResponse!.SelectToken("result.isError")?.Value<bool>());
                var untrustedPayload = JObject.Parse(untrustedResponse.SelectToken("result.content[0].text")!.ToString());
                Assert.Equal("SdkPathNotAllowed", untrustedPayload["code"]?.ToString());
            }
            finally
            {
                ReadOnlyMode.Override.Value = null;
                if (Directory.Exists(root)) Directory.Delete(root, true);
            }
        }

        [Fact]
        public async Task Gateway_KbCreate_WithNonMatchingWriteKbAllowlist_ReturnsWriteBlockedKbNotAllowed()
        {
            string root = Path.Combine(Path.GetTempPath(), "gxmcp_test_allowlist_create_" + Guid.NewGuid().ToString("N"));
            string targetKb = Path.Combine(root, "ProductionKb");
            string configPath = Path.Combine(root, "config.json");
            Directory.CreateDirectory(root);
            File.WriteAllText(configPath, "{}");

            var config = new Configuration
            {
                Server = new ServerConfig { OpenOnlyConfiguredKbs = false },
                Environment = new EnvironmentConfig { ResolutionPolicy = "strict" }
            };

            WriteKbAllowlist.Override.Value = WriteKbAllowlist.Parse(Path.Combine(root, "*teste*"));
            try
            {
                using var routeScope = Program.ConfigureRouteStateForTest(config, configPath, handle => new WorkerProcess(config, handle));

                var response = await Program.ProcessMcpRequest(new JObject
                {
                    ["jsonrpc"] = "2.0",
                    ["id"] = "kb-create-allowlist",
                    ["method"] = "tools/call",
                    ["params"] = new JObject
                    {
                        ["name"] = "genexus_kb",
                        ["arguments"] = new JObject
                        {
                            ["action"] = "create",
                            ["path"] = targetKb
                        }
                    }
                }, "session-allow-" + Guid.NewGuid().ToString("N"));

                Assert.NotNull(response);
                Assert.True(response!.SelectToken("result.isError")?.Value<bool>());
                var payload = JObject.Parse(response.SelectToken("result.content[0].text")!.ToString());
                Assert.Equal("WriteBlockedKbNotAllowed", payload.SelectToken("$..code")?.ToString());
                Assert.False(Directory.Exists(targetKb));
            }
            finally
            {
                WriteKbAllowlist.Override.Value = null;
                if (Directory.Exists(root)) Directory.Delete(root, true);
            }
        }

        [Fact]
        public async Task Gateway_KbCreate_WithOpenOnlyConfiguredKbs_ReturnsKbOpenOnlyConfigured()
        {
            string root = Path.Combine(Path.GetTempPath(), "gxmcp_test_openonly_create_" + Guid.NewGuid().ToString("N"));
            string targetKb = Path.Combine(root, "AdHocNewKb");
            string configPath = Path.Combine(root, "config.json");
            Directory.CreateDirectory(root);
            File.WriteAllText(configPath, "{}");

            var config = new Configuration
            {
                Server = new ServerConfig { OpenOnlyConfiguredKbs = true },
                Environment = new EnvironmentConfig { ResolutionPolicy = "strict" }
            };
            config.Environment.KBs.Add(new KbEntry { Alias = "customer", Path = Path.Combine(root, "CustomerKB") });

            try
            {
                using var routeScope = Program.ConfigureRouteStateForTest(config, configPath, handle => new WorkerProcess(config, handle));

                var response = await Program.ProcessMcpRequest(new JObject
                {
                    ["jsonrpc"] = "2.0",
                    ["id"] = "kb-create-openonly",
                    ["method"] = "tools/call",
                    ["params"] = new JObject
                    {
                        ["name"] = "genexus_kb",
                        ["arguments"] = new JObject
                        {
                            ["action"] = "create",
                            ["path"] = targetKb
                        }
                    }
                }, "session-openonly-" + Guid.NewGuid().ToString("N"));

                Assert.NotNull(response);
                Assert.True(response!.SelectToken("result.isError")?.Value<bool>());
                var payload = JObject.Parse(response.SelectToken("result.content[0].text")!.ToString());
                Assert.Equal("KB_OPEN_ONLY_CONFIGURED", payload["code"]?.ToString());
                Assert.Equal("KB_OPEN_ONLY_CONFIGURED", payload["error"]?["code"]?.ToString());
                Assert.False(Directory.Exists(targetKb));
            }
            finally
            {
                if (Directory.Exists(root)) Directory.Delete(root, true);
            }
        }
    }
}
