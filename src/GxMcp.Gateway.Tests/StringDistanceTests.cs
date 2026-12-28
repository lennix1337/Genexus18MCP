using System;
using System.IO;
using System.Linq;
using GxMcp.Common;
using GxMcp.Gateway;
using GxMcp.TestSupport;
using Xunit;

namespace GxMcp.Gateway.Tests
{
    public class StringDistanceTests
    {
        [Theory]
        [InlineData(null, null, 0)]
        [InlineData(null, "", 0)]
        [InlineData("", null, 0)]
        [InlineData(null, "hello", 5)]
        [InlineData("hello", null, 5)]
        [InlineData("", "", 0)]
        [InlineData("", "abc", 3)]
        [InlineData("abc", "", 3)]
        [InlineData("abc", "abc", 0)]
        [InlineData("kitten", "sitting", 3)]
        [InlineData("saturday", "sunday", 3)]
        public void Levenshtein_HandlesNullsEmptyAndClassicCases(string? a, string? b, int expected)
        {
            Assert.Equal(expected, StringDistance.Levenshtein(a, b));
        }

        [Fact]
        public void Levenshtein_RespectsIgnoreCaseOption()
        {
            Assert.Equal(2, StringDistance.Levenshtein("Set_Attribute", "set_attribute", ignoreCase: false));
            Assert.Equal(0, StringDistance.Levenshtein("Set_Attribute", "set_attribute", ignoreCase: true));
            Assert.Equal(1, StringDistance.Levenshtein("Set_Atribute", "set_attribute", ignoreCase: true));
            Assert.Equal(3, StringDistance.Levenshtein("Set_Atribute", "set_attribute", ignoreCase: false));
        }

        [Fact]
        public void Levenshtein_MaxDistanceEarlyExitAndBoundary()
        {
            // Length difference exceeds maxDistance -> immediate maxDistance + 1
            Assert.Equal(3, StringDistance.Levenshtein("a", "abcd", maxDistance: 2));
            Assert.Equal(3, StringDistance.Levenshtein(null, "hello", maxDistance: 2));
            Assert.Equal(3, StringDistance.Levenshtein("hello", null, maxDistance: 2));

            // Row minimum exceeds maxDistance mid-computation -> maxDistance + 1
            Assert.Equal(2, StringDistance.Levenshtein("kitten", "sitting", maxDistance: 1));
            Assert.Equal(3, StringDistance.Levenshtein("kitten", "sitting", maxDistance: 2));

            // Exact match at boundary returns actual distance
            Assert.Equal(3, StringDistance.Levenshtein("kitten", "sitting", maxDistance: 3));
            Assert.Equal(0, StringDistance.Levenshtein("same", "same", maxDistance: 0));
            Assert.Equal(1, StringDistance.Levenshtein("same", "sane", maxDistance: 0));

            // Guard against overflow when maxDistance == int.MaxValue
            Assert.Equal(3, StringDistance.Levenshtein("kitten", "sitting", maxDistance: int.MaxValue));
        }

        [Fact]
        public void Levenshtein_MaxLengthGuardPreservesPatchTextEditorSemantics()
        {
            string longA = new string('a', 10);
            string longB = new string('a', 10);

            // Within limit (inclusive): computes normally
            Assert.Equal(0, StringDistance.Levenshtein(longA, longB, maxLength: 10));
            Assert.Equal(1, StringDistance.Levenshtein("aaaaaaaaab", longB, maxLength: 10));

            // Exceeds maxLength without maxDistance -> int.MaxValue (even when identical)
            Assert.Equal(int.MaxValue, StringDistance.Levenshtein(longA, longB, maxLength: 9));
            Assert.Equal(int.MaxValue, StringDistance.Levenshtein("short", new string('x', 10), maxLength: 9));

            // Exceeds maxLength with maxDistance >= 0 -> maxDistance + 1
            Assert.Equal(4, StringDistance.Levenshtein(longA, longB, maxDistance: 3, maxLength: 9));
            Assert.Equal(1, StringDistance.Levenshtein(longA, longB, maxDistance: 0, maxLength: 9));

            // Empty string short-circuits before maxLength check (matches PatchTextEditor)
            Assert.Equal(10, StringDistance.Levenshtein("", longB, maxLength: 9));
            Assert.Equal(10, StringDistance.Levenshtein(longA, "", maxLength: 9));
        }

        [Fact]
        public void Levenshtein_LongStringsAbove128CharactersUseHeapFallbackCorrectly()
        {
            // Boundary at 128 (stackalloc) and 129+ (heap fallback)
            string base128 = new string('a', 128);
            string mod128 = new string('a', 64) + "X" + new string('a', 63);
            Assert.Equal(1, StringDistance.Levenshtein(base128, mod128));
            Assert.Equal(1, StringDistance.Levenshtein(base128, mod128, ignoreCase: true));

            string base200 = new string('a', 200);
            string mod200 = "b" + new string('a', 98) + "C" + new string('a', 99) + "d";
            Assert.Equal(3, StringDistance.Levenshtein(base200, mod200));
            Assert.Equal(3, StringDistance.Levenshtein(base200, mod200, ignoreCase: true));

            // Case-only difference on >128 char strings
            string upper200 = new string('A', 200);
            Assert.Equal(200, StringDistance.Levenshtein(base200, upper200, ignoreCase: false));
            Assert.Equal(0, StringDistance.Levenshtein(base200, upper200, ignoreCase: true));

            // Early exit on >128 char strings
            string allB200 = new string('b', 200);
            Assert.Equal(6, StringDistance.Levenshtein(base200, allB200, maxDistance: 5));
        }

        [Fact]
        public void DidYouMean_ShortStringLevenshteinAllocatesZeroHeapBytes()
        {
            // Warm up JIT
            Assert.Equal(1, DidYouMean.Levenshtein("genexus_querry", "genexus_query"));

            long before = GC.GetAllocatedBytesForCurrentThread();
            int dist = DidYouMean.Levenshtein("genexus_querry", "genexus_query");
            long after = GC.GetAllocatedBytesForCurrentThread();

            Assert.Equal(1, dist);
            Assert.Equal(0, after - before);
        }

        [Fact]
        public void SharedHelperIsLinkedInBothAssembliesAndUsedByAllSevenCallSites()
        {
            const string linkedCompile = @"..\GxMcp.Shared\StringDistance.cs";
            Assert.Contains(linkedCompile, RepoSource.Read("src", "GxMcp.Gateway", "GxMcp.Gateway.csproj"));
            Assert.Contains(linkedCompile, RepoSource.Read("src", "GxMcp.Worker", "GxMcp.Worker.csproj"));

            string[] callSites =
            {
                RepoSource.PathOf("src", "GxMcp.Gateway", "DidYouMean.cs"),
                RepoSource.PathOf("src", "GxMcp.Worker", "Services", "PropertyService.cs"),
                RepoSource.PathOf("src", "GxMcp.Worker", "Services", "PatchTextEditor.cs"),
                RepoSource.PathOf("src", "GxMcp.Worker", "Helpers", "VariableTypeResolver.cs"),
                RepoSource.PathOf("src", "GxMcp.Worker", "Helpers", "DiffBuilder.cs"),
                RepoSource.PathOf("src", "GxMcp.Worker", "Helpers", "PatternSdkAttributeCheck.cs"),
                RepoSource.PathOf("src", "GxMcp.Worker", "Helpers", "WwpComboProperties.cs"),
            };

            foreach (string file in callSites)
            {
                string src = File.ReadAllText(file);
                Assert.Contains("StringDistance.Levenshtein(", src);
                Assert.DoesNotContain("private static int EditDistance(", src);
                Assert.DoesNotContain("private static int Levenshtein(", src);
                Assert.DoesNotContain("private static int LevenshteinDistance(", src);
            }
        }
    }
}
