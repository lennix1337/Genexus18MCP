using System;
using System.IO;
using System.Linq;
using GxMcp.TestSupport;
using Xunit;

namespace GxMcp.Gateway.Tests
{
    /// <summary>
    /// <c>RepoSource.ReadAll</c> reads concurrently, and the tree scans that use it
    /// walk the result in file order. A result in completion order would still
    /// hold every file and would pass any scan that only collects names, so the
    /// order is pinned here.
    /// </summary>
    public class RepoSourceReadAllTests
    {
        [Fact]
        public void ReturnsEachFilesContentsAtTheIndexOfItsPath()
        {
            string directory = Path.Combine(Path.GetTempPath(), "gxmcp-readall-" + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(directory);
            try
            {
                // Sizes fall as the index rises, so the last paths finish first.
                string[] paths = Enumerable.Range(0, 64)
                    .Select(i =>
                    {
                        string path = Path.Combine(directory, "f" + i + ".txt");
                        File.WriteAllText(path, "file " + i + " " + new string('x', (64 - i) * 4096));
                        return path;
                    })
                    .ToArray();

                string[] contents = RepoSource.ReadAll(paths);

                Assert.Equal(paths.Length, contents.Length);
                for (int i = 0; i < paths.Length; i++)
                    Assert.StartsWith("file " + i + " ", contents[i], StringComparison.Ordinal);
            }
            finally
            {
                Directory.Delete(directory, recursive: true);
            }
        }

        [Fact]
        public void ReturnsNothingForNoPaths()
        {
            Assert.Empty(RepoSource.ReadAll(Array.Empty<string>()));
        }
    }
}
