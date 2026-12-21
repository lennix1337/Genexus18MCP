namespace GxMcp.Common
{
    /// <summary>
    /// The allowlist that guards every caller-supplied path segment before it
    /// reaches <see cref="System.IO.Path"/> or a shell. It exists once because the
    /// segments are LLM-controlled: a segment carrying <c>..\..\x</c> escapes the
    /// intended tree, and in <c>genexus_time_travel</c> the same value also reaches
    /// <c>git</c> as an argument.
    ///
    /// It previously existed three times — <c>KbImportHelper.IsSafeSegment</c>
    /// (Gateway), <c>TimeTravelService.IsSafeObjectName</c> and
    /// <c>ApiIntrospectService.IsSafeBaselineName</c> (Worker) — with the same
    /// character class but different length ceilings. A guard like this is worth
    /// exactly one copy: an allowlist that drifts is a traversal hole that only
    /// opens on the copy nobody updated.
    ///
    /// Compiled into both <c>GxMcp.Gateway</c> and <c>GxMcp.Worker</c> via linked
    /// source from <c>GxMcp.Shared</c> so both assemblies share one canonical
    /// allowlist.
    /// </summary>
    internal static class SafePathSegment
    {
        /// <summary>
        /// Longest accepted segment. The originals used 200 on the Gateway and
        /// time-travel paths and 64 for baselines; 200 is kept as the default so no
        /// caller becomes stricter than it was, and callers with a tighter
        /// requirement pass their own ceiling.
        /// </summary>
        internal const int MaxLength = 200;

        /// <summary>
        /// True when <paramref name="value"/> is a single path segment safe to
        /// combine: 1..<paramref name="maxLength"/> characters, each a letter,
        /// digit, <c>_</c>, <c>.</c> or <c>-</c>, and not a traversal marker.
        /// </summary>
        internal static bool IsSafe(string value, int maxLength = MaxLength)
        {
            if (string.IsNullOrWhiteSpace(value) || value.Length > maxLength) return false;
            foreach (var c in value)
            {
                if (!(char.IsLetterOrDigit(c) || c == '_' || c == '.' || c == '-')) return false;
            }
            // Defence in depth: an allowlist admits "." and "..", so reject them
            // explicitly.
            return value != "." && value != "..";
        }
    }
}
