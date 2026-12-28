using GxMcp.Common;
using GxMcp.Worker.Services;
using Xunit;

namespace GxMcp.Worker.Tests
{
    /// <summary>
    /// Verifies the shared <c>GxMcp.Common.StringDistance.Levenshtein</c> helper
    /// compiled into <c>GxMcp.Worker</c> (<c>net48</c> heap path) and its Worker
    /// delegators (<c>PropertyService.Levenshtein</c>,
    /// <c>PatchTextEditor.LevenshteinDistance</c>, and
    /// <c>PatchService.LevenshteinDistance</c>).
    /// </summary>
    public class StringDistanceTests
    {
        [Theory]
        [InlineData(null, null, 0)]
        [InlineData(null, "hello", 5)]
        [InlineData("hello", null, 5)]
        [InlineData("", "", 0)]
        [InlineData("kitten", "sitting", 3)]
        public void Levenshtein_HandlesNullsAndClassicCases(string a, string b, int expected)
        {
            Assert.Equal(expected, StringDistance.Levenshtein(a, b));
        }

        [Fact]
        public void Levenshtein_IgnoreCaseMaxDistanceAndMaxLength()
        {
            Assert.Equal(0, StringDistance.Levenshtein("PropName", "propname", ignoreCase: true));
            Assert.Equal(2, StringDistance.Levenshtein("PropName", "propname", ignoreCase: false));
            Assert.Equal(2, StringDistance.Levenshtein("kitten", "sitting", maxDistance: 1));
            Assert.Equal(int.MaxValue, StringDistance.Levenshtein("abcdef", "abcdef", maxLength: 5));
            Assert.Equal(3, StringDistance.Levenshtein("abcdef", "abcdef", maxDistance: 2, maxLength: 5));
        }

        [Fact]
        public void Levenshtein_LongStringsAbove128Characters()
        {
            string a = new string('x', 160);
            string b = "Y" + new string('x', 158) + "Z";
            Assert.Equal(2, StringDistance.Levenshtein(a, b));
            Assert.Equal(0, StringDistance.Levenshtein(a, new string('X', 160), ignoreCase: true));
        }

        [Fact]
        public void WorkerDelegators_ForwardToSharedStringDistance()
        {
            Assert.Equal(0, PropertyService.Levenshtein("Description", "description"));
            Assert.Equal(1, PropertyService.Levenshtein("Descripton", "description"));

            Assert.Equal(3, PatchTextEditor.LevenshteinDistance("kitten", "sitting"));
            Assert.Equal(2, PatchTextEditor.LevenshteinDistance("kitten", "sitting", 1));
            Assert.Equal(int.MaxValue, PatchTextEditor.LevenshteinDistance(new string('a', 4097), new string('a', 4097)));
            Assert.Equal(4, PatchTextEditor.LevenshteinDistance(new string('a', 4097), new string('a', 4097), 3));

            Assert.Equal(3, PatchService.LevenshteinDistance("kitten", "sitting"));
            Assert.Equal(2, PatchService.LevenshteinDistance("kitten", "sitting", 1));
        }
    }
}
