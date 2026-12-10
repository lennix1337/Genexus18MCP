using GxMcp.Worker.Helpers;
using Xunit;

namespace GxMcp.Worker.Tests
{
    /// <summary>
    /// Issue #1170: a patch that put a non-breaking space (&amp;#160;) between two controls was reported as applied
    /// while the SDK had discarded it, because the layout comparison read the text node as ignorable whitespace.
    /// </summary>
    public sealed class XmlEquivalenceNbspTests
    {
        private const string Without = "<GxMultiForm><layout><table><gxButton ControlName=\"btn_cancel\"/></table></layout></GxMultiForm>";
        private const string WithNbsp = "<GxMultiForm><layout><table>&#160;&#160;<gxButton ControlName=\"btn_cancel\"/></table></layout></GxMultiForm>";
        private const string WithIndent = "<GxMultiForm><layout><table>\n    <gxButton ControlName=\"btn_cancel\"/>\n</table></layout></GxMultiForm>";

        [Fact]
        public void ANbspTheSdkDiscardedIsALostWrite()
        {
            Assert.False(XmlEquivalence.AreEquivalent(Without, WithNbsp, XmlEquivalenceOptions.Layout, out string summary));
            Assert.Contains("Child count differs", summary);
        }

        [Fact]
        public void ANbspTheSdkKeptIsEquivalent()
        {
            Assert.True(XmlEquivalence.AreEquivalent(WithNbsp, WithNbsp, XmlEquivalenceOptions.Layout, out _));
        }

        [Fact]
        public void PlainIndentationStaysIgnorable()
        {
            Assert.True(XmlEquivalence.AreEquivalent(Without, WithIndent, XmlEquivalenceOptions.Layout, out _));
        }
    }
}
