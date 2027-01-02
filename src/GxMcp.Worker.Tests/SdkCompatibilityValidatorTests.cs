using System;
using System.IO;
using System.Linq;
using System.Security.Cryptography;
using Newtonsoft.Json.Linq;
using Xunit;

namespace GxMcp.Worker.Tests
{
    public class SdkCompatibilityValidatorTests
    {
        [Theory]
        [InlineData("18.0.10.184260")]
        [InlineData("18.0.11.185416+build11")]
        [InlineData("18.0.12.186073+build12")]
        [InlineData("18.0.16.189550+build16")]
        public void SelectedManifest_AllowsUnsignedAndVerifiedDriftAndRejectsUntrustedDrift(string version)
        {
            using (var fixture = new SdkFixture(version, "selected-sdk"))
            {
                Assert.True(SdkCompatibilityValidator.Validate(fixture.Root, fixture.Manifest, _ => version).IsCompatible);
                Assert.True(SdkCompatibilityValidator.Validate(fixture.Root, fixture.Manifest, _ => version + "-different").IsCompatible);
                File.WriteAllText(Path.Combine(fixture.Root, "Artech.Architecture.Common.dll"), "different-sdk-bytes");

                // The real verifier on a GeneXus DLL: no Authenticode, Artech strong name.
                File.Copy(GeneXusAssembly, Path.Combine(fixture.Root, "Artech.Architecture.Common.dll"), true);
                var unsignedResult = SdkCompatibilityValidator.Validate(fixture.Root, fixture.Manifest, _ => version);
                Assert.True(unsignedResult.IsCompatible);
                Assert.Contains("authenticode=unsigned", unsignedResult.Diagnostic);

                var untrustedResult = SdkCompatibilityValidator.Validate(fixture.Root, fixture.Manifest, _ => version, _ => SdkSignatureStatus.Untrusted);
                Assert.False(untrustedResult.IsCompatible);
                Assert.Equal("GXMCP_SDK_FINGERPRINT_DRIFT", untrustedResult.Code);
                Assert.Contains("authenticode=failed", untrustedResult.Diagnostic);

                var signedResult = SdkCompatibilityValidator.Validate(fixture.Root, fixture.Manifest, _ => version, _ => SdkSignatureStatus.Verified);
                Assert.True(signedResult.IsCompatible);
                Assert.Contains("GXMCP_SDK_FINGERPRINT_DRIFT", signedResult.Diagnostic);
                Assert.Contains("authenticode=verified", signedResult.Diagnostic);
            }
        }

        [Fact]
        public void Validate_ReturnsCompatibleForMatchingVersionAndFingerprint()
        {
            using (var fixture = new SdkFixture("18.0.10.184260", "supported"))
            {
                var result = GxMcp.Worker.SdkCompatibilityValidator.Validate(fixture.Root, fixture.Manifest, _ => "18.0.10.184260");

                Assert.True(result.IsCompatible);
                Assert.Equal("GXMCP_SDK_COMPATIBLE", result.Code);
            }
        }

        [Fact]
        public void Validate_AllowsCatalogSupportedMajorFromNpmPackageLayout()
        {
            using (var fixture = new SdkFixture("18.0.10.184260", "supported"))
            {
                string packageRoot = Path.Combine(fixture.Root, "package");
                string workerDirectory = Path.Combine(packageRoot, "publish", "worker");
                string packagedManifest = Path.Combine(workerDirectory, "sdk-compatibility.json");
                string packagedCatalog = Path.Combine(packageRoot, "config", "gx-versions.json");
                Directory.CreateDirectory(workerDirectory);
                Directory.CreateDirectory(Path.GetDirectoryName(packagedCatalog));
                File.Move(fixture.Manifest, packagedManifest);
                File.Move(fixture.Catalog, packagedCatalog);
                var result = SdkCompatibilityValidator.Validate(fixture.Root, packagedManifest, _ => "17.0.4.153047");

                Assert.True(result.IsCompatible);
                Assert.Equal("GXMCP_SDK_COMPATIBLE", result.Code);
                Assert.Contains("supported major 17; reference major 18", result.Diagnostic);
                Assert.Contains("supportedMajors=16,17,18", result.Diagnostic);
            }
        }

        [Fact]
        public void Validate_SupportsGeneXus16Major()
        {
            using (var fixture = new SdkFixture("18.0.10.184260", "supported"))
            {
                var result = SdkCompatibilityValidator.Validate(fixture.Root, fixture.Manifest, _ => "16.0.11.144151");

                Assert.True(result.IsCompatible);
                Assert.Equal("GXMCP_SDK_COMPATIBLE", result.Code);
                Assert.Contains("supported major 16; reference major 18", result.Diagnostic);
                Assert.Contains("supportedMajors=16,17,18", result.Diagnostic);
            }
        }

        [Theory]
        [InlineData(false)] // valid signature of another publisher
        [InlineData(true)] // signature that no longer matches the file
        public void Validate_FailsClosedOnAssemblyWithUntrustedAuthenticodeSignature(bool breakSignature)
        {
            using (var fixture = new SdkFixture("18.0.10.184260", "supported"))
            {
                // xunit.assert.dll carries an embedded Authenticode signature that is not GeneXus/Artech.
                string assembly = Path.Combine(fixture.Root, "Artech.Architecture.Common.dll");
                File.Copy(typeof(Assert).Assembly.Location, assembly, true);
                if (breakSignature)
                {
                    var bytes = File.ReadAllBytes(assembly);
                    bytes[4096] ^= 0xFF;
                    File.WriteAllBytes(assembly, bytes);
                }
                var result = GxMcp.Worker.SdkCompatibilityValidator.Validate(fixture.Root, fixture.Manifest, _ => "18.0.10.184260");

                Assert.False(result.IsCompatible);
                Assert.Equal("GXMCP_SDK_FINGERPRINT_DRIFT", result.Code);
                Assert.Contains("GXMCP_SDK_FINGERPRINT_DRIFT", result.Diagnostic);
                Assert.Contains("expectedSha256=", result.Diagnostic);
                Assert.Contains("actualSha256=", result.Diagnostic);
                Assert.Contains("authenticode=failed", result.Diagnostic);
            }
        }

        [Theory]
        [InlineData(false)] // unsigned and not GeneXus
        [InlineData(true)] // GeneXus strong name that no longer matches the file
        public void Validate_FailsClosedOnUnsignedAssemblyWithoutGeneXusStrongName(bool tamperedGeneXus)
        {
            using (var fixture = new SdkFixture("18.0.10.184260", "supported"))
            {
                string assembly = Path.Combine(fixture.Root, "Artech.Architecture.Common.dll");
                File.Copy(tamperedGeneXus ? GeneXusAssembly : typeof(SdkCompatibilityValidatorTests).Assembly.Location, assembly, true);
                if (tamperedGeneXus)
                {
                    var bytes = File.ReadAllBytes(assembly);
                    bytes[4096] ^= 0xFF;
                    File.WriteAllBytes(assembly, bytes);
                }
                var result = SdkCompatibilityValidator.Validate(fixture.Root, fixture.Manifest, _ => "18.0.10.184260");

                Assert.False(result.IsCompatible);
                Assert.Contains("authenticode=failed", result.Diagnostic);
            }
        }

        private static string GeneXusAssembly => Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "Artech.Common.dll");

        [Theory]
        [InlineData(null, "")]
        [InlineData("", "")]
        [InlineData(" ; , ", "")]
        [InlineData("560B7A861F66753B", "560b7a861f66753b")]
        [InlineData(" 0123456789abcdef ; \"560b7a861f66753b\",0123456789ABCDEF", "0123456789abcdef|560b7a861f66753b")]
        public void TryParsePublicKeyTokens_AcceptsHexTokensInAnyCaseAndDropsDuplicates(string raw, string expected)
        {
            Assert.True(SdkCompatibilityValidator.TryParsePublicKeyTokens(raw, out string[] tokens, out string invalid));
            Assert.Null(invalid);
            Assert.Equal(expected, string.Join("|", tokens));
        }

        [Theory]
        [InlineData("560b7a861f66753", "560b7a861f66753")] // 15 characters
        [InlineData("560b7a861f66753b0", "560b7a861f66753b0")] // 17 characters
        [InlineData("0123456789abcdef, zzzzzzzzzzzzzzzz", "zzzzzzzzzzzzzzzz")]
        [InlineData("*", "*")]
        public void TryParsePublicKeyTokens_RefusesAnythingThatIsNotA16HexToken(string raw, string expectedInvalid)
        {
            Assert.False(SdkCompatibilityValidator.TryParsePublicKeyTokens(raw, out string[] tokens, out string invalid));
            Assert.Empty(tokens);
            Assert.Equal(expectedInvalid, invalid);
        }

        [Fact]
        public void HasTrustedStrongName_TrustsAnOperatorTokenOnlyWhileTheStrongNameVerifies()
        {
            string token = SdkCompatibilityValidator.ReadPublicKeyToken(GeneXusAssembly);
            Assert.Matches("^[0-9a-f]{16}$", token);
            var none = new string[0];

            // The key is trusted only where a list names it: the built-in one or the operator's.
            Assert.False(SdkCompatibilityValidator.HasTrustedStrongName(GeneXusAssembly, none, none));
            Assert.False(SdkCompatibilityValidator.HasTrustedStrongName(GeneXusAssembly, none, new[] { "0123456789abcdef" }));
            Assert.True(SdkCompatibilityValidator.HasTrustedStrongName(GeneXusAssembly, none, new[] { token }));
            Assert.True(SdkCompatibilityValidator.HasTrustedStrongName(GeneXusAssembly, new[] { token }, none));

            // Listing the token does not excuse a file whose bytes no longer match its strong name.
            string tampered = Path.Combine(Path.GetTempPath(), "gxmcp-tampered-" + Guid.NewGuid().ToString("N") + ".dll");
            try
            {
                var bytes = File.ReadAllBytes(GeneXusAssembly);
                bytes[4096] ^= 0xFF;
                File.WriteAllBytes(tampered, bytes);
                Assert.False(SdkCompatibilityValidator.HasTrustedStrongName(tampered, none, new[] { token }));
            }
            finally
            {
                try { File.Delete(tampered); } catch { }
            }

            // A file without a strong name has no token to trust.
            Assert.Equal("none", SdkCompatibilityValidator.ReadPublicKeyToken(typeof(SdkCompatibilityValidatorTests).Assembly.Location));
            Assert.False(SdkCompatibilityValidator.HasTrustedStrongName(typeof(SdkCompatibilityValidatorTests).Assembly.Location, none, new[] { "none" }));
        }

        [Fact]
        public void Validate_ReportsTheRefusedPublicKeyTokenSoTheOperatorCanDecide()
        {
            using (var fixture = new SdkFixture("18.0.10.184260", "supported"))
            {
                File.Copy(GeneXusAssembly, Path.Combine(fixture.Root, "Artech.Architecture.Common.dll"), true);
                var result = SdkCompatibilityValidator.Validate(fixture.Root, fixture.Manifest, _ => "18.0.10.184260", _ => SdkSignatureStatus.Untrusted);

                Assert.False(result.IsCompatible);
                Assert.Contains("authenticode=failed publicKeyToken=" + SdkCompatibilityValidator.ReadPublicKeyToken(GeneXusAssembly), result.Diagnostic);
            }
        }

        // A strong-named assembly with no Authenticode whose key is not in the built-in list stands in
        // for a hotfix signed with a new key. The real verifier runs: nothing is injected.
        private static string ForeignStrongNamedAssembly => Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "Antlr3.Runtime.dll");

        [Theory]
        [InlineData(null, false)]
        [InlineData("0123456789abcdef", false)] // another key does not cover this file
        [InlineData("0123456789abcdef;{TOKEN}", true)]
        public void Validate_AcceptsAnUnknownStrongNameKeyOnlyWhenTheOperatorListsIt(string configured, bool accepted)
        {
            string token = SdkCompatibilityValidator.ReadPublicKeyToken(ForeignStrongNamedAssembly);
            Assert.Matches("^[0-9a-f]{16}$", token);
            using (var fixture = new SdkFixture("18.0.10.184260", "supported"))
            {
                File.Copy(ForeignStrongNamedAssembly, Path.Combine(fixture.Root, "Artech.Architecture.Common.dll"), true);
                var result = SdkCompatibilityValidator.Validate(
                    fixture.Root, fixture.Manifest, _ => "18.0.10.184260", null, configured?.Replace("{TOKEN}", token.ToUpperInvariant()));

                Assert.Equal(accepted, result.IsCompatible);
                Assert.Contains("GXMCP_SDK_FINGERPRINT_DRIFT", result.Diagnostic);
                if (accepted)
                    Assert.Contains("authenticode=unsigned publicKeyToken=" + token + " trust=operator", result.Diagnostic);
                else
                    Assert.Contains("authenticode=failed publicKeyToken=" + token, result.Diagnostic);
            }
        }

        [Fact]
        public void Validate_DoesNotMarkABuiltInKeyAsOperatorTrust()
        {
            string token = SdkCompatibilityValidator.ReadPublicKeyToken(GeneXusAssembly);
            using (var fixture = new SdkFixture("18.0.10.184260", "supported"))
            {
                File.Copy(GeneXusAssembly, Path.Combine(fixture.Root, "Artech.Architecture.Common.dll"), true);
                var result = SdkCompatibilityValidator.Validate(fixture.Root, fixture.Manifest, _ => "18.0.10.184260", null, token);

                Assert.True(result.IsCompatible);
                Assert.Contains("authenticode=unsigned", result.Diagnostic);
                Assert.DoesNotContain("trust=operator", result.Diagnostic);
            }
        }

        [Fact]
        public void Validate_RefusesAMalformedOperatorTokenInsteadOfIgnoringIt()
        {
            using (var fixture = new SdkFixture("18.0.10.184260", "supported"))
            {
                var result = SdkCompatibilityValidator.Validate(fixture.Root, fixture.Manifest, _ => "18.0.10.184260", null, "560b7a861f66753b,not-a-token");

                Assert.False(result.IsCompatible);
                Assert.Equal("GXMCP_SDK_TRUST_CONFIG_INVALID", result.Code);
                Assert.Contains("entry=not-a-token", result.Diagnostic);
                Assert.Contains("variable=" + SdkCompatibilityValidator.OperatorPublicKeyTokensVariable, result.Diagnostic);
            }
        }

        [Theory]
        [InlineData(@"\\attacker\share\gx")]
        [InlineData("//attacker/share/gx")]
        public void Validate_RejectsUncSdkPath(string uncPath)
        {
            var result = GxMcp.Worker.SdkCompatibilityValidator.Validate(uncPath, "missing-manifest.json");

            Assert.False(result.IsCompatible);
            Assert.Equal("GXMCP_SDK_PATH_UNTRUSTED", result.Code);
            Assert.Contains("GXMCP_SDK_PATH_UNTRUSTED", result.Diagnostic);
        }

        [Theory]
        [InlineData("CN=GeneXus S.A., O=GeneXus S.A., L=Montevideo, C=UY", true)]
        [InlineData("CN=ARTech Consultores S.R.L., O=ARTech Consultores S.R.L., C=UY", true)]
        [InlineData("CN=Untrusted Publisher, O=Example Corp, C=US", false)]
        [InlineData("CN=\"GeneXus, S.A.\", O=Example Corp, C=UY", true)]
        [InlineData("O=GENEXUS S.A., C=UY", true)]
        [InlineData("CN=Smartech Solutions Ltd, O=Smartech Solutions Ltd, C=US", false)]
        [InlineData("CN=Megenexus Corp, O=Megenexus Corp, C=US", false)]
        [InlineData("CN=Example Corp, OU=\"Unit, O=GeneXus\", O=Example Corp, C=US", false)]
        [InlineData("CN=Example Corp, OU=GeneXus, O=Example Corp, C=US", false)]
        [InlineData("not a distinguished name", false)]
        [InlineData("", false)]
        [InlineData(null, false)]
        public void IsTrustedGeneXusPublisher_ValidatesSubject(string subject, bool expected)
        {
            Assert.Equal(expected, SdkCompatibilityValidator.IsTrustedGeneXusPublisher(subject));
        }

        [Fact]
        public void Validate_RejectsMissingSdkPathWithoutThrowing()
        {
            var result = GxMcp.Worker.SdkCompatibilityValidator.Validate(
                Path.Combine(Path.GetTempPath(), Guid.NewGuid().ToString("N")),
                "missing-manifest.json");

            Assert.False(result.IsCompatible);
            Assert.Equal("GXMCP_SDK_PATH_MISSING", result.Code);
            Assert.Equal("GXMCP_SDK_PATH_MISSING path=<missing>", result.Diagnostic);
        }

        [Theory]
        [InlineData("19.0.10.184260")]
        [InlineData("invalid")]
        [InlineData("")]
        [InlineData(null)]
        public void Validate_RejectsDifferentOrUnreadableMajorBeforeAssemblyDetails(string actualVersion)
        {
            using (var fixture = new SdkFixture("18.0.10.184260", "supported"))
            {
                var json = JObject.Parse(File.ReadAllText(fixture.Manifest));
                json["assemblies"] = new JArray();
                File.WriteAllText(fixture.Manifest, json.ToString());
                var result = SdkCompatibilityValidator.Validate(fixture.Root, fixture.Manifest, _ => actualVersion);

                Assert.False(result.IsCompatible);
                Assert.Equal("GXMCP_SDK_VERSION_MISMATCH", result.Code);
                Assert.Contains("expectedVersion=18.0.10.184260", result.Diagnostic);
                Assert.Contains("actualVersion=" + actualVersion, result.Diagnostic);
                Assert.Contains("supportedMajors=16,17,18", result.Diagnostic);
            }
        }

        [Fact]
        public void Validate_RejectsMissingVersionCatalog()
        {
            using (var fixture = new SdkFixture("18.0.10.184260", "supported"))
            {
                File.Delete(fixture.Catalog);
                var result = SdkCompatibilityValidator.Validate(fixture.Root, fixture.Manifest, _ => "18.0.10.184260");

                Assert.False(result.IsCompatible);
                Assert.Equal("GXMCP_SDK_CATALOG_MISSING", result.Code);
                Assert.Contains("gx-versions.json", result.Diagnostic);
            }
        }

        [Theory]
        [InlineData("18.0.14.187794", true)]
        [InlineData("18.0.16.189550+build16", false)]
        [InlineData("18.1.0.0", false)]
        public void Validate_AllowsSameMajorDriftRegardlessOfLegacyOptIn(string actualVersion, bool legacyOptIn)
        {
            using (var fixture = new SdkFixture("18.0.10.184260", "supported"))
            {
                var json = JObject.Parse(File.ReadAllText(fixture.Manifest));
                json["allowPatchVersionDrift"] = legacyOptIn;
                File.WriteAllText(fixture.Manifest, json.ToString());
                var result = SdkCompatibilityValidator.Validate(fixture.Root, fixture.Manifest, _ => actualVersion);
                Assert.True(result.IsCompatible);
                Assert.Contains("compatible major; patch/build drift", result.Diagnostic);
            }
        }

        [Fact]
        public void Validate_AllowsPatchDriftWithoutLegacyOptIn()
        {
            using (var fixture = new SdkFixture("18.0.10.184260", "supported"))
            {
                var result = GxMcp.Worker.SdkCompatibilityValidator.Validate(fixture.Root, fixture.Manifest, _ => "18.0.14.187794");
                Assert.True(result.IsCompatible);
                Assert.Equal("GXMCP_SDK_COMPATIBLE", result.Code);
            }
        }

        [Theory]
        [InlineData(false)]
        [InlineData(true)]
        public void Validate_RejectsMissingRequiredAssemblyEvenWithCompatibleVersion(bool patchDrift)
        {
            using (var fixture = new SdkFixture("18.0.10.184260", "supported"))
            {
                var json = JObject.Parse(File.ReadAllText(fixture.Manifest));
                json["assemblies"][0]["path"] = "missing-required.dll";
                File.WriteAllText(fixture.Manifest, json.ToString());
                var result = SdkCompatibilityValidator.Validate(fixture.Root, fixture.Manifest,
                    _ => patchDrift ? "18.0.16.189550" : "18.0.10.184260");
                Assert.False(result.IsCompatible);
                Assert.Equal("GXMCP_SDK_ASSEMBLY_MISSING", result.Code);
            }
        }

        [Fact]
        public void Validate_RejectsManifestWithoutRequiredAssemblies()
        {
            using (var fixture = new SdkFixture("18.0.10.184260", "supported"))
            {
                var json = JObject.Parse(File.ReadAllText(fixture.Manifest));
                json["assemblies"] = new JArray();
                File.WriteAllText(fixture.Manifest, json.ToString());
                var result = SdkCompatibilityValidator.Validate(fixture.Root, fixture.Manifest, _ => "18.0.16.189550");
                Assert.False(result.IsCompatible);
                Assert.Equal("GXMCP_SDK_MANIFEST_INVALID", result.Code);
            }
        }

        [Theory]
        [InlineData("10.3.16.146128")]
        [InlineData("10.3.0.86550")]
        public void Evolution3Manifest_AcceptsEvolution3Sdk(string actual)
        {
            using (var fixture = new SdkFixture("10.3.16.146128", "ev3", "10.3", "16", "17", "18"))
            {
                var result = SdkCompatibilityValidator.Validate(fixture.Root, fixture.Manifest, _ => actual);

                Assert.True(result.IsCompatible, result.Diagnostic);
                Assert.Contains("supportedMajors=10.3,16,17,18", result.Diagnostic);
            }
        }

        [Theory]
        [InlineData("10.3.16.146128", "18.0.10.184260")]
        [InlineData("10.3.16.146128", "16.0.11.144151")]
        [InlineData("18.0.10.184260", "10.3.16.146128")]
        [InlineData("10.3.16.146128", "10.2.5.1000")]
        public void A_Worker_Never_Runs_Against_The_Other_Sdk_Binary_Line(string reference, string actual)
        {
            using (var fixture = new SdkFixture(reference, "sdk", "10.3", "16", "17", "18"))
            {
                var result = SdkCompatibilityValidator.Validate(fixture.Root, fixture.Manifest, _ => actual);

                Assert.False(result.IsCompatible);
                Assert.Equal("GXMCP_SDK_VERSION_MISMATCH", result.Code);
            }
        }

        [Fact]
        public void Evolution3Sdk_IsRejectedWhenTheCatalogDoesNotListIt()
        {
            using (var fixture = new SdkFixture("10.3.16.146128", "ev3"))
            {
                var result = SdkCompatibilityValidator.Validate(fixture.Root, fixture.Manifest, _ => "10.3.16.146128");

                Assert.False(result.IsCompatible);
                Assert.Equal("GXMCP_SDK_VERSION_MISMATCH", result.Code);
            }
        }

        private sealed class SdkFixture : IDisposable
        {
            public readonly string Root = Path.Combine(Path.GetTempPath(), "gxmcp-sdk-" + Guid.NewGuid().ToString("N"));
            public readonly string Manifest;
            public readonly string Catalog;

            public SdkFixture(string version, string contents, params string[] catalogMajors)
            {
                Directory.CreateDirectory(Root);
                var assembly = Path.Combine(Root, "Artech.Architecture.Common.dll");
                File.WriteAllText(assembly, contents);
                Manifest = Path.Combine(Root, "manifest.json");
                var hash = Sha256(assembly);
                var manifest = new JObject
                {
                    ["schemaVersion"] = 1,
                    ["supportedVersion"] = version,
                    ["anchor"] = "Artech.Architecture.Common.dll",
                    ["assemblies"] = new JArray(new JObject
                    {
                        ["path"] = "Artech.Architecture.Common.dll",
                        ["sha256"] = hash
                    })
                };
                File.WriteAllText(Manifest, manifest.ToString());
                Catalog = Path.Combine(Root, "gx-versions.json");
                var catalog = new JObject
                {
                    ["supportedMajors"] = new JArray(
                        (catalogMajors.Length == 0 ? new[] { "16", "17", "18" } : catalogMajors)
                            .Select(major => new JObject { ["major"] = major }))
                };
                File.WriteAllText(Catalog, catalog.ToString());
            }

            public void Dispose()
            {
                try { Directory.Delete(Root, true); } catch { }
            }

            private static string Sha256(string path)
            {
                using (var sha = SHA256.Create())
                using (var stream = File.OpenRead(path))
                    return BitConverter.ToString(sha.ComputeHash(stream)).Replace("-", "").ToLowerInvariant();
            }
        }
    }
}
