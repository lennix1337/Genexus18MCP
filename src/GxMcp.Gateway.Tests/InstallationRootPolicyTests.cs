using System;
using System.Collections.Generic;
using System.IO;
using Newtonsoft.Json.Linq;
using Xunit;

namespace GxMcp.Gateway.Tests
{
    public sealed class InstallationRootPolicyTests : IDisposable
    {
        private readonly string _tempRoot;
        private readonly string _configuredGlobalRoot;
        private readonly string _configuredKbRoot;
        private readonly string _unconfiguredRoot;
        private readonly string _fakeWorkerExe;

        public InstallationRootPolicyTests()
        {
            _tempRoot = Path.Combine(Path.GetTempPath(), "gxmcp-install-root-" + Guid.NewGuid().ToString("N"));
            _configuredGlobalRoot = Path.Combine(_tempRoot, "GeneXus18");
            _configuredKbRoot = Path.Combine(_tempRoot, "GeneXus80");
            _unconfiguredRoot = Path.Combine(_tempRoot, "UntrustedSdk");
            _fakeWorkerExe = Path.Combine(_tempRoot, "GxMcp.Worker.exe");

            Directory.CreateDirectory(_configuredGlobalRoot);
            Directory.CreateDirectory(_configuredKbRoot);
            Directory.CreateDirectory(_unconfiguredRoot);
            File.WriteAllText(_fakeWorkerExe, string.Empty);
        }

        public void Dispose()
        {
            WorkerSdkCompatibilityProbe.FileVersionReader = null;
            try { Directory.Delete(_tempRoot, recursive: true); } catch { }
        }

        private Configuration CreateConfig()
        {
            return new Configuration
            {
                GeneXus = new GeneXusConfig
                {
                    InstallationPath = _configuredGlobalRoot,
                    WorkerExecutable = _fakeWorkerExe
                },
                Environment = new EnvironmentConfig
                {
                    KBs = new List<KbEntry>
                    {
                        new KbEntry
                        {
                            Alias = "legacy80",
                            Path = Path.Combine(_tempRoot, "KB80"),
                            Driver = "com-gxpublic",
                            Major = "8",
                            InstallationPath = _configuredKbRoot
                        }
                    }
                }
            };
        }

        [Fact]
        public void ValidateKbOpenOverrides_AcceptsConfiguredGlobalRoot_WithTrailingSeparator()
        {
            var config = CreateConfig();
            string withTrailing = _configuredGlobalRoot + Path.DirectorySeparatorChar;

            string? normalized = Program.ValidateKbOpenOverrides(null, withTrailing, null, config);

            Assert.Equal(Path.GetFullPath(_configuredGlobalRoot), normalized);
        }

        [Fact]
        public void ValidateKbOpenOverrides_AcceptsConfiguredPerKbRoot()
        {
            var config = CreateConfig();
            var handle = new KbHandle("legacy80", Path.Combine(_tempRoot, "KB80"));
            var args = new JObject
            {
                ["driver"] = "com-gxpublic",
                ["major"] = "8",
                ["installationPath"] = _configuredKbRoot + Path.DirectorySeparatorChar
            };

            KbHandle overridden = Program.ApplyKbOpenOverrides(handle, args, config);

            Assert.Equal(Path.GetFullPath(_configuredKbRoot), overridden.InstallationPath);
            Assert.Equal("com-gxpublic", overridden.Driver);
            Assert.Equal("8", overridden.Major);
        }

        [Fact]
        public void ValidateKbOpenOverrides_RejectsUnconfiguredLocalDirectory()
        {
            var config = CreateConfig();

            var ex = Assert.Throws<ArgumentException>(() =>
                Program.ValidateKbOpenOverrides(null, _unconfiguredRoot, null, config));

            Assert.Contains("config.json", ex.Message, StringComparison.OrdinalIgnoreCase);
            Assert.Contains("GeneXus.InstallationPath", ex.Message, StringComparison.Ordinal);
        }

        [Fact]
        public void ValidateKbOpenOverrides_RejectsSubdirectoryOfConfiguredRoot()
        {
            var config = CreateConfig();
            string subDir = Path.Combine(_configuredGlobalRoot, "Packages");
            Directory.CreateDirectory(subDir);

            var ex = Assert.Throws<ArgumentException>(() =>
                Program.ValidateKbOpenOverrides(null, subDir, null, config));

            Assert.Contains("config.json", ex.Message, StringComparison.OrdinalIgnoreCase);
        }

        [Theory]
        [InlineData(@"\\attacker\share\gx")]
        [InlineData("//attacker/share/gx")]
        [InlineData(@"\\?\UNC\attacker\share\gx")]
        public void ValidateKbOpenOverrides_RejectsUncPaths(string uncPath)
        {
            var config = CreateConfig();
            // Even if a misconfigured config contained a UNC entry, UNC must still be rejected.
            config.Environment!.KBs.Add(new KbEntry
            {
                Alias = "evil",
                Path = Path.Combine(_tempRoot, "EvilKB"),
                InstallationPath = uncPath
            });

            var ex = Assert.Throws<ArgumentException>(() =>
                Program.ValidateKbOpenOverrides(null, uncPath, null, config));

            Assert.Contains("UNC", ex.Message, StringComparison.OrdinalIgnoreCase);
        }

        [Theory]
        [InlineData(@"\\attacker\share\gx")]
        [InlineData("//attacker/share/gx")]
        public void WorkerSdkCompatibilityProbe_RejectsUncPaths(string uncPath)
        {
            var result = WorkerSdkCompatibilityProbe.Check(uncPath);

            Assert.False(result.IsCompatible);
            Assert.True(result.IsRejected);
            Assert.Equal("GXMCP_SDK_PATH_UNTRUSTED", result.Code);
        }

        [Fact]
        public void WorkerProcessStart_RejectsUnconfiguredInstallationPath()
        {
            var config = CreateConfig();
            var kb = new KbHandle("untrusted", Path.Combine(_tempRoot, "KB"), _unconfiguredRoot, "native-sdk", "18");
            var worker = new WorkerProcess(config, kb);
            try
            {
                var ex = Assert.Throws<InvalidOperationException>(() => worker.Start());
                Assert.Contains("GXMCP_SDK_PATH_UNTRUSTED", ex.Message, StringComparison.Ordinal);
                Assert.Contains("unconfigured-root", ex.Message, StringComparison.Ordinal);
            }
            finally
            {
                worker.Stop();
            }
        }

        [Theory]
        [InlineData(@"\\attacker\share\gx")]
        [InlineData("//attacker/share/gx")]
        public void WorkerProcessStart_RejectsUncInstallationPath(string uncPath)
        {
            var config = CreateConfig();
            var kb = new KbHandle("untrusted", Path.Combine(_tempRoot, "KB"), uncPath, "native-sdk", "18");
            var worker = new WorkerProcess(config, kb);
            try
            {
                var ex = Assert.Throws<InvalidOperationException>(() => worker.Start());
                Assert.Contains("GXMCP_SDK_PATH_UNTRUSTED", ex.Message, StringComparison.Ordinal);
                Assert.Contains("unc-not-allowed", ex.Message, StringComparison.Ordinal);
            }
            finally
            {
                worker.Stop();
            }
        }

        [Fact]
        public void WorkerProcessStart_RejectsUnavailableSdkProbeForNativeSdk()
        {
            var config = CreateConfig();
            // _configuredGlobalRoot exists and is configured, but has no GeneXus SDK anchor DLLs,
            // so WorkerSdkCompatibilityProbe returns status="unavailable".
            var kb = new KbHandle("empty-sdk", Path.Combine(_tempRoot, "KB"), _configuredGlobalRoot, "native-sdk", null);
            var worker = new WorkerProcess(config, kb);
            try
            {
                var ex = Assert.Throws<InvalidOperationException>(() => worker.Start());
                Assert.Contains("GXMCP_SDK_VERSION_UNDETECTED", ex.Message, StringComparison.Ordinal);
            }
            finally
            {
                worker.Stop();
            }
        }

        [Fact]
        public void SharedWorkerHostLauncher_StartHostProcess_RejectsUnconfiguredInstallationPath()
        {
            var config = CreateConfig();
            var kb = new KbHandle("untrusted", Path.Combine(_tempRoot, "KB"), _unconfiguredRoot, "native-sdk", "18");
            var request = new SharedWorkerHostStartRequest
            {
                Config = config,
                Kb = kb,
                WorkerPath = _fakeWorkerExe,
                InstallationPath = _unconfiguredRoot,
                Driver = "native-sdk",
                Major = "18"
            };

            var ex = Assert.Throws<InvalidOperationException>(() => SharedWorkerHostLauncher.StartHostProcess(request));
            Assert.Contains("GXMCP_SDK_PATH_UNTRUSTED", ex.Message, StringComparison.Ordinal);
            Assert.Contains("unconfigured-root", ex.Message, StringComparison.Ordinal);
        }

        [Fact]
        public void SharedWorkerHostLauncher_StartHostProcess_RejectsUncInstallationPath()
        {
            var config = CreateConfig();
            var kb = new KbHandle("untrusted", Path.Combine(_tempRoot, "KB"), @"\\attacker\share\gx", "native-sdk", "18");
            var request = new SharedWorkerHostStartRequest
            {
                Config = config,
                Kb = kb,
                WorkerPath = _fakeWorkerExe,
                InstallationPath = @"\\attacker\share\gx",
                Driver = "native-sdk",
                Major = "18"
            };

            var ex = Assert.Throws<InvalidOperationException>(() => SharedWorkerHostLauncher.StartHostProcess(request));
            Assert.Contains("GXMCP_SDK_PATH_UNTRUSTED", ex.Message, StringComparison.Ordinal);
            Assert.Contains("unc-not-allowed", ex.Message, StringComparison.Ordinal);
        }
    }
}
