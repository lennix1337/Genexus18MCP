using System;
using System.IO;
using System.Text;
using GxMcp.TestSupport;
using GxMcp.Worker.Helpers;
using Xunit;

namespace GxMcp.Worker.Tests
{
    public class HashHelperTests
    {
        private const string EmptySha256Lower = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
        private const string EmptySha256Upper = "E3B0C44298FC1C149AFBF4C8996FB92427AE41E4649B934CA495991B7852B855";
        private const string AbcSha256Lower = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
        private const string AbcSha256Upper = "BA7816BF8F01CFEA414140DE5DAE2223B00361A396177A9CB410FF61F20015AD";

        // ----------------------------------------------------------- lowercase hex

        [Fact]
        public void Sha256Hex_String_MatchesKnownVectorsAndLowercase()
        {
            Assert.Equal(EmptySha256Lower, HashHelper.Sha256Hex(string.Empty));
            Assert.Equal(AbcSha256Lower, HashHelper.Sha256Hex("abc"));

            string unicode = HashHelper.Sha256Hex("café");
            Assert.Equal(64, unicode.Length);
            Assert.Equal(unicode.ToLowerInvariant(), unicode);
            Assert.Equal(HashHelper.Sha256Hex(Encoding.UTF8.GetBytes("café")), unicode);
        }

        [Fact]
        public void Sha256Hex_String_PropagatesNull()
        {
            Assert.Null(HashHelper.Sha256Hex((string)null));
        }

        [Fact]
        public void Sha256OrEmpty_FoldsNullIntoEmpty()
        {
            Assert.Equal(EmptySha256Lower, HashHelper.Sha256OrEmpty(null));
            Assert.Equal(EmptySha256Lower, HashHelper.Sha256OrEmpty(string.Empty));
            Assert.Equal(AbcSha256Lower, HashHelper.Sha256OrEmpty("abc"));
        }

        [Fact]
        public void Sha256Hex_Bytes_MatchesVectorsAndTreatsNullAsEmpty()
        {
            Assert.Equal(EmptySha256Lower, HashHelper.Sha256Hex((byte[])null));
            Assert.Equal(EmptySha256Lower, HashHelper.Sha256Hex(Array.Empty<byte>()));
            Assert.Equal(AbcSha256Lower, HashHelper.Sha256Hex(Encoding.UTF8.GetBytes("abc")));
        }

        [Fact]
        public void Sha256Hex_Stream_MatchesVectorsAndRejectsNull()
        {
            Assert.Throws<ArgumentNullException>(() => HashHelper.Sha256Hex((Stream)null));

            using (var stream = new MemoryStream(Encoding.UTF8.GetBytes("abc")))
            {
                Assert.Equal(AbcSha256Lower, HashHelper.Sha256Hex(stream));
            }

            using (var positioned = new MemoryStream(Encoding.UTF8.GetBytes("xxabc")))
            {
                positioned.Position = 2;
                Assert.Equal(AbcSha256Lower, HashHelper.Sha256Hex(positioned));
            }
        }

        [Fact]
        public void Sha256HexFile_MatchesContentAndRejectsNull()
        {
            Assert.Throws<ArgumentNullException>(() => HashHelper.Sha256HexFile(null));

            string tempPath = Path.GetTempFileName();
            try
            {
                File.WriteAllText(tempPath, "abc", new UTF8Encoding(false));
                Assert.Equal(AbcSha256Lower, HashHelper.Sha256HexFile(tempPath));
            }
            finally
            {
                if (File.Exists(tempPath)) File.Delete(tempPath);
            }
        }

        // ----------------------------------------------------------- uppercase hex

        [Fact]
        public void Sha256HexUpper_String_SupportsFullTruncatedAndNull()
        {
            Assert.Null(HashHelper.Sha256HexUpper((string)null));
            Assert.Null(HashHelper.Sha256HexUpper((string)null, 16));
            Assert.Equal(EmptySha256Upper, HashHelper.Sha256HexUpper(string.Empty));
            Assert.Equal(AbcSha256Upper, HashHelper.Sha256HexUpper("abc"));
            Assert.Equal(AbcSha256Upper.Substring(0, 16), HashHelper.Sha256HexUpper("abc", 16));
            Assert.Equal(AbcSha256Upper.Substring(0, 12), HashHelper.Sha256HexUpper("abc", 12));
        }

        [Fact]
        public void Sha256HexUpper_Bytes_SupportsFullTruncatedAndNull()
        {
            Assert.Equal(EmptySha256Upper, HashHelper.Sha256HexUpper((byte[])null));
            Assert.Equal(EmptySha256Upper.Substring(0, 16), HashHelper.Sha256HexUpper((byte[])null, 16));
            Assert.Equal(AbcSha256Upper, HashHelper.Sha256HexUpper(Encoding.UTF8.GetBytes("abc")));
            Assert.Equal(AbcSha256Upper.Substring(0, 12), HashHelper.Sha256HexUpper(Encoding.UTF8.GetBytes("abc"), 12));
        }

        [Fact]
        public void Sha256HexUpper_Stream_SupportsFullTruncatedAndRejectsNull()
        {
            Assert.Throws<ArgumentNullException>(() => HashHelper.Sha256HexUpper((Stream)null));

            using (var stream = new MemoryStream(Encoding.UTF8.GetBytes("abc")))
            {
                Assert.Equal(AbcSha256Upper, HashHelper.Sha256HexUpper(stream));
                stream.Position = 0;
                Assert.Equal(AbcSha256Upper.Substring(0, 16), HashHelper.Sha256HexUpper(stream, 16));
            }
        }

        [Fact]
        public void Sha256HexUpperFile_SupportsFullTruncatedAndRejectsNull()
        {
            Assert.Throws<ArgumentNullException>(() => HashHelper.Sha256HexUpperFile(null));

            string tempPath = Path.GetTempFileName();
            try
            {
                File.WriteAllText(tempPath, "abc", new UTF8Encoding(false));
                Assert.Equal(AbcSha256Upper, HashHelper.Sha256HexUpperFile(tempPath));
                Assert.Equal(AbcSha256Upper.Substring(0, 16), HashHelper.Sha256HexUpperFile(tempPath, 16));
                Assert.Equal(AbcSha256Upper.Substring(0, 12), HashHelper.Sha256HexUpperFile(tempPath, 12));
            }
            finally
            {
                if (File.Exists(tempPath)) File.Delete(tempPath);
            }
        }

        // ------------------------------------------------------------- hex format

        [Fact]
        public void FormatHex_HandlesEdgeCasesAndRejectsInvalidArguments()
        {
            Assert.Throws<ArgumentNullException>(() => HashHelper.FormatHex(null, upperCase: false));
            Assert.Throws<ArgumentOutOfRangeException>(() => HashHelper.FormatHex(new byte[] { 0xAB, 0xCD }, upperCase: false, maxLength: -1));
            Assert.Throws<ArgumentOutOfRangeException>(() => HashHelper.FormatHex(new byte[] { 0xAB, 0xCD }, upperCase: true, maxLength: 5));

            Assert.Equal(string.Empty, HashHelper.FormatHex(new byte[] { 0xAB, 0xCD }, upperCase: false, maxLength: 0));
            Assert.Equal("abc", HashHelper.FormatHex(new byte[] { 0xAB, 0xCD }, upperCase: false, maxLength: 3));
            Assert.Equal("ABC", HashHelper.FormatHex(new byte[] { 0xAB, 0xCD }, upperCase: true, maxLength: 3));
        }

        [Fact]
        public void SdkReflection_DelegatesToHashHelperWithIdenticalSemantics()
        {
            Assert.Null(SdkReflection.Sha256Hex(null));
            Assert.Equal(HashHelper.Sha256Hex("abc"), SdkReflection.Sha256Hex("abc"));
            Assert.Equal(HashHelper.Sha256OrEmpty(null), SdkReflection.Sha256OrEmpty(null));
            Assert.Equal(HashHelper.Sha256OrEmpty("abc"), SdkReflection.Sha256OrEmpty("abc"));
        }

        // ----------------------------------------------------------- source guards

        [Fact]
        public void MigratedModules_DoNotDuplicateOneShotSha256Create()
        {
            string[][] zeroCopyModules =
            {
                new[] { "src", "GxMcp.Worker", "Helpers", "EventsBundleAudit.cs" },
                new[] { "src", "GxMcp.Worker", "Helpers", "EventsSaveIsolation.cs" },
                new[] { "src", "GxMcp.Worker", "Helpers", "ObjectMoveSnapshot.cs" },
                new[] { "src", "GxMcp.Worker", "Helpers", "SdkReflection.cs" },
                new[] { "src", "GxMcp.Worker", "Services", "AssetService.cs" },
                new[] { "src", "GxMcp.Worker", "Services", "IndexCacheService.cs" },
                new[] { "src", "GxMcp.Worker", "Services", "ModuleInstallPackage.cs" },
                new[] { "src", "GxMcp.Worker", "Services", "ModuleInstallSdkBackend.cs" },
                new[] { "src", "GxMcp.Worker", "Services", "MutationEngine.cs" },
                new[] { "src", "GxMcp.Worker", "Services", "ReorgScriptExport.cs" },
                new[] { "src", "GxMcp.Worker", "Services", "SdkTextTreeService.Support.cs" },
                new[] { "src", "GxMcp.Worker", "Services", "StructureService.cs" },
                new[] { "src", "GxMcp.Worker", "Services", "TextTreeFileService.cs" },
                new[] { "src", "GxMcp.Worker", "Services", "WarmIndexSnapshot.cs" },
                new[] { "src", "GxMcp.Worker", "Services", "WriteDestinationGuard.cs" },
                new[] { "src", "GxMcp.Worker", "Utils", "ArtifactPathResolver.cs" },
                new[] { "src", "GxMcp.Worker", "SdkCompatibilityValidator.cs" },
                new[] { "src", "GxMcp.Worker", "SharedWorkerHostProtocol.cs" }
            };

            foreach (string[] segments in zeroCopyModules)
            {
                string source = RepoSource.WithoutComments(segments);
                int count = SourceAssert.Count(source, "SHA256.Create(");
                Assert.True(
                    count == 0,
                    string.Join("/", segments) + " should delegate one-shot SHA-256 hashing to HashHelper (found " + count + " SHA256.Create calls).");
            }

            // ObjectService.cs keeps only the streaming CopyAndHash SHA256.Create() call;
            // ComputeFileSha256 must delegate to HashHelper.
            string objectService = RepoSource.WithoutComments("src", "GxMcp.Worker", "Services", "ObjectService.cs");
            Assert.Equal(1, SourceAssert.Count(objectService, "SHA256.Create("));
            string computeFileSha256 = SourceAssert.MethodBody(objectService, "private static string ComputeFileSha256(");
            Assert.Equal(0, SourceAssert.Count(computeFileSha256, "SHA256.Create("));
            Assert.Contains("HashHelper.Sha256Hex(stream)", computeFileSha256);

            string sdkReflection = RepoSource.WithoutComments("src", "GxMcp.Worker", "Helpers", "SdkReflection.cs");
            Assert.Contains("HashHelper.Sha256Hex(value)", sdkReflection);
            Assert.Contains("HashHelper.Sha256OrEmpty(value)", sdkReflection);
        }

        [Fact]
        public void HashHelper_StaysNet48Compatible()
        {
            string source = RepoSource.WithoutComments("src", "GxMcp.Worker", "Helpers", "HashHelper.cs");
            Assert.True(SourceAssert.Count(source, "SHA256.Create()") > 0);
            Assert.Equal(0, SourceAssert.Count(source, "SHA256.HashData"));
            Assert.Equal(0, SourceAssert.Count(source, "Convert.ToHexString"));
        }
    }
}
