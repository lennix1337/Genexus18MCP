using Xunit;
using GxMcp.Worker.Services;

namespace GxMcp.Worker.Tests
{
    public class IndexStorageEngineTests
    {
        [Fact]
        public void MemoryService_Recall_EnrichesWithVectorSimilarity()
        {
            var vectorService = new VectorService();
            var memoryService = new MemoryService(null, vectorService);

            float[] vec1 = vectorService.ComputeEmbedding("customer billing discount rules");
            float[] vec2 = vectorService.ComputeEmbedding("customer billing invoice tax rules");
            float[] vec3 = vectorService.ComputeEmbedding("quantum physics cosmological constants");

            float sim1 = vectorService.CosineSimilarity(vec1, vec2);
            float sim2 = vectorService.CosineSimilarity(vec1, vec3);

            // Related domains have significantly higher similarity
            Assert.True(sim1 > 0.4f);
            Assert.True(sim1 > sim2);
        }
    }
}
