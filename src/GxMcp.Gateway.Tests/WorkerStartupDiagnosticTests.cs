using GxMcp.Gateway;
using Xunit;

namespace GxMcp.Gateway.Tests
{
    public sealed class WorkerStartupDiagnosticTests
    {
        [Theory]
        [InlineData("GXMCP_SDK_COMPATIBLE version=18.0.16")]
        [InlineData("GXMCP_SDK_COMPATIBLE version=18.0.16\nGXMCP_SDK_FINGERPRINT_DRIFT path=Artech.dll")]
        [InlineData("GXMCP_SDK_LEGACY_COMPATIBLE version=10.3")]
        [InlineData("GXMCP_SDK_FINGERPRINT_DRIFT path=Artech.dll")]
        [InlineData("GXMCP_SDK_FINGERPRINT_DRIFT path=Artech.dll authenticode=unsigned publicKeyToken=0123456789abcdef trust=operator")]
        // The refusal marker on another line does not turn an accepted drift into a refusal.
        [InlineData("GXMCP_SDK_FINGERPRINT_DRIFT path=Artech.dll authenticode=unsigned\n[Worker Log] earlier start reported authenticode=failed")]
        public void InformationalSdkDiagnosticsAreNotFatal(string diagnostic)
        {
            Assert.False(SdkDiagnosticClassifier.IsFatalDiagnostic(diagnostic));
            Assert.True(SdkDiagnosticClassifier.IsInformationalDiagnostic(diagnostic));
        }

        [Theory]
        [InlineData("GXMCP_SDK_VERSION_MISMATCH expectedMajors=17 actualVersion=19.0")]
        [InlineData("GXMCP_SDK_COMPATIBLE version=18.0.16\nGXMCP_SDK_ASSEMBLY_MISSING path=Artech.dll")]
        [InlineData("[Worker Log] [ERROR] GXMCP_SDK_FINGERPRINT_DRIFT path=GeneXus.dll actualSha256=ab authenticode=failed")]
        [InlineData("GXMCP_SDK_FINGERPRINT_DRIFT path=Artech.dll authenticode=unsigned\nGXMCP_SDK_FINGERPRINT_DRIFT path=GeneXus.dll authenticode=failed publicKeyToken=0123456789abcdef")]
        [InlineData("GXMCP_SDK_TRUST_CONFIG_INVALID variable=GXMCP_TRUSTED_SDK_KEY_TOKENS entry=not-a-token")]
        public void FatalSdkDiagnosticsRemainFatal(string diagnostic)
        {
            Assert.True(SdkDiagnosticClassifier.IsFatalDiagnostic(diagnostic));
            Assert.False(SdkDiagnosticClassifier.IsInformationalDiagnostic(diagnostic));
        }

        [Theory]
        [InlineData("GXMCP_SDK_COMPATIBLE version=18.0.16\nGXMCP_SDK_FINGERPRINT_DRIFT path=Artech.dll", "GXMCP_SDK_COMPATIBLE")]
        [InlineData("GXMCP_SDK_COMPATIBLE major=18 GXMCP_SDK_VERSION_MISMATCH major=19", "GXMCP_SDK_VERSION_MISMATCH")]
        [InlineData("startup crashed before reporting", "WORKER_STARTUP_FAILED")]
        [InlineData("GXMCP_SDK_DEGRADED feature=mirror", "GXMCP_SDK_DEGRADED")]
        [InlineData("GXMCP_SDK_FINGERPRINT_DRIFT path=GeneXus.dll authenticode=failed", "GXMCP_SDK_FINGERPRINT_DRIFT")]
        public void ClassifyCodeSelectsTheRepresentativeCode(string diagnostic, string expected)
        {
            Assert.Equal(expected, SdkDiagnosticClassifier.ClassifyCode(diagnostic));
        }

        [Fact]
        public void UnknownSdkCodesFailClosedAsFatal()
        {
            Assert.True(SdkDiagnosticClassifier.IsFatalCode("GXMCP_SDK_DEGRADED"));
            Assert.Equal("GXMCP_SDK_DEGRADED", SdkDiagnosticClassifier.ClassifyCode("GXMCP_SDK_DEGRADED feature=mirror"));
        }
    }
}
