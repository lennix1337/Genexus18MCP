using System;
using System.IO;
using Xunit;
using GxMcp.Gateway;

namespace GxMcp.Gateway.Tests
{
    // Self-updater (corporate fixed-path Squirrel-style update). The file-swap and
    // download paths mutate the real install dir / network, so they aren't unit
    // tested here; we cover the pure decision pieces: staged-payload validation
    // (what makes a downloaded tree safe to apply) and version comparison (which
    // gates both staging and apply).
    public class SelfUpdaterTests
    {
        [Fact]
        public void StagedPayloadValid_RequiresBothBinaries()
        {
            string root = Path.Combine(Path.GetTempPath(), "gxmcp-staged-" + Guid.NewGuid().ToString("N"));
            try
            {
                Directory.CreateDirectory(Path.Combine(root, "worker"));

                Assert.False(SelfUpdater.StagedPayloadValid(root), "empty tree is not valid");

                File.WriteAllText(Path.Combine(root, "GxMcp.Gateway.exe"), "x");
                Assert.False(SelfUpdater.StagedPayloadValid(root), "gateway alone is not valid (worker missing)");

                File.WriteAllText(Path.Combine(root, "worker", "GxMcp.Worker.exe"), "x");
                Assert.True(SelfUpdater.StagedPayloadValid(root), "both binaries present => valid");
            }
            finally
            {
                try { Directory.Delete(root, recursive: true); } catch { }
            }
        }

        [Fact]
        public void StagedPayloadValid_FalseForMissingDir()
        {
            string root = Path.Combine(Path.GetTempPath(), "gxmcp-staged-missing-" + Guid.NewGuid().ToString("N"));
            Assert.False(SelfUpdater.StagedPayloadValid(root));
        }

        [Theory]
        [InlineData("2.8.4", "2.8.3", 1)]
        [InlineData("v2.9.0", "2.8.9", 1)]
        [InlineData("2.8.3", "2.8.3", 0)]
        [InlineData("2.8.2", "2.8.3", -1)]
        public void CompareSemver_GatesStageAndApply(string a, string b, int expectedSign)
        {
            int r = UpdateNotifier.CompareSemver(a, b);
            Assert.Equal(expectedSign, Math.Sign(r));
        }

        // End-to-end swap against a temp "install" dir: stage a newer build and
        // confirm ApplyStagedUpdate replaces the live files (gateway + worker +
        // sibling files), bumps version.txt, backs the old ones up, and clears
        // .staged. This exercises the real move/backup ordering — the only part not
        // covered is rename-self of the *running* exe (here it's an inert stub).
        [Fact]
        public void ApplyStagedUpdate_SwapsFiles_BumpsVersion_ClearsStaging()
        {
            string install = Path.Combine(Path.GetTempPath(), "gxmcp-apply-" + Guid.NewGuid().ToString("N"));
            try
            {
                Directory.CreateDirectory(Path.Combine(install, "worker"));
                File.WriteAllText(Path.Combine(install, "GxMcp.Gateway.exe"), "OLD-GW");
                File.WriteAllText(Path.Combine(install, "worker", "GxMcp.Worker.exe"), "OLD-WK");
                File.WriteAllText(Path.Combine(install, "tool_definitions.json"), "OLD-TOOLS");
                File.WriteAllText(Path.Combine(install, "version.txt"), "v2.8.3");

                string staged = Path.Combine(install, ".staged");
                Directory.CreateDirectory(Path.Combine(staged, "worker"));
                File.WriteAllText(Path.Combine(staged, "GxMcp.Gateway.exe"), "NEW-GW");
                File.WriteAllText(Path.Combine(staged, "worker", "GxMcp.Worker.exe"), "NEW-WK");
                File.WriteAllText(Path.Combine(staged, "tool_definitions.json"), "NEW-TOOLS");
                File.WriteAllText(Path.Combine(staged, "staged.json"), "{\"version\":\"2.8.4\"}");

                bool applied = SelfUpdater.ApplyStagedUpdate(install);

                Assert.True(applied, "apply should succeed");
                Assert.Equal("NEW-GW", File.ReadAllText(Path.Combine(install, "GxMcp.Gateway.exe")));
                Assert.Equal("NEW-WK", File.ReadAllText(Path.Combine(install, "worker", "GxMcp.Worker.exe")));
                Assert.Equal("NEW-TOOLS", File.ReadAllText(Path.Combine(install, "tool_definitions.json")));
                Assert.Equal("v2.8.4", File.ReadAllText(Path.Combine(install, "version.txt")));
                Assert.False(Directory.Exists(staged), ".staged should be cleared after apply");
                // The previous binaries are kept as .old-* backups.
                Assert.Contains(Directory.GetFiles(install), f => f.Contains(".old-"));
            }
            finally
            {
                try { Directory.Delete(install, recursive: true); } catch { }
            }
        }

        [Fact]
        public void ApplyStagedUpdate_NoOp_WhenStagedNotNewer()
        {
            string install = Path.Combine(Path.GetTempPath(), "gxmcp-apply-noop-" + Guid.NewGuid().ToString("N"));
            try
            {
                Directory.CreateDirectory(Path.Combine(install, "worker"));
                File.WriteAllText(Path.Combine(install, "GxMcp.Gateway.exe"), "LIVE-GW");
                File.WriteAllText(Path.Combine(install, "worker", "GxMcp.Worker.exe"), "LIVE-WK");
                File.WriteAllText(Path.Combine(install, "version.txt"), "v2.8.4");

                string staged = Path.Combine(install, ".staged");
                Directory.CreateDirectory(Path.Combine(staged, "worker"));
                File.WriteAllText(Path.Combine(staged, "GxMcp.Gateway.exe"), "STALE-GW");
                File.WriteAllText(Path.Combine(staged, "worker", "GxMcp.Worker.exe"), "STALE-WK");
                File.WriteAllText(Path.Combine(staged, "staged.json"), "{\"version\":\"2.8.3\"}");

                bool applied = SelfUpdater.ApplyStagedUpdate(install);

                Assert.False(applied, "older staged version must not be applied");
                Assert.Equal("LIVE-GW", File.ReadAllText(Path.Combine(install, "GxMcp.Gateway.exe")));
                Assert.False(Directory.Exists(staged), "stale staged dir should be discarded");
            }
            finally
            {
                try { Directory.Delete(install, recursive: true); } catch { }
            }
        }

        // C4 regression: if moving the staged file in fails AFTER the live binary was
        // renamed to its .old-* backup, ReplaceFile must restore the backup (otherwise
        // the install is left with a MISSING binary) and rethrow.
        [Fact]
        public void ReplaceFile_RestoresBackup_WhenMoveOfNewFileFails()
        {
            string dir = Path.Combine(Path.GetTempPath(), "gxmcp-replace-" + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(dir);
            try
            {
                string dst = Path.Combine(dir, "GxMcp.Gateway.exe");
                File.WriteAllText(dst, "OLD");
                // src deliberately does not exist => File.Move(src, dst) throws after
                // dst has already been moved to its .old-* backup.
                string src = Path.Combine(dir, "staged", "GxMcp.Gateway.exe");

                Assert.Throws<FileNotFoundException>(() => SelfUpdater.ReplaceFile(src, dst, "20990101000000"));

                Assert.True(File.Exists(dst), "dst must be restored, never left missing");
                Assert.Equal("OLD", File.ReadAllText(dst));
                Assert.Empty(Directory.GetFiles(dir, "*.old-*"));
            }
            finally
            {
                try { Directory.Delete(dir, recursive: true); } catch { }
            }
        }

        [Theory]
        [InlineData("4.9.2")]
        [InlineData("v4.9.2")]
        [InlineData("V4.9.2")]
        [InlineData("0.0.1")]
        [InlineData("4.10.0-rc.1")]
        [InlineData("v4.10.0-beta.2")]
        [InlineData("4.10.0-alpha-1.0")]
        [InlineData("4.10.0+build.123")]
        [InlineData("v4.10.0-rc.1+sha.abcdef")]
        public void StrictSemver_AcceptsValidVersions(string version)
        {
            Assert.True(UpdateNotifier.IsValidSemver(version));
            Assert.NotNull(UpdateNotifier.ReleaseUrlFor(version));
        }

        [Theory]
        // Path traversal suffixes (CWE-22)
        [InlineData("9.9.9-rc.1/../../attacker/repo/releases/download/v1.0.0")]
        [InlineData("9.9.9/../../attacker/repo")]
        [InlineData("v9.9.9-../evil")]
        [InlineData("9.9.9-..\\evil")]
        // Extra dot segments
        [InlineData("9.9.9.0")]
        [InlineData("9.9.9.0/../../attacker/repo")]
        [InlineData("1.2.3.4")]
        // Query or fragment characters
        [InlineData("9.9.9?foo=bar")]
        [InlineData("9.9.9#frag")]
        [InlineData("9.9.9-rc.1?token=1")]
        [InlineData("9.9.9-rc.1#section")]
        // Other malformed forms
        [InlineData("")]
        [InlineData("   ")]
        [InlineData("4.9")]
        [InlineData("01.2.3")]
        [InlineData("1.02.3")]
        [InlineData("1.2.03")]
        [InlineData("4.9.2-01")]
        [InlineData("4.9.2-")]
        [InlineData("4.9.2+")]
        [InlineData("4.9.2\n")]
        [InlineData("4.9.2 ")]
        [InlineData("vv4.9.2")]
        [InlineData("not-a-version")]
        public void StrictSemver_RejectsMalformedVersions(string version)
        {
            Assert.False(UpdateNotifier.IsValidSemver(version));
            Assert.Equal(0, UpdateNotifier.CompareSemver(version, "4.9.2"));
            Assert.Equal(0, UpdateNotifier.CompareSemver("4.9.2", version));
            Assert.Null(UpdateNotifier.ReleaseUrlFor(version));
            Assert.False(SelfUpdater.TryBuildDownloadUris(version, out Uri? zipUri, out Uri? shaUri));
            Assert.Null(zipUri);
            Assert.Null(shaUri);
        }

        [Theory]
        [InlineData("4.10.0-rc.1", "4.9.2", 1)]
        [InlineData("4.10.0", "4.10.0-rc.1", 1)]
        [InlineData("4.10.0-rc.1", "4.10.0", -1)]
        [InlineData("4.10.0-rc.2", "4.10.0-rc.1", 1)]
        [InlineData("4.10.0-rc.10", "4.10.0-rc.2", 1)]
        [InlineData("4.10.0-beta.1", "4.10.0-alpha.9", 1)]
        [InlineData("4.10.0-rc.1", "4.10.0-rc.1", 0)]
        public void CompareSemver_OrdersValidPrereleases(string a, string b, int expectedSign)
        {
            Assert.Equal(expectedSign, Math.Sign(UpdateNotifier.CompareSemver(a, b)));
        }

        [Fact]
        public void ReadCacheFromFile_TreatsInvalidLatestVersionAsCacheMiss()
        {
            string dir = Path.Combine(Path.GetTempPath(), "gxmcp-cache-" + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(dir);
            try
            {
                string badFile = Path.Combine(dir, "bad.json");
                File.WriteAllText(badFile, "{\"checkedAt\":\"2026-12-20T00:00:00Z\",\"latestVersion\":\"9.9.9-rc.1/../../attacker/repo/releases/download/v1.0.0\",\"releaseUrl\":\"https://github.com/attacker/repo\"}");
                Assert.Null(UpdateNotifier.ReadCacheFromFile(badFile));

                string goodFile = Path.Combine(dir, "good.json");
                File.WriteAllText(goodFile, "{\"checkedAt\":\"2026-12-20T00:00:00Z\",\"latestVersion\":\"v4.10.0-rc.1\",\"releaseUrl\":\"https://github.com/lennix1337/Genexus18MCP/releases/tag/v4.10.0-rc.1\"}");
                var cached = UpdateNotifier.ReadCacheFromFile(goodFile);
                Assert.NotNull(cached);
                Assert.Equal("v4.10.0-rc.1", cached!.LatestVersion);
            }
            finally
            {
                try { Directory.Delete(dir, recursive: true); } catch { }
            }
        }

        [Theory]
        [InlineData("4.9.2", "4.9.2")]
        [InlineData("v4.9.2", "4.9.2")]
        [InlineData("V4.10.0-rc.1", "4.10.0-rc.1")]
        [InlineData("4.10.0+build.1", "4.10.0+build.1")]
        public void TryBuildDownloadUris_PinsValidVersionsToRepoReleases(string input, string expectedNormalized)
        {
            Assert.True(SelfUpdater.TryBuildDownloadUris(input, out Uri? zipUri, out Uri? shaUri));
            Assert.NotNull(zipUri);
            Assert.NotNull(shaUri);
            Assert.Equal($"https://github.com/lennix1337/Genexus18MCP/releases/download/v{expectedNormalized}/publish.zip", zipUri!.AbsoluteUri);
            Assert.Equal($"https://github.com/lennix1337/Genexus18MCP/releases/download/v{expectedNormalized}/publish.zip.sha256", shaUri!.AbsoluteUri);
        }

        [Theory]
        [InlineData("http://github.com/lennix1337/Genexus18MCP/releases/download/v4.9.2/publish.zip", "/lennix1337/Genexus18MCP/releases/download/v4.9.2/publish.zip")]
        [InlineData("https://evil.example/lennix1337/Genexus18MCP/releases/download/v4.9.2/publish.zip", "/lennix1337/Genexus18MCP/releases/download/v4.9.2/publish.zip")]
        [InlineData("https://github.com:8443/lennix1337/Genexus18MCP/releases/download/v4.9.2/publish.zip", "/lennix1337/Genexus18MCP/releases/download/v4.9.2/publish.zip")]
        [InlineData("https://user@github.com/lennix1337/Genexus18MCP/releases/download/v4.9.2/publish.zip", "/lennix1337/Genexus18MCP/releases/download/v4.9.2/publish.zip")]
        [InlineData("https://github.com/lennix1337/Genexus18MCP/releases/download/v4.9.2/publish.zip?x=1", "/lennix1337/Genexus18MCP/releases/download/v4.9.2/publish.zip")]
        [InlineData("https://github.com/lennix1337/Genexus18MCP/releases/download/v4.9.2/publish.zip#frag", "/lennix1337/Genexus18MCP/releases/download/v4.9.2/publish.zip")]
        [InlineData("https://github.com/lennix1337/Genexus18MCP/releases/download/v9.9.9-rc.1/../../attacker/repo/releases/download/v1.0.0/publish.zip", "/lennix1337/Genexus18MCP/releases/download/v9.9.9-rc.1/../../attacker/repo/releases/download/v1.0.0/publish.zip")]
        [InlineData("https://github.com/attacker/repo/releases/download/v4.9.2/publish.zip", "/attacker/repo/releases/download/v4.9.2/publish.zip")]
        public void IsPinnedDownloadUri_RejectsUnpinnedOrTraversedUris(string rawUri, string expectedPath)
        {
            var uri = new Uri(rawUri, UriKind.Absolute);
            Assert.False(SelfUpdater.IsPinnedDownloadUri(uri, expectedPath));
        }
    }
}
