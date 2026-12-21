using GxMcp.Worker.Services;
using Xunit;

namespace GxMcp.Worker.Tests
{
    /// <summary>
    /// Verifies that the Worker entry points (<c>TimeTravelService</c> and
    /// <c>ApiIntrospectService</c>) delegate to the shared
    /// <c>GxMcp.Common.SafePathSegment</c> allowlist compiled from
    /// <c>GxMcp.Shared</c>. Exhaustive allowlist tests live in
    /// <c>GxMcp.Gateway.Tests/SafePathSegmentTests.cs</c>.
    /// </summary>
    public class SafePathSegmentTests
    {
        [Fact]
        public void TimeTravel_DelegatesToTheSharedAllowlist()
        {
            Assert.True(TimeTravelService.IsSafeObjectName("My_Object.v2-final"));
            Assert.False(TimeTravelService.IsSafeObjectName(".."));
            Assert.False(TimeTravelService.IsSafeObjectName("a\\b"));
            Assert.False(TimeTravelService.IsSafeObjectName(new string('a', 201)));
        }

        [Fact]
        public void ApiBaseline_KeepsItsOwnTighterCeiling()
        {
            Assert.True(ApiIntrospectService.IsSafeBaselineName("baseline_v2"));
            Assert.False(ApiIntrospectService.IsSafeBaselineName(".."));
            Assert.False(ApiIntrospectService.IsSafeBaselineName("a/b"));
            // 64 was this call site's ceiling before the consolidation and must
            // not have silently loosened to the shared 200.
            Assert.False(ApiIntrospectService.IsSafeBaselineName(new string('a', 65)));
            Assert.True(ApiIntrospectService.IsSafeBaselineName(new string('a', 64)));
        }
    }
}
