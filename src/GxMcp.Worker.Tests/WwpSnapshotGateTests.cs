using System;
using System.Linq;
using System.Runtime.Serialization;
using GxMcp.TestSupport;
using GxMcp.Worker.Helpers;
using GxMcp.Worker.Services;
using Xunit;

namespace GxMcp.Worker.Tests
{
    /// <summary>
    /// A WWP mutation may only proceed when it captured everything it needs to prove
    /// what it changed: the object's own native bytes, its resolved parent, that
    /// parent's WebForm text, and before-snapshots of both the PatternInstance and the
    /// WebForm. If any is missing the operation refuses rather than stage a change it
    /// cannot verify or roll back.
    ///
    /// That five-term check was written out identically at all five call sites. Five
    /// terms is enough that dropping one is easy and invisible: the term disappears,
    /// every test still passes because nothing exercised a missing snapshot, and the
    /// next real failure is a mutation applied without the state needed to roll it
    /// back. So it is now <c>WwpSnapshotsIncomplete</c>, and these check all five terms
    /// individually - which a source-level check could not do, since it cannot tell a
    /// dropped term from a renamed one.
    ///
    /// <para>
    /// Only the condition is shared. The five refusals that follow it are three
    /// different contracts - two report only <c>snapshot</c> and <c>persisted</c>, three
    /// add diagnostic booleans, and one reports them through <c>errorExtra</c> so they
    /// land inside <c>error</c> rather than at the envelope's top level. Unifying those
    /// would change where a client reads the fields from, so each site keeps its own.
    /// </para>
    /// </summary>
    public class WwpSnapshotGateTests
    {
        private static WwpActionService.SnapshotBundle Complete()
        {
            return new WwpActionService.SnapshotBundle
            {
                Pattern = new EditSnapshotStore.SnapshotInfo(),
                WebForm = new EditSnapshotStore.SnapshotInfo(),
            };
        }

        /// <summary>
        /// A non-null <c>KBObject</c> to stand in for a resolved parent.
        /// </summary>
        /// <remarks>
        /// The gate only ever compares this to null, so an uninitialised instance is
        /// the whole of what the predicate needs - and the SDK type has no constructor
        /// reachable from a test. <c>FormatterServices.GetUninitializedObject</c> is how
        /// the rest of this suite builds SDK objects. Nothing here reads a property on
        /// it, so no field being unset is not a hazard.
        /// </remarks>
        private static Artech.Architecture.Common.Objects.KBObject Parent()
        {
            return (Artech.Architecture.Common.Objects.KBObject)
                FormatterServices.GetUninitializedObject(typeof(Artech.Architecture.Common.Objects.KBObject));
        }

        /// <summary>
        /// Nothing missing: the mutation may proceed. The baseline every other case is
        /// measured against - a gate that refused here would break all five operations,
        /// and one that passed with something missing would let them stage an
        /// unverifiable change.
        /// </summary>
        [Fact]
        public void NothingMissingMeansTheGateIsSatisfied()
        {
            Assert.False(WwpActionService.WwpSnapshotsIncomplete(
                new byte[] { 1 }, Parent(), "webForm", Complete()));
        }

        /// <summary>
        /// Each of the five, missing one at a time.
        /// </summary>
        /// <remarks>
        /// Every term is checked on its own, because the failure mode this guards
        /// against is precisely one term quietly going away. A single "everything
        /// present" case would pass with any subset of the terms left in place.
        /// </remarks>
        [Fact]
        public void EachMissingThingAloneIsEnoughToRefuse()
        {
            var parent = Parent();
            var bytes = new byte[] { 1 };

            // The object's own native bytes.
            Assert.True(WwpActionService.WwpSnapshotsIncomplete(
                null, parent, "webForm", Complete()));

            // Its resolved parent.
            Assert.True(WwpActionService.WwpSnapshotsIncomplete(
                bytes, null, "webForm", Complete()));

            // The parent's WebForm text.
            Assert.True(WwpActionService.WwpSnapshotsIncomplete(
                bytes, parent, null, Complete()));

            // And each of the two snapshots individually - a bundle where only the
            // PatternInstance was captured still cannot prove the change.
            var noPattern = Complete();
            noPattern.Pattern = null;
            Assert.True(WwpActionService.WwpSnapshotsIncomplete(bytes, parent, "webForm", noPattern));

            var noWebForm = Complete();
            noWebForm.WebForm = null;
            Assert.True(WwpActionService.WwpSnapshotsIncomplete(bytes, parent, "webForm", noWebForm));
        }

        [Fact]
        public void SeveralThingsMissingAtOnceIsStillJustARefusal()
        {
            // The gate is a boolean, not a count: callers use it to choose one of two
            // paths, and nothing downstream asks how many things were absent.
            Assert.True(WwpActionService.WwpSnapshotsIncomplete(null, null, null, new WwpActionService.SnapshotBundle()));
        }

        /// <summary>
        /// The condition is stated once and every WWP operation goes through it.
        ///
        /// Per file, so a new operation cannot arrive with its own copy and an existing
        /// one cannot quietly go back to spelling out the terms.
        /// </summary>
        [Fact]
        public void TheConditionIsStatedOnceAndEveryOperationUsesIt()
        {
            string router = RepoSource.WithoutComments(Read("WwpActionService.cs"));
            Assert.Equal(1, SourceAssert.Count(router, "internal static bool WwpSnapshotsIncomplete("));

            // All five terms, in the helper. Counted here as well as behaviourally,
            // because the source is what a reader consults.
            string body = SourceAssert.MethodBody(router, "internal static bool WwpSnapshotsIncomplete(");
            Assert.Equal(1, SourceAssert.Count(body, "nativeBytes == null"));
            Assert.Equal(1, SourceAssert.Count(body, "parent == null"));
            Assert.Equal(1, SourceAssert.Count(body, "parentWebFormBefore == null"));
            Assert.Equal(1, SourceAssert.Count(body, "snapshots.Pattern == null"));
            Assert.Equal(1, SourceAssert.Count(body, "snapshots.WebForm == null"));

            foreach (string file in new[]
            {
                "WwpActionService.FormActions.cs",
                "WwpActionService.Grid.cs",
                "WwpActionService.Tables.cs",
                "WwpActionService.Tabs.cs",
                "WwpActionService.WebComponentReplacement.cs",
            })
            {
                string source = RepoSource.WithoutComments(Read(file));
                Assert.True(SourceAssert.Count(source, "WwpSnapshotsIncomplete(nativeBytes, parent, parentWebFormBefore, snapshots)") == 1, file + ": call site");
                Assert.True(source.IndexOf("nativeBytes == null || parent == null", StringComparison.Ordinal) < 0, file + ": the terms are spelled out again");
            }
        }

        private static string Read(string file)
        {
            return RepoSource.Read("src", "GxMcp.Worker", "Services", file);
        }
    }
}
