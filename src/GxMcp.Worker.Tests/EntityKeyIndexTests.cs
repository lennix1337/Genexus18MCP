using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using GxMcp.Worker.Models;
using GxMcp.Worker.Services;
using Newtonsoft.Json;
using Xunit;

namespace GxMcp.Worker.Tests
{
    public class EntityKeyIndexTests
    {
        private static string UniqueKbPath() =>
            Path.Combine(Path.GetTempPath(), "gxmcp-entitykeytest-" + Guid.NewGuid().ToString("N"));

        [Fact]
        public void ReplaceAll_builds_EntityKeyToKey_and_FindByEntityKey_resolves_case_insensitively()
        {
            var cache = new IndexCacheService();
            cache.Initialize(UniqueKbPath());
            try
            {
                const string ek1 = "84a12160-f59b-4ad7-a683-ea4481ac23e9-42";
                const string ek2 = "1db606f2-af09-4cf9-a3b5-b481519d28f6-107";
                cache.ReplaceAll(new[]
                {
                    new SearchIndex.IndexEntry
                    {
                        Name = "Proc1",
                        Type = "Procedure",
                        Guid = Guid.NewGuid().ToString(),
                        EntityKey = ek1,
                        Description = "First proc"
                    },
                    new SearchIndex.IndexEntry
                    {
                        Name = "Trn1",
                        Type = "Transaction",
                        Guid = Guid.NewGuid().ToString(),
                        EntityKey = ek2,
                        Description = "First trn"
                    }
                });

                var idx = cache.GetIndex();
                Assert.NotNull(idx.EntityKeyToKey);
                Assert.Equal("Procedure:Proc1", idx.EntityKeyToKey[ek1]);
                Assert.Equal("Transaction:Trn1", idx.EntityKeyToKey[ek2]);

                var hit = idx.FindByEntityKey("  " + ek1.ToUpperInvariant() + "  ");
                Assert.NotNull(hit);
                Assert.Equal("Proc1", hit.Name);
                Assert.Equal("First proc", hit.Description);

                Assert.Null(idx.FindByEntityKey(null));
                Assert.Null(idx.FindByEntityKey(""));
                Assert.Null(idx.FindByEntityKey("   "));
                Assert.Null(idx.FindByEntityKey("00000000-0000-0000-0000-000000000000-999"));
            }
            finally { cache.DeleteOnDiskSnapshot(); }
        }

        [Fact]
        public void FindByEntityKey_uses_EntityKeyToKey_in_O1_and_falls_back_when_map_is_null()
        {
            const string ek = "84a12160-f59b-4ad7-a683-ea4481ac23e9-55";
            var entry = new SearchIndex.IndexEntry
            {
                Name = "IndexedProc",
                Type = "Procedure",
                Guid = Guid.NewGuid().ToString(),
                EntityKey = ek
            };

            // When EntityKeyToKey is populated, lookup must consult the dictionary rather than scanning Objects.
            var index = new SearchIndex();
            index.Objects["Procedure:IndexedProc"] = entry;
            index.EntityKeyToKey = new ConcurrentDictionary<string, string>(StringComparer.OrdinalIgnoreCase);

            // Empty dictionary proves FindByEntityKey does not silently scan Objects when EntityKeyToKey != null.
            Assert.Null(index.FindByEntityKey(ek));

            // Populating the dictionary resolves in O(1).
            index.EntityKeyToKey[ek] = "Procedure:IndexedProc";
            Assert.Same(entry, index.FindByEntityKey(ek));

            // Null dictionary falls back to scanning EnumerateObjects().
            index.EntityKeyToKey = null;
            Assert.Same(entry, index.FindByEntityKey(ek));
        }

        [Fact]
        public void EntityKeyToKey_is_not_serialized_to_json_snapshots()
        {
            var cache = new IndexCacheService();
            cache.Initialize(UniqueKbPath());
            try
            {
                cache.ReplaceAll(new[]
                {
                    new SearchIndex.IndexEntry
                    {
                        Name = "Proc1",
                        Type = "Procedure",
                        Guid = Guid.NewGuid().ToString(),
                        EntityKey = "84a12160-f59b-4ad7-a683-ea4481ac23e9-1"
                    }
                });

                string json = JsonConvert.SerializeObject(cache.GetIndex());
                Assert.DoesNotContain("EntityKeyToKey", json, StringComparison.Ordinal);
            }
            finally { cache.DeleteOnDiskSnapshot(); }
        }

        [Fact]
        public void AddOrUpdateBatch_maintains_EntityKeyToKey_across_insert_rename_collapse_and_key_replacement()
        {
            var cache = new IndexCacheService();
            cache.Initialize(UniqueKbPath());
            try
            {
                var g1 = Guid.NewGuid().ToString();
                const string ek1 = "84a12160-f59b-4ad7-a683-ea4481ac23e9-10";
                const string ek1New = "84a12160-f59b-4ad7-a683-ea4481ac23e9-11";

                cache.AddOrUpdateBatch(new[]
                {
                    new SearchIndex.IndexEntry
                    {
                        Name = "OldName",
                        Type = "Procedure",
                        Guid = g1,
                        EntityKey = ek1,
                        IsEnriched = true
                    }
                });

                var idx = cache.GetIndex();
                Assert.NotNull(idx.EntityKeyToKey);
                Assert.Equal("Procedure:OldName", idx.EntityKeyToKey[ek1]);
                Assert.Equal("OldName", idx.FindByEntityKey(ek1)?.Name);

                // Rename collapse: same Guid, new Name, same EntityKey -> points to new storage key.
                cache.AddOrUpdateBatch(new[]
                {
                    new SearchIndex.IndexEntry
                    {
                        Name = "NewName",
                        Type = "Procedure",
                        Guid = g1,
                        EntityKey = ek1,
                        IsEnriched = true
                    }
                });

                Assert.False(idx.Objects.ContainsKey("Procedure:OldName"));
                Assert.True(idx.Objects.ContainsKey("Procedure:NewName"));
                Assert.Equal("Procedure:NewName", idx.EntityKeyToKey[ek1]);
                Assert.Equal("NewName", idx.FindByEntityKey(ek1)?.Name);

                // Same-key replacement with a new EntityKey -> stale EntityKey is evicted.
                cache.AddOrUpdateBatch(new[]
                {
                    new SearchIndex.IndexEntry
                    {
                        Name = "NewName",
                        Type = "Procedure",
                        Guid = g1,
                        EntityKey = ek1New,
                        IsEnriched = true
                    }
                });

                Assert.False(idx.EntityKeyToKey.ContainsKey(ek1));
                Assert.Null(idx.FindByEntityKey(ek1));
                Assert.Equal("Procedure:NewName", idx.EntityKeyToKey[ek1New]);
                Assert.Equal("NewName", idx.FindByEntityKey(ek1New)?.Name);
            }
            finally { cache.DeleteOnDiskSnapshot(); }
        }

        [Fact]
        public void RemoveEntryByGuid_drops_EntityKeyToKey_and_preserves_recreated_entry()
        {
            var cache = new IndexCacheService();
            cache.Initialize(UniqueKbPath());
            try
            {
                var g1 = Guid.NewGuid().ToString();
                var g2 = Guid.NewGuid().ToString();
                const string ek1 = "84a12160-f59b-4ad7-a683-ea4481ac23e9-21";
                const string ek2 = "84a12160-f59b-4ad7-a683-ea4481ac23e9-22";

                cache.ReplaceAll(new[]
                {
                    new SearchIndex.IndexEntry { Name = "Gone", Type = "Procedure", Guid = g1, EntityKey = ek1 },
                    new SearchIndex.IndexEntry { Name = "Stay", Type = "Procedure", Guid = g2, EntityKey = ek2 }
                });

                cache.RemoveEntryByGuid(g1);

                var idx = cache.GetIndex();
                Assert.False(idx.EntityKeyToKey.ContainsKey(ek1));
                Assert.Null(idx.FindByEntityKey(ek1));
                Assert.Equal("Procedure:Stay", idx.EntityKeyToKey[ek2]);
                Assert.Equal("Stay", idx.FindByEntityKey(ek2)?.Name);

                // Recreated entry at same storage key with new Guid and new EntityKey must not be wiped by stale Guid removal.
                var staleGuid = Guid.NewGuid().ToString();
                idx.GuidToKey[staleGuid] = "Procedure:Stay";
                cache.RemoveEntryByGuid(staleGuid);

                Assert.Equal("Procedure:Stay", idx.EntityKeyToKey[ek2]);
                Assert.Equal("Stay", idx.FindByEntityKey(ek2)?.Name);
            }
            finally { cache.DeleteOnDiskSnapshot(); }
        }

        [Fact]
        public void RemoveEntry_bulk_removal_drops_EntityKeyToKey()
        {
            var cache = new IndexCacheService();
            cache.Initialize(UniqueKbPath());
            try
            {
                const string ek1 = "84a12160-f59b-4ad7-a683-ea4481ac23e9-31";
                const string ek2 = "84a12160-f59b-4ad7-a683-ea4481ac23e9-32";

                cache.ReplaceAll(new[]
                {
                    new SearchIndex.IndexEntry { Name = "DropMe", Type = "Procedure", Guid = Guid.NewGuid().ToString(), EntityKey = ek1 },
                    new SearchIndex.IndexEntry { Name = "KeepMe", Type = "Procedure", Guid = Guid.NewGuid().ToString(), EntityKey = ek2 }
                });

                cache.RemoveEntry("Procedure", "DropMe");

                var idx = cache.GetIndex();
                Assert.False(idx.EntityKeyToKey.ContainsKey(ek1));
                Assert.Null(idx.FindByEntityKey(ek1));
                Assert.Equal("Procedure:KeepMe", idx.EntityKeyToKey[ek2]);
                Assert.Equal("KeepMe", idx.FindByEntityKey(ek2)?.Name);
            }
            finally { cache.DeleteOnDiskSnapshot(); }
        }
    }
}
