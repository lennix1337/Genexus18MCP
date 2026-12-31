using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using BenchmarkDotNet.Attributes;

namespace GxMcp.Benchmarks
{
    // Measures SearchIndex.FindByEntityKey on a 38,000-object synthetic index before
    // (O(N) linear scan over EnumerateObjects) and after (O(1) EntityKeyToKey dictionary),
    // and compares Objects.Get invocation counts across a 200-edge reference walk.
    //
    // Run: dotnet run -c Release --project src/GxMcp.Benchmarks -- --job short --filter '*EntityKeyLookupBenchmark*'
    [MemoryDiagnoser]
    public class EntityKeyLookupBenchmark
    {
        private const int ObjectCount = 38_000;
        private const int WalkEdgeCount = 200;

        private sealed class SyntheticEntry
        {
            public string EntityKey { get; set; } = string.Empty;
            public string Name { get; set; } = string.Empty;
            public string Type { get; set; } = string.Empty;
            public string Description { get; set; } = string.Empty;
            public string Guid { get; set; } = string.Empty;
        }

        private ConcurrentDictionary<string, SyntheticEntry> _objects = null!;
        private ConcurrentDictionary<string, string> _entityKeyToKey = null!;
        private string[] _walkEntityKeys = null!;
        private string _probeKey = string.Empty;

        [GlobalSetup]
        public void Setup()
        {
            _objects = new ConcurrentDictionary<string, SyntheticEntry>(StringComparer.OrdinalIgnoreCase);
            _entityKeyToKey = new ConcurrentDictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            _walkEntityKeys = new string[WalkEdgeCount];

            const string procTypeGuid = "84a12160-f59b-4ad7-a683-ea4481ac23e9";
            for (int i = 0; i < ObjectCount; i++)
            {
                string entityKey = procTypeGuid + "-" + i;
                string storageKey = "Procedure:Obj_" + i;
                var entry = new SyntheticEntry
                {
                    EntityKey = entityKey,
                    Name = "Obj_" + i,
                    Type = "Procedure",
                    Description = "Synthetic KB object " + i,
                    Guid = Guid.NewGuid().ToString()
                };
                _objects[storageKey] = entry;
                _entityKeyToKey[entityKey] = storageKey;
            }

            // Probe near the tail of the dictionary to represent average/late linear scan cost.
            _probeKey = procTypeGuid + "-" + (ObjectCount - 1);

            int stride = ObjectCount / WalkEdgeCount;
            for (int i = 0; i < WalkEdgeCount; i++)
            {
                _walkEntityKeys[i] = procTypeGuid + "-" + (i * stride);
            }
        }

        [Benchmark(Baseline = true)]
        public string? FindByEntityKey_LinearScan()
        {
            string trimmed = _probeKey.Trim();
            foreach (var entry in _objects.Values)
            {
                if (string.Equals(entry.EntityKey, trimmed, StringComparison.OrdinalIgnoreCase))
                    return entry.Name;
            }
            return null;
        }

        [Benchmark]
        public string? FindByEntityKey_Indexed()
        {
            string trimmed = _probeKey.Trim();
            if (_entityKeyToKey.TryGetValue(trimmed, out var storageKey)
                && _objects.TryGetValue(storageKey, out var entry))
            {
                return entry.Name;
            }
            return null;
        }

        [Benchmark]
        public int ReferenceWalk200_UnindexedSdkGets()
        {
            int sdkGets = 0;
            var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            for (int i = 0; i < _walkEntityKeys.Length; i++)
            {
                string key = _walkEntityKeys[i];
                if (!seen.Add(key)) continue;
                sdkGets++;
            }
            return sdkGets;
        }

        [Benchmark]
        public int ReferenceWalk200_IndexFirstSdkGets()
        {
            int sdkGets = 0;
            var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            for (int i = 0; i < _walkEntityKeys.Length; i++)
            {
                string key = _walkEntityKeys[i];
                if (!seen.Add(key)) continue;
                if (_entityKeyToKey.TryGetValue(key, out var storageKey)
                    && _objects.TryGetValue(storageKey, out var entry)
                    && !string.IsNullOrEmpty(entry.Name))
                {
                    continue;
                }
                sdkGets++;
            }
            return sdkGets;
        }
    }
}
