using System;
using System.IO;
using System.Linq;
using GxMcp.TestSupport;
using Newtonsoft.Json.Linq;
using Xunit;

namespace GxMcp.Worker.Tests
{
    /// <summary>
    /// Five visual readers resolved their object and its visual context by hand, and
    /// the <c>InvalidVisualXml</c> envelope was written out three times - already
    /// drifted, with one copy dropping "or inspecting the part directly" from the
    /// hint and rewording the recovery step behind the same error code.
    ///
    /// They are now <c>BeginVisualRead</c> and <c>InvalidVisualXml</c>. What is
    /// pinned here is the fail-closed ordering, which is the part that matters: a
    /// reader that skipped a step would walk a document it never confirmed it could
    /// parse.
    /// </summary>
    public class LayoutReadPrologueTests
    {
        private static string LayoutService() =>
            RepoSource.Read("src", "GxMcp.Worker", "Services", "LayoutService.cs");

        [Fact]
        public void ThePrologueFailsClosedInOrder()
        {
            // The order is the contract: no object, then no readable context, and
            // only then does the caller look at the document.
            string body = SourceAssert.MethodBody(LayoutService(), "private VisualReadSetup BeginVisualRead(string target)");

            int findObject = body.IndexOf("_objectService.FindObject(target)", StringComparison.Ordinal);
            int notFound = body.IndexOf("VisualObjectNotFound(target)", StringComparison.Ordinal);
            int load = body.IndexOf("LoadVisualContext(obj, target, VisualSurface.Any)", StringComparison.Ordinal);
            int ctxError = body.IndexOf("context.Error", StringComparison.Ordinal);

            Assert.True(findObject >= 0, "the object lookup is gone");
            Assert.True(notFound > findObject, "the object guard must follow the lookup");
            Assert.True(load > notFound, "the context load must follow the object guard");
            Assert.True(ctxError > load, "the context guard must follow the load");
        }

        [Fact]
        public void NeitherGuardIsWeakenedByAnExtraCondition()
        {
            // Ordering alone is not enough: narrowing either guard with an extra
            // condition leaves the steps in the same order while letting a failed
            // read continue past the check. Both guards are pinned to the whole
            // condition, not to its position.
            string body = SourceAssert.MethodBody(LayoutService(), "private VisualReadSetup BeginVisualRead(string target)");

            Assert.Equal(1, SourceAssert.Count(body, "if (obj == null)"));
            Assert.DoesNotContain("if (obj == null &&", body);
            Assert.DoesNotContain("if (obj != null)", body);

            Assert.Equal(1, SourceAssert.Count(body, "if (context.Error != null)"));
            Assert.DoesNotContain("context.Error != null &&", body);
            Assert.DoesNotContain("context.Error == null", body);
        }
    }
}
