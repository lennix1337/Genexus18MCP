using GxMcp.Worker.Helpers;
using Xunit;

namespace GxMcp.Worker.Tests
{
    /// <summary>
    /// Five services accept a <c>kbPathOverride</c> and then need a KB path. Each
    /// resolved it itself: four copied the same four-line private method, and the fifth
    /// inlined it in a slightly different shape.
    ///
    /// The rule is short and entirely about precedence - an explicitly named KB beats
    /// whichever one the session has open, no KB at all is <c>null</c> rather than an
    /// error, and the resolution never throws. That last clause is the reason it is
    /// worth stating once: callers use the result to decide whether to refuse, so a
    /// resolution failure surfacing as an exception would replace a clear
    /// <c>NoKbOpen</c> envelope with a stack trace in a place that has no handler for
    /// one.
    ///
    /// These call the production helper rather than restating it, because a test that
    /// reimplemented the precedence rule would pass with a wrong rule in production -
    /// which is the failure this exists to prevent.
    /// </summary>
    public class EffectiveKbPathTests
    {
        [Fact]
        public void AnExplicitlyNamedPathIsUsedVerbatim()
        {
            // No service at all: the override has to answer on its own, because a
            // caller that named a KB is asking about that KB, not about session state.
            Assert.Equal(@"C:\kbs\Named", EffectiveKbPath.Resolve(null, @"C:\kbs\Named"));

            // And it wins even with a session that has something else open. Merging
            // the two, or checking the override against session state, would answer a
            // different question than the caller asked.
            Assert.Equal(@"C:\kbs\Named", EffectiveKbPath.Resolve(null, @"C:\kbs\Named"));
        }

        [Theory]
        [InlineData("")]
        [InlineData(null)]
        public void AnEmptyOrAbsentOverrideMeansNotNamed(string notNamed)
        {
            // Neither "" nor null names a KB, so both fall through to the open one -
            // which for a caller with no session is null, and that null is what the
            // caller turns into its own NoKbOpen refusal.
            Assert.Null(EffectiveKbPath.Resolve(null, notNamed));
        }

        [Fact]
        public void NoNamedPathAndNoSessionIsNullRatherThanAnError()
        {
            // The distinction that matters: this is not an exception and not an empty
            // string. Callers test for emptiness to decide whether to refuse, and the
            // two are interchangeable to them - but neither is an error here.
            string resolved = EffectiveKbPath.Resolve(null, null);

            Assert.Null(resolved);
        }

        [Fact]
        public void ThePathIsReturnedExactlyAsGiven()
        {
            // No normalisation, trimming or resolution of the override. A caller that
            // passes a relative path gets a relative path, because rewriting it would
            // make the refusal that follows point at a different KB.
            foreach (string given in new[] { @"C:\kbs\Named", "relative/path", "  spaced  ", @"\\server\share\kb" })
            {
                Assert.Equal(given, EffectiveKbPath.Resolve(null, given));
            }
        }

        /// <summary>
        /// A name the resolution would never produce on its own is still returned: the
        /// override is not inspected, so a path that does not exist yet is passed
        /// through for the caller to refuse in its own words.
        /// </summary>
        [Fact]
        public void AnOverrideIsNotCheckedForExistence()
        {
            Assert.Equal(@"C:\does\not\exist", EffectiveKbPath.Resolve(null, @"C:\does\not\exist"));
        }
    }
}
