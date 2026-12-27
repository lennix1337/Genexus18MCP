using GxMcp.Worker.Services;
using Newtonsoft.Json.Linq;
using Xunit;

namespace GxMcp.Worker.Tests
{
    public class TypeDefinitionMetadataTests
    {
        private sealed class FakeTable
        {
            public string Name { get; set; }
        }

        private sealed class FakeDomain
        {
            public string Name { get; set; }
        }

        private sealed class FakeAttributeRef
        {
            public string Name { get; set; }
        }

        private sealed class FakeBasedOnRef
        {
            public string BasedOn { get; set; }
            public string Name { get; set; }
        }

        private sealed class FakeAttribute
        {
            public string Name { get; set; }
            public string Description { get; set; }
            public string Type { get; set; }
            public int Length { get; set; }
            public int Decimals { get; set; }
            public FakeTable Table { get; set; }
            public object DomainBasedOn { get; set; }
            public object BasedOn { get; set; }
        }

        private sealed class FakeVariable
        {
            public string Name { get; set; }
            public string Type { get; set; }
            public object DomainBasedOn { get; set; }
            public object AttributeBasedOn { get; set; }
            public object BasedOn { get; set; }
        }

        [Fact]
        public void BuildAttributeMetadataJson_IncludesDomainWhenBoundViaDomainBasedOn()
        {
            var attr = new FakeAttribute
            {
                Name = "OrderStatus",
                Description = "Order Status",
                Type = "CHARACTER",
                Length = 1,
                Decimals = 0,
                Table = new FakeTable { Name = "Order" },
                DomainBasedOn = new FakeDomain { Name = "OrderStatusDomain" }
            };

            JObject json = AnalyzeService.BuildAttributeMetadataJson(attr);

            Assert.Equal("OrderStatus", json["name"]?.ToString());
            Assert.Equal("Order", json["table"]?.ToString());
            Assert.Equal("OrderStatusDomain", json["domain"]?.ToString());
        }

        [Fact]
        public void BuildAttributeMetadataJson_IncludesDomainWhenBoundViaBasedOn()
        {
            var attr = new FakeAttribute
            {
                Name = "OrderStatus",
                Description = "Order Status",
                Type = "CHARACTER",
                Length = 1,
                Decimals = 0,
                BasedOn = new FakeBasedOnRef { BasedOn = "Domain", Name = "StatusDomain" }
            };

            JObject json = AnalyzeService.BuildAttributeMetadataJson(attr);

            Assert.Equal("StatusDomain", json["domain"]?.ToString());
        }

        [Fact]
        public void BuildAttributeMetadataJson_OmitsDomainWhenUnbound()
        {
            var attr = new FakeAttribute
            {
                Name = "OrderTotal",
                Description = "Order Total",
                Type = "NUMERIC",
                Length = 12,
                Decimals = 2
            };

            JObject json = AnalyzeService.BuildAttributeMetadataJson(attr);

            Assert.Null(json["domain"]);
            Assert.Equal("OrderTotal", json["name"]?.ToString());
            Assert.Equal(12, json["length"]?.Value<int>());
            Assert.Equal(2, json["decimals"]?.Value<int>());
        }

        [Fact]
        public void PopulateVariableBasedOnMetadata_SetsBasedOnDomain()
        {
            var variable = new FakeVariable
            {
                Name = "OrderStatus",
                Type = "CHARACTER",
                DomainBasedOn = new FakeDomain { Name = "OrderStatusDomain" }
            };
            var item = new JObject { ["name"] = variable.Name, ["type"] = variable.Type };

            AnalyzeService.PopulateVariableBasedOnMetadata(item, variable);

            Assert.Equal("OrderStatusDomain", item["basedOnDomain"]?.ToString());
            Assert.Null(item["basedOnAttribute"]);
        }

        [Fact]
        public void PopulateVariableBasedOnMetadata_SetsBasedOnAttribute()
        {
            var variable = new FakeVariable
            {
                Name = "OrderId",
                Type = "NUMERIC",
                AttributeBasedOn = new FakeAttributeRef { Name = "OrderId" }
            };
            var item = new JObject { ["name"] = variable.Name, ["type"] = variable.Type };

            AnalyzeService.PopulateVariableBasedOnMetadata(item, variable);

            Assert.Equal("OrderId", item["basedOnAttribute"]?.ToString());
            Assert.Null(item["basedOnDomain"]);
        }

        [Fact]
        public void PopulateVariableBasedOnMetadata_OmitsBothForPrimitiveVariable()
        {
            var variable = new FakeVariable
            {
                Name = "Count",
                Type = "NUMERIC"
            };
            var item = new JObject { ["name"] = variable.Name, ["type"] = variable.Type };

            AnalyzeService.PopulateVariableBasedOnMetadata(item, variable);

            Assert.Null(item["basedOnDomain"]);
            Assert.Null(item["basedOnAttribute"]);
        }
    }
}
