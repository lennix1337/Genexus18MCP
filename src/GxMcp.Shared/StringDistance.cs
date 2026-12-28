#nullable enable
using System;

namespace GxMcp.Common
{
    /// <summary>
    /// Canonical Levenshtein edit distance implementation shared across
    /// <c>GxMcp.Gateway</c> and <c>GxMcp.Worker</c> via linked source from
    /// <c>GxMcp.Shared</c>.
    ///
    /// Replaces seven duplicated implementations across both assemblies with one
    /// <c>O(n)</c> single-row algorithm: a zero-allocation <c>stackalloc</c>
    /// <see cref="Span{T}"/> fast path on .NET (<c>#if NET</c>) for targets up to
    /// 128 characters, and a single heap-allocated row buffer fallback for longer
    /// strings and <c>net48</c>.
    /// </summary>
    internal static class StringDistance
    {
#if NET
        private const int StackAllocThreshold = 128;
#endif

        /// <summary>
        /// Computes the Levenshtein edit distance between <paramref name="a"/> and
        /// <paramref name="b"/>.
        /// </summary>
        /// <param name="a">First input string (null is treated as empty).</param>
        /// <param name="b">Second input string (null is treated as empty).</param>
        /// <param name="ignoreCase">
        /// When <c>true</c>, folds characters with <see cref="char.ToLowerInvariant"/>.
        /// </param>
        /// <param name="maxDistance">
        /// Optional non-negative distance ceiling. When set and the minimum distance
        /// exceeds <paramref name="maxDistance"/> (either by length difference, row
        /// minimum early exit, or <paramref name="maxLength"/> overflow), returns
        /// <c>maxDistance + 1</c> (clamped to <see cref="int.MaxValue"/>).
        /// </param>
        /// <param name="maxLength">
        /// Optional non-negative length guard. When either non-empty input exceeds
        /// <paramref name="maxLength"/>, returns <c>maxDistance + 1</c> if
        /// <paramref name="maxDistance"/> is non-negative, or <see cref="int.MaxValue"/>
        /// otherwise.
        /// </param>
        internal static int Levenshtein(
            string? a,
            string? b,
            bool ignoreCase = false,
            int maxDistance = -1,
            int maxLength = -1)
        {
            a ??= string.Empty;
            b ??= string.Empty;

            int m = a.Length;
            int n = b.Length;
            bool hasLimit = maxDistance >= 0;
            int exceeded = hasLimit && maxDistance < int.MaxValue ? maxDistance + 1 : int.MaxValue;

            if (hasLimit && Math.Abs(m - n) > maxDistance) return exceeded;
            if (m == 0) return n;
            if (n == 0) return m;
            if (maxLength >= 0 && (m > maxLength || n > maxLength)) return hasLimit ? exceeded : int.MaxValue;
            if (ReferenceEquals(a, b)) return 0;

#if NET
            if (n <= StackAllocThreshold)
            {
                Span<int> row = stackalloc int[n + 1];
                return Compute(a, b, row, ignoreCase, hasLimit, maxDistance, exceeded);
            }
#endif
            var heapRow = new int[n + 1];
            return Compute(a, b, heapRow, ignoreCase, hasLimit, maxDistance, exceeded);
        }

#if NET
        private static int Compute(
            string a,
            string b,
            Span<int> row,
            bool ignoreCase,
            bool hasLimit,
            int maxDistance,
            int exceeded)
#else
        private static int Compute(
            string a,
            string b,
            int[] row,
            bool ignoreCase,
            bool hasLimit,
            int maxDistance,
            int exceeded)
#endif
        {
            int m = a.Length;
            int n = b.Length;
            for (int j = 0; j <= n; j++) row[j] = j;

            for (int i = 1; i <= m; i++)
            {
                int prevDiag = row[0];
                row[0] = i;
                int rowMin = i;
                char ca = ignoreCase ? char.ToLowerInvariant(a[i - 1]) : a[i - 1];

                for (int j = 1; j <= n; j++)
                {
                    int above = row[j];
                    char cb = ignoreCase ? char.ToLowerInvariant(b[j - 1]) : b[j - 1];
                    int cost = ca == cb ? 0 : 1;
                    int val = Math.Min(Math.Min(above + 1, row[j - 1] + 1), prevDiag + cost);
                    row[j] = val;
                    prevDiag = above;
                    if (val < rowMin) rowMin = val;
                }

                if (hasLimit && rowMin > maxDistance) return exceeded;
            }

            return row[n];
        }
    }
}
