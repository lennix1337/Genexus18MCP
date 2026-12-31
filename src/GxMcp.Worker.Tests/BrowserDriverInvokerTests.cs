using System;
using GxMcp.Worker.Services;
using Newtonsoft.Json.Linq;
using Xunit;

namespace GxMcp.Worker.Tests
{
    public class BrowserDriverInvokerTests
    {
        [Fact]
        public void BuildArguments_NativeExecutableUsesQuotedLogicalArguments()
        {
            var args = BrowserDriverProcess.BuildArguments(new[] { "open", "https://example.test/a?x=1&y=2", "C:\\tmp\\a b.png" });
            Assert.Equal("\"open\" \"https://example.test/a?x=1&y=2\" \"C:\\tmp\\a b.png\"", args);
        }

        [Fact]
        public void BuildShimArguments_EscapesCommandMetacharacters()
        {
            var args = BrowserDriverProcess.BuildShimArguments("C:\\tools\\driver.cmd", new[] { "eval", "a & b | c > d" });
            Assert.DoesNotContain(" & ", args);
            Assert.Contains("^&", args);
            Assert.Contains("^|", args);
            Assert.Contains("^>", args);
        }

        [Theory]
        [InlineData("C:\\tools\\driver.cmd", "eval", "bad\r\nvalue")]
        [InlineData("C:\\tools\\driver.cmd", "eval", "bad%PATH%value")]
        public void BuildShimArguments_RejectsControlAndExpansionCharacters(string path, string verb, string value)
        {
            Assert.Throws<ArgumentException>(() => BrowserDriverProcess.BuildShimArguments(path, new[] { verb, value }));
        }

        [Fact]
        public void BuildShimArguments_RejectsUnsupportedDriverExtension()
        {
            Assert.Throws<ArgumentException>(() => BrowserDriverProcess.BuildShimArguments("driver.ps1", new[] { "open" }));
        }

        [Fact]
        public void Invoke_ReturnsExitErrorFromShim()
        {
            var path = System.IO.Path.Combine(System.IO.Path.GetTempPath(), "gx-driver-" + Guid.NewGuid().ToString("N") + ".cmd");
            System.IO.File.WriteAllText(path, "@echo off\r\nexit /b 7\r\n");
            try
            {
                var result = new DefaultBrowserDriverInvoker(path).Invoke("open", 5000);
                Assert.Equal(7, result.ExitCode);
                Assert.False(result.TimedOut);
            }
            finally { try { System.IO.File.Delete(path); } catch { } }
        }

        [Fact]
        public void Invoke_ReturnsTimeoutForHungShim()
        {
            var path = System.IO.Path.Combine(System.IO.Path.GetTempPath(), "gx-driver-" + Guid.NewGuid().ToString("N") + ".cmd");
            System.IO.File.WriteAllText(path, "@echo off\r\nping 127.0.0.1 -n 20 >nul\r\n");
            try
            {
                var result = new DefaultBrowserDriverInvoker(path).Invoke("open", 50);
                Assert.True(result.TimedOut);
                Assert.Equal(-1, result.ExitCode);
            }
            finally { try { System.IO.File.Delete(path); } catch { } }
        }

        [Theory]
        [InlineData(null, "\"\"")]
        [InlineData("", "\"\"")]
        [InlineData("MyPanel.aspx", "\"MyPanel.aspx\"")]
        [InlineData("C:\\tmp\\shot.png", "\"C:\\\\tmp\\\\shot.png\"")]
        [InlineData("say \"hi\"", "\"say \\\"hi\\\"\"")]
        [InlineData("a\\\"b", "\"a\\\\\\\"b\"")]
        public void QuoteLegacyArgument_PreservesLegacyEscapingAndAlwaysWraps(string input, string expected)
        {
            Assert.Equal(expected, BrowserDriverProcess.QuoteLegacyArgument(input));
        }

        [Theory]
        [InlineData(null)]
        [InlineData("")]
        [InlineData("   \t\r\n  ")]
        [InlineData("{\"error\":\"not-an-array\"}")]
        [InlineData("\"scalar\"")]
        [InlineData("123")]
        [InlineData("not valid json")]
        public void ParseJsonArrayOrEmpty_ReturnsEmptyArrayForBlankNonArrayOrMalformedInputs(string raw)
        {
            var parsed = BrowserDriverProcess.ParseJsonArrayOrEmpty(raw);
            Assert.NotNull(parsed);
            Assert.Empty(parsed);
        }

        [Fact]
        public void ParseJsonArrayOrEmpty_ReturnsParsedArrayForValidJsonArray()
        {
            var parsed = BrowserDriverProcess.ParseJsonArrayOrEmpty("  [{\"msg\":\"err\"}, 42]  ");
            Assert.Equal(2, parsed.Count);
            Assert.Equal("err", parsed[0]["msg"]?.ToString());
            Assert.Equal(42, (int)parsed[1]);
        }
    }
}
