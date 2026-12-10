using GxMcp.Worker.Helpers;
using Xunit;

namespace GxMcp.Worker.Tests
{
    // Issue #1174: Domain ItemCode NUMERIC(4) vs Attribute ItemCode NUMERIC(10) truncates silently.
    public class DomainAttributeShadowTests
    {
        [Fact]
        public void NarrowerDomain_WarnsAndNamesBothShapesAndBasedOnAttribute()
        {
            var w = DomainAttributeShadow.Warning("ItemCode", "Numeric", 4, 0, "Numeric", 10, 0);

            Assert.NotNull(w);
            Assert.Equal("DomainShadowsAttribute", (string)w["code"]);
            Assert.Equal("Numeric(4)", (string)w["domainType"]);
            Assert.Equal("Numeric(10)", (string)w["attributeType"]);
            Assert.Contains("basedOnAttribute=ItemCode", (string)w["message"]);
        }

        [Fact]
        public void DifferentType_Warns()
        {
            Assert.NotNull(DomainAttributeShadow.Warning("Code", "Character", 10, 0, "Numeric", 10, 0));
        }

        [Fact]
        public void DifferentDecimals_Warns()
        {
            var w = DomainAttributeShadow.Warning("Price", "Numeric", 10, 2, "Numeric", 10, 0);
            Assert.Equal("Numeric(10,2)", (string)w["domainType"]);
        }

        [Fact]
        public void SameShape_NoWarning()
        {
            Assert.Null(DomainAttributeShadow.Warning("ItemCode", "Numeric", 10, 0, "numeric", 10, 0));
        }
    }
}
