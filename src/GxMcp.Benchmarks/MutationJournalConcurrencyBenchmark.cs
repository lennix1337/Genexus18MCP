using System;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using BenchmarkDotNet.Attributes;
using BenchmarkDotNet.Columns;
using BenchmarkDotNet.Configs;
using BenchmarkDotNet.Jobs;
using BenchmarkDotNet.Toolchains.InProcess.NoEmit;
using GxMcp.Gateway;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;

namespace GxMcp.Benchmarks
{
    [Config(typeof(MutationJournalBenchmarkConfig))]
    [MemoryDiagnoser]
    public class MutationJournalConcurrencyBenchmark
    {
        private const int SeededOperationEntries = 2048;
        private const int SeededRecoveryEntries = 256;
        private const int ConcurrentCallers = 8;
        private const string KbPath = "C:\\KB\\BenchOrders";

        private string _root = string.Empty;
        private string _operationJournalPath = string.Empty;
        private string _recoveryJournalPath = string.Empty;
        private IdempotencyCache _idempotencyCache = null!;
        private MutationRecoveryRegistry _recoveryRegistry = null!;
        private int _keyCounter;

        [GlobalSetup]
        public void GlobalSetup()
        {
            _root = Path.Combine(Path.GetTempPath(), "gxmcp-bench-journal-" + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(_root);
            _operationJournalPath = Path.Combine(_root, "mutation-operations.json");
            _recoveryJournalPath = Path.Combine(_root, "mutation-recovery.json");

            SeedOperationJournal(_operationJournalPath, SeededOperationEntries);
            SeedRecoveryJournal(_recoveryJournalPath, SeededRecoveryEntries);

            _idempotencyCache = new IdempotencyCache(15, 256, TimeSpan.FromSeconds(10), _operationJournalPath);
            _recoveryRegistry = new MutationRecoveryRegistry(_recoveryJournalPath);
        }

        [GlobalCleanup]
        public void GlobalCleanup()
        {
            try
            {
                if (Directory.Exists(_root))
                    Directory.Delete(_root, recursive: true);
            }
            catch
            {
            }
        }

        [Benchmark]
        public async Task ConcurrentKeyedMutations_PopulatedJournal()
        {
            // Keep entry count well below MaxEntries (4096) across iterations by
            // resetting the seeded file once it grows past 3800 entries.
            if (Volatile.Read(ref _keyCounter) > 1500)
            {
                Interlocked.Exchange(ref _keyCounter, 0);
                SeedOperationJournal(_operationJournalPath, SeededOperationEntries);
                _idempotencyCache = new IdempotencyCache(15, 256, TimeSpan.FromSeconds(10), _operationJournalPath);
            }

            var tasks = new Task<JObject>[ConcurrentCallers];
            for (int i = 0; i < ConcurrentCallers; i++)
            {
                int id = Interlocked.Increment(ref _keyCounter);
                string key = "bench-key-" + id;
                string payloadHash = "hash-" + id;
                tasks[i] = _idempotencyCache.GetOrCompute(
                    KbPath,
                    "genexus_edit",
                    key,
                    payloadHash,
                    () => Task.FromResult(new JObject { ["isError"] = false, ["ok"] = true }));
            }

            await Task.WhenAll(tasks).ConfigureAwait(false);
        }

        [Benchmark]
        public async Task ConcurrentRecoveryWriteGateRefresh_PopulatedJournal()
        {
            var tasks = new Task[ConcurrentCallers];
            for (int i = 0; i < ConcurrentCallers; i++)
            {
                tasks[i] = _recoveryRegistry.RefreshAsync();
            }

            await Task.WhenAll(tasks).ConfigureAwait(false);
        }

        private static void SeedOperationJournal(string path, int count)
        {
            var entries = new JArray();
            DateTime baseTime = DateTime.UtcNow.AddMinutes(-count);
            for (int i = 0; i < count; i++)
            {
                string key = "seed-op-" + i;
                entries.Add(new JObject
                {
                    ["Id"] = MutationOperationJournal.RecordId(KbPath, "genexus_edit", key),
                    ["ScopeHash"] = new string('a', 64),
                    ["Tool"] = "genexus_edit",
                    ["KeyHash"] = new string('b', 64),
                    ["PayloadHash"] = "payload-" + i,
                    ["TargetHash"] = string.Empty,
                    ["RevisionHash"] = string.Empty,
                    ["ModelHash"] = string.Empty,
                    ["EnvironmentHash"] = string.Empty,
                    ["Status"] = "completed",
                    ["VerificationHash"] = string.Empty,
                    ["UpdatedAtUtc"] = baseTime.AddSeconds(i)
                });
            }

            var doc = new JObject
            {
                ["schemaVersion"] = "genexus-mutation-operations/1",
                ["entries"] = entries
            };
            File.WriteAllText(path, doc.ToString(Formatting.None));
        }

        private static void SeedRecoveryJournal(string path, int count)
        {
            var entries = new JArray();
            DateTime baseTime = DateTime.UtcNow.AddMinutes(-count);
            for (int i = 0; i < count; i++)
            {
                entries.Add(new JObject
                {
                    ["KbAlias"] = "kb",
                    ["OwnerKey"] = string.Empty,
                    ["Target"] = "OrderObject" + i,
                    ["Part"] = "Source",
                    ["OperationId"] = "seed-rec-" + i,
                    ["TargetGuid"] = string.Empty,
                    ["TargetEntityKey"] = string.Empty,
                    ["TargetType"] = "Procedure",
                    ["TargetPath"] = "Root/Orders",
                    ["ExpectedVersion"] = "v1",
                    ["PropertyNames"] = new JArray(),
                    ["RequiredAtUtc"] = baseTime.AddSeconds(i)
                });
            }

            var doc = new JObject
            {
                ["schemaVersion"] = "genexus-mutation-recovery/1",
                ["entries"] = entries
            };
            File.WriteAllText(path, doc.ToString());
        }
    }

    public sealed class MutationJournalBenchmarkConfig : ManualConfig
    {
        public MutationJournalBenchmarkConfig()
        {
            AddJob(Job.ShortRun
                .WithWarmupCount(1)
                .WithIterationCount(5)
                .WithInvocationCount(1)
                .WithUnrollFactor(1)
                .WithToolchain(InProcessNoEmitToolchain.Instance));
            AddColumn(StatisticColumn.P95);
        }
    }
}
