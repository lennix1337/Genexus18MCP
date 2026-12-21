using GxMcp.Worker.Services;
using Xunit;

namespace GxMcp.Worker.Tests
{
    public class AnalysisEngineTests
    {
        [Fact]
        public void GeneXusSignatureParser_ParsesParametersAndDirections()
        {
            string rules = @"
                // Calculation procedure rules
                Order(InvoiceDate);
                parm(in:&ClientId, in:&StartDate, out:&TotalBilled, inout:&ProcessingStatus);
            ";

            var sig = GeneXusSignatureParser.Parse(rules);

            Assert.Equal("parm(in:&ClientId, in:&StartDate, out:&TotalBilled, inout:&ProcessingStatus);", sig.ParmRule);
            Assert.Equal(4, sig.Parameters.Count);

            Assert.Equal("ClientId", sig.Parameters[0].Name);
            Assert.Equal("in", sig.Parameters[0].Accessor);

            Assert.Equal("StartDate", sig.Parameters[1].Name);
            Assert.Equal("in", sig.Parameters[1].Accessor);

            Assert.Equal("TotalBilled", sig.Parameters[2].Name);
            Assert.Equal("out", sig.Parameters[2].Accessor);

            Assert.Equal("ProcessingStatus", sig.Parameters[3].Name);
            Assert.Equal("inout", sig.Parameters[3].Accessor);
        }

        [Fact]
        public void GeneXusSignatureParser_ExtractsOutgoingCalls()
        {
            string source = @"
                Event Start
                    Call(InitializeBatch, &BatchId)
                    &Rate = udp(GetCurrencyRate, 'USD', Today())
                    Submit(AsyncExportService, &BatchId)
                EndEvent
            ";

            var sig = GeneXusSignatureParser.Parse(null, source);

            Assert.Equal(3, sig.OutgoingCalls.Count);
            Assert.Contains("InitializeBatch", sig.OutgoingCalls);
            Assert.Contains("GetCurrencyRate", sig.OutgoingCalls);
            Assert.Contains("AsyncExportService", sig.OutgoingCalls);
        }
    }
}
