using System;
using GxMcp.TestSupport;
using Xunit;

namespace GxMcp.Worker.Tests
{
    /// <summary>
    /// The source-shape helpers the guards are built from, defined once.
    /// </summary>
    /// <remarks>
    /// <para>
    /// This exists because of what happened when they were not. The comment-stripper
    /// had seventeen private copies, and one of them had diverged enough to delete a
    /// third of a production file - while every test using it still passed, because an
    /// assertion that code is <em>present</em> answers yes automatically once the
    /// stripper has removed it. Nothing about that failure looks like a test problem.
    /// </para>
    ///
    /// <para>
    /// A copied helper is a helper that can drift, and drift is invisible in both
    /// directions at once: a stricter copy fails tests that should pass, and a looser
    /// one passes tests that should fail. The second is the dangerous one.
    /// </para>
    /// </remarks>
    public class SourceAssertSingleSourceTests
    {
        [Fact]
        public void CountIsOrdinalAndDoesNotCountOverlaps()
        {
            Assert.Equal(0, SourceAssert.Count("abc", "z"));
            Assert.Equal(1, SourceAssert.Count("abc", "abc"));

            // "aaaa" holds "aa" twice, not three times: the search resumes after each
            // hit, so occurrences never overlap. Counting the overlapping third would
            // turn a duplicated shape into a report of three copies when there are two.
            Assert.Equal(2, SourceAssert.Count("aaaa", "aa"));
            Assert.Equal(2, SourceAssert.Count("aaaaaaa", "aaa"));

            // Case-sensitive: the guards use this to assert a specific spelling exists,
            // so a case-insensitive count would pass on the wrong one.
            Assert.Equal(0, SourceAssert.Count("StaleObject", "staleobject"));
            Assert.Equal(1, SourceAssert.Count("StaleObject", "StaleObject"));

            // An empty needle is refused rather than counted. The search advances by the
            // needle's length, so an empty one never moves - the loop spins forever.
            // All twenty-four copies this replaced had that, and none was ever called
            // that way, which is how it stayed hidden in twenty test classes.
            Exception empty = null;
            try { SourceAssert.Count("abcd", ""); }
            catch (Exception ex) { empty = ex; }
            Assert.True(empty != null, "an empty needle was counted instead of refused");

            Assert.Equal(0, SourceAssert.Count("", "a"));
            Assert.Equal(0, SourceAssert.Count("abc", "d"));
        }

        /// <summary>
        /// The body extractor balances braces and skips string literals, so a body
        /// containing a lambda, a nested type or a brace inside a string is still
        /// delimited correctly.
        /// </summary>
        /// <remarks>
        /// The string case is the one that matters, and it is a bug rather than a
        /// refinement. <c>var t = "{";</c> holds an unmatched brace, so a naive scan
        /// never returns to depth zero and the extracted "body" runs on through every
        /// member after it - turning an assertion about the body into one about the
        /// rest of the file. All thirteen copies this replaced had that behaviour; none
        /// of their tests contained a brace inside a string, so none noticed.
        /// </remarks>
        [Fact]
        public void MethodBodyBraceBalancesThroughStringsLambdasAndNestedTypes()
        {
            string source = string.Join("\n",
                "class C",
                "{",
                "    void A() { var s = \"}}}\"; }",
                "    void B() { Func<int,int> f = x => x + 1; }",
                "    class Nested { void D() { } }",
                "    void Target(int x)",
                "    {",
                "        if (x > 0) { x--; }",
                "        var t = \"{\";",
                "    }",
                "    void After() { }",
                "}");

            string body = SourceAssert.MethodBody(source, "void Target(int x)");

            Assert.Contains("if (x > 0) { x--; }", body);
            Assert.Contains("var t = \"{\";", body);
            Assert.DoesNotContain("void After()", body);

            // Ends at the member's own closing brace, inclusive.
            Assert.EndsWith("}", body.TrimEnd());
        }

        [Fact]
        public void MethodBodyFailsLoudlyOnAMissingDeclaration()
        {
            // An absent declaration has to be a failure with the declaration named, not
            // a null that the caller's own assertion then reports as something else.
            Exception failure = null;
            try
            {
                SourceAssert.MethodBody("class C { }", "void Missing()");
            }
            catch (Exception ex)
            {
                failure = ex;
            }

            Assert.True(failure != null, "a missing declaration returned instead of failing");
            Assert.Contains("void Missing()", failure.Message);
        }

        [Fact]
        public void NormaliseNewlinesMakesOneSpellingMatchEitherLineEnding()
        {
            // The repository is CRLF, so a needle written with \n would not match a file
            // containing \r\n at all - and the assertion would then be reporting on the
            // checkout rather than on the code.
            string lf = SourceAssert.NormaliseNewlines("a\r\nb");
            string crlf = SourceAssert.NormaliseNewlines("a\nb");

            Assert.Equal("a\nb", lf);
            Assert.Equal("a\nb", crlf);
            Assert.Equal(1, SourceAssert.Count(lf, "a\nb"));
            Assert.Equal(1, SourceAssert.Count(crlf, "a\nb"));

            // A lone \r is left alone: it is not a line ending this repository uses, and
            // rewriting it would change text that is not a line break.
            Assert.Equal("a\rb", SourceAssert.NormaliseNewlines("a\rb"));
        }
    }
}