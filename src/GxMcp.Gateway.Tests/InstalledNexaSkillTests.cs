using System;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Text;
using Newtonsoft.Json.Linq;
using Xunit;
using static GxMcp.Gateway.Tests.McpSkillsContractTests;

namespace GxMcp.Gateway.Tests
{
    public sealed class InstalledNexaSkillTests : IDisposable
    {
        private readonly string _profile = Directory.CreateTempSubdirectory("gx1181-").FullName;
        private string SkillRoot => Path.Combine(_profile, ".agents", "skills", "nexa");

        [Fact]
        public void NewerInstalledSkill_Wins()
        {
            WriteSkill("version: 1.4.1");
            File.WriteAllText(Path.Combine(SkillRoot, "references", "café sample.md"), "Escaped filename");
            Directory.CreateDirectory(Path.Combine(SkillRoot, "references", "not-a-file.md"));

            var selected = NexaSkillPack.Select(_profile, null);

            Assert.Equal("installed", selected.Source);
            Assert.Equal("1.4.1", selected.Version);
            Assert.Contains("Fake installed body", selected.ReadRoot());
            Assert.True(selected.TryRead("references/sample.md", out var body));
            Assert.Equal("Fake installed reference", body);
            Assert.False(selected.TryRead("references/../SKILL.md", out _));
            Assert.False(selected.TryRead("references/%2e%2e%2fSKILL.md", out _));
            Assert.False(selected.TryRead("scripts/genexus-catalog/objects.json", out _));

            var protocol = new McpSkillsProtocol(selected);
            const string legacy = "genexus://kb/skills/nexa";
            const string modern = "skill://nexa/SKILL.md";
            AssertResource(protocol, legacy, selected.ReadRoot(), "installed", "1.4.1");
            AssertResource(protocol, legacy + "/references/sample.md", body, "installed", "1.4.1");
            AssertResource(protocol, modern, selected.ReadRoot(), "installed", "1.4.1");
            AssertResource(protocol, "skill://nexa/references/sample.md", body, "installed", "1.4.1");
            const string encoded = "/references/caf%C3%A9%20sample.md";
            AssertResource(protocol, legacy + encoded, "Escaped filename", "installed", "1.4.1");
            AssertResource(protocol, legacy + "/references/CAF%C3%89%20SAMPLE.MD", "Escaped filename", "installed", "1.4.1");
            AssertResource(protocol, "skill://nexa" + encoded, "Escaped filename", "installed", "1.4.1");

            var listing = JObject.FromObject(McpRouter.Handle(ModernRequest("skills/list"), protocol)!);
            Assert.Equal("private", listing["cacheScope"]?.Value<string>());
            var advertised = Assert.Single(Assert.IsType<JArray>(listing["skills"]), item => item["uri"]?.Value<string>() == modern);
            var get = JObject.FromObject(McpRouter.Handle(ModernRequest("skills/get", modern), protocol)!);
            Assert.True(JToken.DeepEquals(advertised, get["skill"]));
            Assert.Equal("Fake installed skill", advertised["frontmatter"]?["description"]?.Value<string>());
            var manifest = Assert.IsType<JArray>(advertised["resources"]);
            Assert.Equal(3, manifest.Count);
            Assert.Contains(manifest, item => item["uri"]?.Value<string>() == "skill://nexa" + encoded);
            AssertMetadata(advertised, "installed", "1.4.1");

            Assert.Null(McpRouter.Handle(ModernRequest("resources/read", legacy + "/references/../SKILL.md"), protocol));
            Assert.Null(McpRouter.Handle(ModernRequest("resources/read", legacy + "/references/%2e%2e%2fSKILL.md"), protocol));
            Assert.Null(McpRouter.Handle(ModernRequest("resources/read", legacy + "/references/object-transaction.md"), protocol));
            var error = Assert.IsType<McpRouterError>(McpRouter.Handle(
                ModernRequest("resources/read", "skill://nexa/references/../SKILL.md"), protocol));
            Assert.Equal(-32602, error.Code);
        }

        [Theory]
        [InlineData("genexus://kb/skills/nexa", false)]
        [InlineData("skill://nexa", true)]
        public void NestedReferences_AreReadableAndAdvertised(string prefix, bool modern)
        {
            const string relative = "references/guias/inicio.md";
            const string body = "Fake nested reference";
            WriteSkill("version: 2.0.0", body: $"[Início]({relative})");
            string guides = Directory.CreateDirectory(Path.Combine(SkillRoot, "references", "guias")).FullName;
            File.WriteAllText(Path.Combine(guides, "inicio.md"), body);
            File.WriteAllText(Path.Combine(guides, "inicio.json"), "{}");
            string localized = Directory.CreateDirectory(Path.Combine(guides, "Guias Café")).FullName;
            File.WriteAllText(Path.Combine(localized, "outra página.md"), body);

            var protocol = new McpSkillsProtocol(NexaSkillPack.Select(_profile, null));
            string uri = $"{prefix}/{relative}";
            AssertResource(protocol, uri, body, "installed", "2.0.0");
            AssertResource(protocol, prefix + "/references/guias/Guias%20Caf%C3%A9/outra%20p%C3%A1gina.md", body, "installed", "2.0.0");
            if (modern)
            {
                var get = JObject.FromObject(McpRouter.Handle(ModernRequest("skills/get", prefix + "/SKILL.md"), protocol)!);
                var manifest = Assert.IsType<JArray>(get["skill"]?["resources"]);
                Assert.Contains(manifest, item => item["uri"]?.Value<string>() == uri);
                Assert.DoesNotContain(manifest, item => item["uri"]?.Value<string>()?.EndsWith(".json", StringComparison.Ordinal) == true);
            }
            else
            {
                AssertResource(protocol, prefix + "/references/GUIAS/INICIO.MD", body, "installed", "2.0.0");
                Assert.Null(McpRouter.Handle(ModernRequest("resources/read", prefix + "/references/guias%2Finicio.md"), protocol));
                Assert.Null(McpRouter.Handle(ModernRequest("resources/read", prefix + "/references/guias/%2e%2e/sample.md"), protocol));
                Assert.Null(McpRouter.Handle(ModernRequest("resources/read", prefix + "/references/guias/inicio.json"), protocol));
            }
        }

        [Theory]
        [InlineData(null)]
        [InlineData("")]
        [InlineData("version: latest")]
        [InlineData("version: [1.4.1")]
        [InlineData("version: 1.4.1\nversion: 1.4.2")]
        [InlineData("version: 0.0.0")]
        public void AbsentUnversionedMalformedOrNotNewer_FallsBack(string? version)
        {
            if (version != null)
                WriteSkill(version);

            var selected = NexaSkillPack.Select(_profile, null);

            Assert.Equal("embedded", selected.Source);
            Assert.Equal("unversioned", selected.Version);
            Assert.Equal(NexaSkillPack.Embedded.ReadRoot(), selected.ReadRoot());
            AssertResource(new McpSkillsProtocol(selected), "genexus://kb/skills/nexa",
                selected.ReadRoot(), "embedded", "unversioned");
        }

        [Fact]
        public void InstalledVersionBelowVersionedFallback_DoesNotWin()
        {
            WriteSkill("version: 1.3.0");
            var fallback = NexaSkillPack.Embedded with { Revision = new Version(1, 4, 0) };

            Assert.Same(fallback, NexaSkillPack.Select(_profile, null, fallback));
        }

        [Fact]
        public void HighestVersionWins_OverrideBreaksTies()
        {
            WriteSkill("version: latest\nmetadata:\n  version: '1.5.0'", description: ">-\n  Fake multiline\n  description");
            string alternate = Path.Combine(_profile, "alternate-nexa");
            WriteSkill("version: 1.4.9", alternate);
            var newest = NexaSkillPack.Select(_profile, alternate);
            Assert.Equal("1.5.0", newest.Version);
            Assert.Equal("Fake multiline description", newest.Description);

            WriteSkill("version: 1.5.0", alternate, "Override body");
            Assert.Contains("Override body", NexaSkillPack.Select(_profile, alternate).ReadRoot());
        }

        [Theory]
        [InlineData(false, "installed")]
        [InlineData(true, "embedded")]
        public void AbsoluteOverride_ResolvesSubstWithoutFollowingJunctions(bool junction, string expectedSource)
        {
            string target = Path.Combine(_profile, "physical", "mapped");
            WriteSkill("version: 2.0.0", Path.Combine(target, "override"));
            string link = Path.Combine(_profile, "via-junction");
            if (junction)
            {
                CreateLink("/J", link, Path.GetDirectoryName(target)!);
                target = Path.Combine(link, "mapped");
            }

            string[] occupied = Directory.GetLogicalDrives();
            string drive = Enumerable.Range('D', 'Z' - 'D' + 1).Reverse().Select(letter => $"{(char)letter}:")
                .First(candidate => !occupied.Contains(candidate + "\\", StringComparer.OrdinalIgnoreCase));
            try
            {
                RunSubst(drive, target);
                try
                {
                    string alias = drive + @"\override";
                    Assert.True(File.Exists(Path.Combine(alias, "SKILL.md")));

                    var selected = NexaSkillPack.Select(_profile, alias);

                    Assert.Equal(expectedSource, selected.Source);
                    if (!junction)
                        Assert.True(selected.TryRead("references/sample.md", out _));
                }
                finally { RunSubst(drive, "/D"); }
            }
            finally
            {
                if (junction)
                    Directory.Delete(link);
            }
        }

        private static void RunSubst(string drive, string target)
        {
            var start = new ProcessStartInfo("subst.exe") { UseShellExecute = false, CreateNoWindow = true };
            start.ArgumentList.Add(drive);
            start.ArgumentList.Add(target);
            using var process = Process.Start(start)!;
            Assert.True(process.WaitForExit(10_000));
            Assert.Equal(0, process.ExitCode);
        }

        [NtfsShortNameFact]
        public void AbsoluteOverride_AcceptsNtfsAliasWithoutTilde()
        {
            string folder = Path.Combine(_profile, "long-override-nexa-folder");
            WriteSkill("version: 2.0.0", folder, "Override body reached through alias");
            const string aliasName = "NXALIAS";
            using var fsutil = Process.Start(new ProcessStartInfo("fsutil.exe", $"file setshortname \"{folder}\" {aliasName}")
            {
                UseShellExecute = false,
                CreateNoWindow = true
            })!;
            Assert.True(fsutil.WaitForExit(10_000));
            Assert.Equal(0, fsutil.ExitCode);
            string alias = Path.Combine(_profile, aliasName);
            Assert.True(Directory.Exists(alias));

            var selected = NexaSkillPack.Select(_profile, alias);

            Assert.Equal("installed", selected.Source);
            Assert.Equal("2.0.0", selected.Version);
            Assert.Contains("Override body reached through alias", selected.ReadRoot());
        }

        [Theory]
        [InlineData("\n", "Fake", 16384, "installed")]
        [InlineData("\n", "Fake", 16385, "embedded")]
        [InlineData("\r\n", "Café", 16384, "installed")]
        [InlineData("\r\n", "Café", 16385, "embedded")]
        public void YamlHeaderLimit_UsesUtf8Bytes(string eol, string description, int bytes, string expectedSource)
        {
            var prefix = string.Join(eol, "name: nexa", $"description: {description}", "version: 2.0.0", "# ");
            string header = prefix + new string('x', bytes - Encoding.UTF8.GetByteCount(prefix + eol)) + eol;
            Assert.Equal(bytes, Encoding.UTF8.GetByteCount(header));
            Directory.CreateDirectory(SkillRoot);
            File.WriteAllText(Path.Combine(SkillRoot, "SKILL.md"), $"---{eol}{header}---{eol}Fixture body");

            Assert.Equal(expectedSource, NexaSkillPack.Select(_profile, null).Source);
        }

        [NtfsCaseSensitiveFact]
        public void CaseSensitiveReferences_PreserveBothNames()
        {
            // NTFS requires the directory to be empty when enabling case sensitivity.
            string references = Directory.CreateDirectory(Path.Combine(SkillRoot, "references")).FullName;
            using var fsutil = Process.Start(new ProcessStartInfo("fsutil.exe", $"file setCaseSensitiveInfo \"{references}\" enable")
            {
                UseShellExecute = false,
                CreateNoWindow = true
            })!;
            Assert.True(fsutil.WaitForExit(10_000));
            Assert.Equal(0, fsutil.ExitCode);
            WriteSkill("version: 2.0.0");
            File.WriteAllText(Path.Combine(references, "Guia.md"), "Uppercase reference");
            File.WriteAllText(Path.Combine(references, "guia.md"), "Lowercase reference");
            Assert.Equal(3, Directory.GetFiles(references).Length);

            var selected = NexaSkillPack.Select(_profile, null);

            Assert.Equal("installed", selected.Source);
            var protocol = new McpSkillsProtocol(selected);
            const string legacy = "genexus://kb/skills/nexa/references/";
            const string modern = "skill://nexa/references/";
            foreach (string prefix in new[] { legacy, modern })
            {
                AssertResource(protocol, prefix + "Guia.md", "Uppercase reference", "installed", "2.0.0");
                AssertResource(protocol, prefix + "guia.md", "Lowercase reference", "installed", "2.0.0");
            }
            AssertResource(protocol, legacy + "SAMPLE.MD", "Fake installed reference", "installed", "2.0.0");
            Assert.Null(McpRouter.Handle(ModernRequest("resources/read", legacy + "GUIA.md"), protocol));
        }

        [Theory]
        [InlineData(true, "embedded")]
        [InlineData(false, "installed")]
        public void Utf8Bom_DoesNotRelaxDecoding(bool invalidBody, string expectedSource)
        {
            WriteSkill("version: 2.0.0");
            string root = Path.Combine(SkillRoot, "SKILL.md");
            string text = File.ReadAllText(root);
            File.WriteAllText(root, text, new UTF8Encoding(encoderShouldEmitUTF8Identifier: true));
            if (invalidBody)
            {
                using var file = File.Open(root, FileMode.Append);
                file.WriteByte(0xff);
            }

            Assert.Equal(expectedSource, NexaSkillPack.Select(_profile, null).Source);
        }

        public sealed class NtfsCaseSensitiveFactAttribute : FactAttribute
        {
            public NtfsCaseSensitiveFactAttribute()
            {
                if (Environment.GetEnvironmentVariable("GXMCP_TEST_NTFS_CASE_SENSITIVE") != "1")
                    Skip = "Requires permission to enable case sensitivity on an NTFS fixture directory.";
            }
        }

        public sealed class NtfsShortNameFactAttribute : FactAttribute
        {
            public NtfsShortNameFactAttribute()
            {
                if (Environment.GetEnvironmentVariable("GXMCP_TEST_NTFS_SHORT_NAMES") != "1")
                    Skip = "Requires an NTFS temp volume and permission to assign a short name to a test directory.";
            }
        }

        [Theory]
        [InlineData(true)]
        [InlineData(false)]
        public void OversizedSkill_FallsBack(bool oversizedFile)
        {
            WriteSkill("version: 2.0.0");
            if (oversizedFile)
            {
                using var root = File.OpenWrite(Path.Combine(SkillRoot, "SKILL.md"));
                root.SetLength(NexaLocalMarkdown.MaxFileBytes + 1);
            }
            else
            {
                int count = NexaLocalMarkdown.MaxSnapshotBytes / NexaLocalMarkdown.MaxFileBytes;
                for (int i = 0; i < count; i++)
                {
                    string folder = Directory.CreateDirectory(Path.Combine(SkillRoot, "references", "nested", $"{i}")).FullName;
                    using var reference = File.OpenWrite(Path.Combine(folder, "big.md"));
                    reference.SetLength(NexaLocalMarkdown.MaxFileBytes);
                }
            }

            Assert.Same(NexaSkillPack.Embedded, NexaSkillPack.Select(_profile, null));
        }

        [Theory]
        [InlineData(false)]
        [InlineData(true)]
        public void EmptyReferences_RespectTreeBudgets(bool longPaths)
        {
            WriteSkill("version: 2.0.0");
            string references = Path.Combine(SkillRoot, "references");
            string namePrefix = longPaths ? new string('a', 160) : "";
            string folder = longPaths ? Directory.CreateDirectory(Path.Combine(references, new string('b', 180))).FullName : references;
            // Short names exhaust the entry count. Long names exhaust the cumulative encoded path size first.
            int count = longPaths ? 1_600 : 2_049;
            for (int i = 0; i < count; i++)
                File.WriteAllText(Path.Combine(folder, $"{namePrefix}{i}.md"), "");

            Assert.Same(NexaSkillPack.Embedded, NexaSkillPack.Select(_profile, null));
        }

        [Fact]
        public void UnreadableReference_FallsBack()
        {
            WriteSkill("version: 2.0.0");
            using var exclusive = File.Open(Path.Combine(SkillRoot, "references", "sample.md"),
                FileMode.Open, FileAccess.Read, FileShare.None);

            Assert.Same(NexaSkillPack.Embedded, NexaSkillPack.Select(_profile, null));
        }

        [Theory]
        [InlineData(false)]
        [InlineData(true)]
        public void ReferenceHardLinkOutsideSkill_IsNotServed(bool nested)
        {
            WriteSkill("version: 2.0.0");
            string outside = Path.Combine(_profile, "outside.md");
            File.WriteAllText(outside, "Unreadable via MCP");
            string folder = Path.Combine(SkillRoot, "references");
            if (nested)
                folder = Directory.CreateDirectory(Path.Combine(folder, "nested")).FullName;
            CreateLink("/H", Path.Combine(folder, "linked.md"), outside);

            Assert.Same(NexaSkillPack.Embedded, NexaSkillPack.Select(_profile, null));
        }

        [Theory]
        [InlineData("skill")]
        [InlineData("references")]
        [InlineData("nested")]
        public void DirectoryLinkOutsideSkill_IsNotServed(string location)
        {
            string outside = Path.Combine(_profile, "outside-nexa");
            WriteSkill("version: 2.0.0", outside);
            string link;
            if (location == "skill")
            {
                Directory.CreateDirectory(Path.GetDirectoryName(SkillRoot)!);
                link = SkillRoot;
            }
            else
            {
                WriteSkill("version: 2.0.0");
                link = Path.Combine(SkillRoot, "references");
                if (location == "references")
                    Directory.Delete(link, recursive: true);
                else
                    link = Path.Combine(link, "nested");
                outside = Path.Combine(outside, "references");
            }

            // A Windows junction exercises the reparse-point check without developer mode or admin rights.
            CreateLink("/J", link, outside);
            try
            {
                Assert.Same(NexaSkillPack.Embedded, NexaSkillPack.Select(_profile, null));
            }
            finally
            {
                Directory.Delete(link);
            }
        }

        private static void CreateLink(string kind, string target, string source)
        {
            using var mklink = Process.Start(new ProcessStartInfo("cmd.exe", $"/d /c mklink {kind} \"{target}\" \"{source}\"")
            {
                UseShellExecute = false,
                CreateNoWindow = true
            })!;
            Assert.True(mklink.WaitForExit(10_000));
            Assert.Equal(0, mklink.ExitCode);
        }

        private static void AssertResource(McpSkillsProtocol protocol, string uri, string body, string source, string version)
        {
            var response = JObject.FromObject(McpRouter.Handle(ModernRequest("resources/read", uri), protocol)!);
            Assert.Equal(source == "installed" ? "private" : "public", response["cacheScope"]?.Value<string>());
            var content = Assert.Single(Assert.IsType<JArray>(response["contents"]));
            Assert.Equal(uri, content["uri"]?.Value<string>());
            Assert.Equal(body, content["text"]?.Value<string>());
            AssertMetadata(response, source, version);
        }

        private static void AssertMetadata(JToken response, string source, string version)
        {
            Assert.Equal(source, response["_meta"]?["genexus-mcp/skillSource"]?.Value<string>());
            Assert.Equal(version, response["_meta"]?["genexus-mcp/skillVersion"]?.Value<string>());
        }

        private void WriteSkill(string version, string? folder = null, string body = "Fake installed body",
            string description = "Fake installed skill")
        {
            folder ??= SkillRoot;
            Directory.CreateDirectory(Path.Combine(folder, "references"));
            Directory.CreateDirectory(Path.Combine(folder, "scripts", "genexus-catalog"));
            File.WriteAllText(Path.Combine(folder, "SKILL.md"),
                $"---\nname: nexa\ndescription: {description}\n{version}\n---\n{body}\n");
            File.WriteAllText(Path.Combine(folder, "references", "sample.md"), "Fake installed reference");
            File.WriteAllText(Path.Combine(folder, "scripts", "genexus-catalog", "objects.json"), "{}");
        }

        public void Dispose() => Directory.Delete(_profile, recursive: true);
    }
}
