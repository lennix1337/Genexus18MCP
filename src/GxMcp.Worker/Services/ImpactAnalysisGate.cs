using System;
using System.Threading;

namespace GxMcp.Worker.Services
{
    /// <summary>
    /// One database impact analysis of the Knowledge Base at a time, inside this Worker. The deep analysis the
    /// Worker runs in process (reorg_preview, reorg_impact deep=true) and the MSBuild run of lifecycle
    /// action=reorg_script write the same analysis files in the Knowledge Base folder; started together, the
    /// MSBuild run loses a file to the other and stalls. A Worker serves one Knowledge Base, so one gate for
    /// the process is one gate per Knowledge Base. It does not reach an analysis another process runs (the IDE).
    /// </summary>
    internal static class ImpactAnalysisGate
    {
        private static readonly SemaphoreSlim Gate = new SemaphoreSlim(1, 1);
        private static volatile string _holder;

        /// <summary>Who holds the gate, or null when it is free.</summary>
        internal static string Holder => _holder;

        /// <summary>Take the gate, waiting at most <paramref name="millisecondsTimeout"/>. Whoever gets true
        /// must call <see cref="Exit"/> once.</summary>
        internal static bool TryEnter(string holder, int millisecondsTimeout)
        {
            if (!Gate.Wait(millisecondsTimeout)) return false;
            _holder = holder;
            return true;
        }

        internal static void Exit()
        {
            _holder = null;
            Gate.Release();
        }

        /// <summary>
        /// Run an in-process analysis under the gate, or refuse at once when another one holds it. The
        /// caller's thread serves every other request to this Worker, so it never waits here.
        /// </summary>
        internal static T Run<T>(string holder, Func<T> analysis)
        {
            if (!TryEnter(holder, 0)) throw new ImpactAnalysisBusyException(_holder);
            try { return analysis(); }
            finally { Exit(); }
        }
    }

    /// <summary>
    /// The analysis did not run: another one holds the gate. It is not a failed analysis, and whoever asked
    /// can ask again when the other one ends, so callers answer it apart from the failures of an analysis.
    /// </summary>
    internal sealed class ImpactAnalysisBusyException : InvalidOperationException
    {
        internal ImpactAnalysisBusyException(string holder)
            : base("Another database impact analysis of this Knowledge Base is running in this Worker ("
                + (holder ?? "unknown") + "), and the two write the same analysis files. Run this one again when it ends.")
        {
            Holder = holder;
        }

        /// <summary>Who held the gate, when it could be read.</summary>
        internal string Holder { get; }
    }
}
