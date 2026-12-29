using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using GxMcp.Worker.Models;
using GxMcp.Worker.Services;
using Xunit;
using Xunit.Abstractions;

namespace GxMcp.Worker.Tests
{
    public class IndexShardBenchmarkTests
    {
        private readonly ITestOutputHelper _output;

        public IndexShardBenchmarkTests(ITestOutputHelper output)
        {
            _output = output;
        }

        private static int FastShardOf(string storageKey)
        {
            if (string.IsNullOrEmpty(storageKey)) return 0;
            unchecked
            {
                uint hash = 2166136261;
                for (int i = 0; i < storageKey.Length; i++)
                {
                    char c = storageKey[i];
                    char upper = (c >= 'a' && c <= 'z') ? (char)(c - 32) : char.ToUpperInvariant(c);
                    hash ^= upper;
                    hash *= 16777619;
                }
                return (int)(hash % IndexCacheService.ShardCount);
            }
        }

        [Fact]
        public void Benchmark_ShardOf_Throughput()
        {
            string[] keys = new[]
            {
                "Procedure:PCalculaDesconto",
                "Transaction:CustomerInvoiceHeader",
                "WebPanel:WPReportGeneralSalesSummary",
                "Domain:CustomerStatusDomain",
                "Table:InvoiceDetailsTableItem",
                "Attribute:InvoiceTotalCalculatedAmount"
            };

            // Assert equality for all sample keys
            foreach (var k in keys)
            {
                Assert.Equal(IndexCacheService.ShardOf(k), FastShardOf(k));
            }

            // Warmup
            for (int i = 0; i < 1000; i++)
            {
                _ = IndexCacheService.ShardOf(keys[i % keys.Length]);
                _ = FastShardOf(keys[i % keys.Length]);
            }

            int iterations = 200000;

            // ANTES: ShardOf with char.ToUpperInvariant and foreach
            GC.Collect();
            GC.WaitForPendingFinalizers();
            GC.Collect();
            int gen0Start = GC.CollectionCount(0);
            var sw = Stopwatch.StartNew();
            for (int i = 0; i < iterations; i++)
            {
                _ = IndexCacheService.ShardOf(keys[i % keys.Length]);
            }
            sw.Stop();
            int gen0Before = GC.CollectionCount(0) - gen0Start;
            double usBefore = (sw.Elapsed.TotalMilliseconds * 1000.0) / iterations;

            // DEPOIS: FastShardOf with ASCII fast path and indexed loop
            GC.Collect();
            GC.WaitForPendingFinalizers();
            GC.Collect();
            gen0Start = GC.CollectionCount(0);
            sw.Restart();
            for (int i = 0; i < iterations; i++)
            {
                _ = FastShardOf(keys[i % keys.Length]);
            }
            sw.Stop();
            int gen0After = GC.CollectionCount(0) - gen0Start;
            double usAfter = (sw.Elapsed.TotalMilliseconds * 1000.0) / iterations;

            string report = $@"
=== SHARD_OF_BENCHMARK ===
ShardOf 200,000 keys:
  ANTES (char.ToUpperInvariant foreach): {usBefore:F3} us/op, Gen0: {gen0Before}
  DEPOIS (ASCII fast-path indexed loop): {usAfter:F3} us/op, Gen0: {gen0After}
==========================";
            _output.WriteLine(report);
            Console.WriteLine(report);
        }

        [Fact]
        public void Benchmark_ShardedColdLoad()
        {
            const int EntryCount = 16000;
            string kbPath = Path.Combine(Path.GetTempPath(), "gxmcp-shardbench-" + Guid.NewGuid().ToString("N"));
            var writer = new IndexCacheService();
            writer.Initialize(kbPath, proactiveLoad: false);
            try
            {
                string[] types = { "Procedure", "Transaction", "WebPanel", "DataProvider", "SDT", "Attribute", "Table", "Domain" };
                var entries = new List<SearchIndex.IndexEntry>(EntryCount);
                for (int i = 0; i < EntryCount; i++)
                {
                    string type = types[i % types.Length];
                    string name = $"{type}BenchObject{i:D5}";
                    entries.Add(new SearchIndex.IndexEntry
                    {
                        Name = name,
                        Type = type,
                        Guid = new Guid(i + 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1).ToString(),
                        Description = $"Synthetic benchmark object {i} for sharded cold-load verification and GC profiling",
                        Path = $"Root Module/Domain{i % 12}/SubModule{i % 32}/{name}",
                        Module = $"Domain{i % 12}.SubModule{i % 32}",
                        SourceSnippet = $"// synthetic snippet for {name}\nparm(in:&Input{i}, out:&Output{i});\nfor each Table{i % 64}\n  where KeyId = &Input{i}\nendfor",
                        Calls = new List<string> { $"ProcedureBenchObject{(i + 1) % EntryCount:D5}", $"ProcedureBenchObject{(i + 7) % EntryCount:D5}" },
                        CalledBy = new List<string> { $"WebPanelBenchObject{(i + 3) % EntryCount:D5}" }
                    });
                }

                writer.ReplaceAll(entries);
                Assert.True(writer.FlushNow(), IndexCacheService.LastFlushErrorMessage ?? "no error");

                // Warmup one cold load to JIT deserialization and crypto paths.
                var warmup = new IndexCacheService();
                warmup.Initialize(kbPath, proactiveLoad: false);
                Assert.Equal(EntryCount, warmup.GetIndex().Objects.Count);

                GC.Collect();
                GC.WaitForPendingFinalizers();
                GC.Collect();

                int gen0Start = GC.CollectionCount(0);
                int gen1Start = GC.CollectionCount(1);
                int gen2Start = GC.CollectionCount(2);

                var reloaded = new IndexCacheService();
                reloaded.Initialize(kbPath, proactiveLoad: false);
                var sw = Stopwatch.StartNew();
                var index = reloaded.GetIndex();
                sw.Stop();

                int gen0 = GC.CollectionCount(0) - gen0Start;
                int gen1 = GC.CollectionCount(1) - gen1Start;
                int gen2 = GC.CollectionCount(2) - gen2Start;

                Assert.Equal(EntryCount, index.Objects.Count);
                Assert.Equal(IndexCacheService.ShardCount, reloaded.ShardFileOpenCountForTest);

                string report = $@"
=== SHARDED_COLD_LOAD_BENCHMARK ===
Entries: {EntryCount} across {IndexCacheService.ShardCount} shards
  Wall-clock:       {sw.Elapsed.TotalMilliseconds:F2} ms
  Shard file opens: {reloaded.ShardFileOpenCountForTest}
  GC collections:   Gen0={gen0}, Gen1={gen1}, Gen2={gen2}
===================================";
                _output.WriteLine(report);
                Console.WriteLine(report);
            }
            finally
            {
                writer.DeleteOnDiskSnapshot();
            }
        }
    }
}
