using System;
using System.Collections.Generic;
using System.Text.RegularExpressions;
using GxMcp.TestSupport;
using Xunit;

namespace GxMcp.Worker.Tests
{
    /// <summary>
    /// <c>SearchRankParallelismBenchmark</c> calibrates
    /// <c>SearchService.ParallelScanThreshold</c> - the candidate-set size at
    /// which PLINQ stops being overhead and starts winning. Its whole value rests
    /// on the per-item work being the production work, and it cannot call
    /// production: the Worker targets net48 against the GeneXus SDK, the benchmark
    /// project targets net10.0, so two scoring functions are hand-ported.
    ///
    /// This pins the half of the port that is still exact.
    ///
    /// <see cref="CosineSimilarityIsStillTheProductionKernel"/> is that half: the
    /// benchmark's copy is semantically identical to
    /// <c>VectorService.CosineSimilarity</c>, so an equality test is meaningful and
    /// it means a production change can no longer leave the benchmark quietly
    /// measuring an older kernel.
    ///
    /// The other half, <c>SemanticScore</c>, is deliberately adapted - it drops the
    /// <c>typeFilter</c> parameter and, more importantly, has fallen behind
    /// production's length guards and its Table/attribute-member branch - so no
    /// equality test can hold it. That drift is documented on the method itself.
    /// </summary>
    public class SearchRankPortParityTests
    {
        private const string Benchmark = "src/GxMcp.Benchmarks/SearchRankParallelismBenchmark.cs";
        private const string VectorService = "src/GxMcp.Worker/Services/VectorService.cs";

        [Fact]
        public void CosineSimilarityIsStillTheProductionKernel()
        {
            // Comments and formatting are stripped so a reformat does not fail this,
            // and compared from the signature so the benchmark's `static` and the
            // service's `public` are not treated as a difference. Anything else -
            // an accumulator regrouped, a chunk size changed, the remainder loop
            // dropped - is a real divergence, and it is exactly the kind that makes
            // a calibration wrong without anything looking broken.
            string benchmark = Normalized(Body(RepoSource.Read(Benchmark), "float CosineSimilarity("));
            string production = Normalized(Body(RepoSource.Read(VectorService), "float CosineSimilarity("));

            Assert.NotNull(benchmark);
            Assert.NotNull(production);
            Assert.Equal(production, benchmark);
        }

        /// <summary>
        /// The braces-balanced text starting at <paramref name="signature"/>.
        /// </summary>
        private static string Body(string source, string signature)
        {
            int at = source.IndexOf(signature, StringComparison.Ordinal);
            if (at < 0) return null;

            int depth = 0;
            bool sawBrace = false;
            for (int i = at; i < source.Length; i++)
            {
                char c = source[i];
                if (c == '{') { depth++; sawBrace = true; }
                else if (c == '}') { depth--; if (sawBrace && depth == 0) return source.Substring(at, i - at + 1); }
            }
            return null;
        }

        /// <summary>
        /// Line comments removed, all whitespace collapsed. Reformatting must not
        /// fail the parity test; only a behavioural edit should.
        /// </summary>
        private static string Normalized(string body)
        {
            if (body == null) return null;
            return Regex.Replace(Regex.Replace(body, @"//[^\n]*", string.Empty), @"\s+", string.Empty);
        }
    }
}