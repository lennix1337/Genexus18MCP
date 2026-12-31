using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Security.Cryptography;
using BenchmarkDotNet.Attributes;
using GxMcp.Gateway;
using Newtonsoft.Json.Linq;

namespace GxMcp.Benchmarks
{
    /// <summary>
    /// Compares baseline eager-hashing KbDiff (allocating SHA256 + 80 KiB buffer per part file
    /// across all objects regardless of mode or intersection) against the optimized
    /// <see cref="KbDiffHelper.Diff(string, string, string, int)"/> implementation on two
    /// synthetic 5,000-object KBs with 4 parts per object.
    /// </summary>
    [MemoryDiagnoser]
    public class KbDiffBenchmark
    {
        private const int ObjectCount = 5000;
        private const int PartsPerObject = 4;
        private const int PartialOverlapCount = 500; // 10% shared objects

        private string _root = null!;
        private string _partialKbA = null!;
        private string _partialKbB = null!;
        private string _disjointKbA = null!;
        private string _disjointKbB = null!;

        [GlobalSetup]
        public void Setup()
        {
            _root = Path.Combine(Path.GetTempPath(), "gxmcp-kbdiff-bench-" + Guid.NewGuid().ToString("N"));
            _partialKbA = Path.Combine(_root, "partialA");
            _partialKbB = Path.Combine(_root, "partialB");
            _disjointKbA = Path.Combine(_root, "disjointA");
            _disjointKbB = Path.Combine(_root, "disjointB");

            string payload = new string('x', 512);
            var pinnedUtc = new DateTime(2026, 1, 1, 0, 0, 0, DateTimeKind.Utc);

            PopulateKb(_partialKbA, sharedCount: PartialOverlapCount, uniquePrefix: "OnlyA_", payload, pinnedUtc);
            PopulateKb(_partialKbB, sharedCount: PartialOverlapCount, uniquePrefix: "OnlyB_", payload, pinnedUtc);
            PopulateKb(_disjointKbA, sharedCount: 0, uniquePrefix: "DisjointA_", payload, pinnedUtc);
            PopulateKb(_disjointKbB, sharedCount: 0, uniquePrefix: "DisjointB_", payload, pinnedUtc);
        }

        [GlobalCleanup]
        public void Cleanup()
        {
            try
            {
                if (!string.IsNullOrEmpty(_root) && Directory.Exists(_root))
                    Directory.Delete(_root, recursive: true);
            }
            catch
            {
            }
        }

        private static void PopulateKb(string kbRoot, int sharedCount, string uniquePrefix, string payload, DateTime pinnedUtc)
        {
            string typeDir = Path.Combine(kbRoot, "Objects", "Procedure");
            Directory.CreateDirectory(typeDir);

            for (int i = 0; i < ObjectCount; i++)
            {
                string objName = i < sharedCount ? $"Shared_{i:D5}" : $"{uniquePrefix}{i:D5}";
                string objDir = Path.Combine(typeDir, objName);
                Directory.CreateDirectory(objDir);

                for (int p = 0; p < PartsPerObject; p++)
                {
                    string partPath = Path.Combine(objDir, $"part{p}.xml");
                    File.WriteAllText(partPath, $"{objName}:{p}:{payload}");
                    File.SetLastWriteTimeUtc(partPath, pinnedUtc);
                }
            }
        }

        [Benchmark(Baseline = true)]
        public JObject Baseline_Metadata_PartialOverlap()
        {
            return BaselineDiff(_partialKbA, _partialKbB, KbDiffHelper.MetadataMode, KbDiffHelper.DefaultMaxObjects);
        }

        [Benchmark]
        public JObject Optimized_Metadata_PartialOverlap()
        {
            return KbDiffHelper.Diff(_partialKbA, _partialKbB, KbDiffHelper.MetadataMode, KbDiffHelper.DefaultMaxObjects);
        }

        [Benchmark]
        public JObject Baseline_Content_Disjoint()
        {
            return BaselineDiff(_disjointKbA, _disjointKbB, KbDiffHelper.ContentMode, KbDiffHelper.DefaultMaxObjects);
        }

        [Benchmark]
        public JObject Optimized_Content_Disjoint()
        {
            return KbDiffHelper.Diff(_disjointKbA, _disjointKbB, KbDiffHelper.ContentMode, KbDiffHelper.DefaultMaxObjects);
        }

        [Benchmark]
        public JObject Baseline_Content_PartialOverlap()
        {
            return BaselineDiff(_partialKbA, _partialKbB, KbDiffHelper.ContentMode, KbDiffHelper.DefaultMaxObjects);
        }

        [Benchmark]
        public JObject Optimized_Content_PartialOverlap()
        {
            return KbDiffHelper.Diff(_partialKbA, _partialKbB, KbDiffHelper.ContentMode, KbDiffHelper.DefaultMaxObjects);
        }

        // ---- Pre-optimization baseline implementation for apples-to-apples comparison ----

        private sealed record BaselineEntry(
            string Name,
            string Type,
            DateTime LastWriteUtc,
            int PartCount,
            Dictionary<string, string> Parts,
            string ContentHash);

        private static JObject BaselineDiff(string pathA, string pathB, string mode, int maxObjects)
        {
            bool contentMode = !string.Equals(mode, KbDiffHelper.MetadataMode, StringComparison.OrdinalIgnoreCase);
            int limit = maxObjects > 0 ? maxObjects : KbDiffHelper.DefaultMaxObjects;

            var objsA = BaselineEnumerateObjects(pathA, limit);
            var objsB = BaselineEnumerateObjects(pathB, limit);

            var keysA = new HashSet<string>(objsA.Keys, StringComparer.OrdinalIgnoreCase);
            var keysB = new HashSet<string>(objsB.Keys, StringComparer.OrdinalIgnoreCase);

            var onlyInA = keysA.Except(keysB, StringComparer.OrdinalIgnoreCase).ToList();
            var onlyInB = keysB.Except(keysA, StringComparer.OrdinalIgnoreCase).ToList();
            int modifiedCount = 0;

            foreach (var key in keysA.Intersect(keysB, StringComparer.OrdinalIgnoreCase))
            {
                var a = objsA[key];
                var b = objsB[key];
                bool differs = contentMode
                    ? !string.Equals(a.ContentHash, b.ContentHash, StringComparison.Ordinal)
                    : Math.Abs((a.LastWriteUtc - b.LastWriteUtc).TotalSeconds) > 1.0 || a.PartCount != b.PartCount;
                if (differs)
                    modifiedCount++;
            }

            return new JObject
            {
                ["onlyInA"] = onlyInA.Count,
                ["onlyInB"] = onlyInB.Count,
                ["modified"] = modifiedCount
            };
        }

        private static Dictionary<string, BaselineEntry> BaselineEnumerateObjects(string kbPath, int limit)
        {
            var objects = new Dictionary<string, BaselineEntry>(StringComparer.OrdinalIgnoreCase);
            var objectsRoot = new DirectoryInfo(Path.Combine(kbPath, "Objects"));
            foreach (var typeDir in objectsRoot.GetDirectories())
            {
                string type = typeDir.Name;
                foreach (var objDir in typeDir.GetDirectories())
                {
                    if (objects.Count >= limit)
                        return objects;

                    string name = objDir.Name;
                    var parts = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
                    DateTime maxMtime = DateTime.MinValue;
                    foreach (var file in objDir.GetFiles("*", SearchOption.TopDirectoryOnly))
                    {
                        parts[file.Name] = BaselineHashFile(file);
                        if (file.LastWriteTimeUtc > maxMtime)
                            maxMtime = file.LastWriteTimeUtc;
                    }

                    if (parts.Count > 0)
                        objects[$"{type}:{name}"] = new BaselineEntry(name, type, maxMtime, parts.Count, parts, BaselineHashObject(parts));
                }
            }

            return objects;
        }

        private static string BaselineHashObject(Dictionary<string, string> parts)
        {
            using var sha = SHA256.Create();
            foreach (var part in parts.OrderBy(p => p.Key, StringComparer.OrdinalIgnoreCase))
            {
                var nameBytes = System.Text.Encoding.UTF8.GetBytes(part.Key.ToUpperInvariant());
                sha.TransformBlock(nameBytes, 0, nameBytes.Length, null, 0);
                var hashBytes = System.Text.Encoding.ASCII.GetBytes(part.Value);
                sha.TransformBlock(hashBytes, 0, hashBytes.Length, null, 0);
            }
            sha.TransformFinalBlock(Array.Empty<byte>(), 0, 0);
            return Convert.ToHexStringLower(sha.Hash ?? throw new InvalidOperationException("SHA256 produced no hash."));
        }

        private static string BaselineHashFile(FileInfo file)
        {
            using var sha = SHA256.Create();
            using var stream = file.OpenRead();
            var buffer = new byte[81920];
            int read;
            while ((read = stream.Read(buffer, 0, buffer.Length)) > 0)
                sha.TransformBlock(buffer, 0, read, null, 0);
            sha.TransformFinalBlock(Array.Empty<byte>(), 0, 0);
            return Convert.ToHexStringLower(sha.Hash ?? throw new InvalidOperationException("SHA256 produced no hash."));
        }
    }
}
