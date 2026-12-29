using System;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Text;
using System.Threading.Tasks;
using GxMcp.Worker.Models;
using GxMcp.Worker.Services;
using Xunit;

namespace GxMcp.Worker.Tests
{
    // Plan 003 — sharded on-disk index flush. IndexFlushBoundTests (plan 001) pins the
    // *count* of real writes under a throttled burst; these tests pin the *scope* of a
    // write — a mutation confined to one shard must not force every shard to be
    // re-serialized — plus the two invariants a sharding rewrite must never break:
    // warm-start round-trip fidelity and loading a pre-existing (pre-sharding) snapshot.
    public class IndexShardingTests
    {
        private static string UniqueKbPath() =>
            Path.Combine(Path.GetTempPath(), "gxmcp-shardtest-" + Guid.NewGuid().ToString("N"));

        private static SearchIndex.IndexEntry Entry(string type, string name) =>
            new SearchIndex.IndexEntry { Name = name, Type = type, Guid = Guid.NewGuid().ToString() };

        [Fact]
        public void ReplaceAll_PreservesConcurrentLiteWalkMutation_AndHonorsRemoval()
        {
            var cache = new IndexCacheService();
            var original = Entry("Procedure", "Original");
            cache.ReplaceAll(new[] { original });
            cache.BeginLiteWalk();
            var added = Entry("Procedure", "Added");
            cache.AddOrUpdateBatch(new[] { added });
            cache.RemoveEntryByGuid(original.Guid);
            cache.ReplaceAll(new[] { original });

            var index = cache.GetIndex();
            Assert.True(index.Objects.ContainsKey("Procedure:Added"));
            Assert.False(index.Objects.ContainsKey("Procedure:Original"));
        }

        [Fact]
        public void ShardedLoad_RejectsPostFlushShardMixUsingManifestHash()
        {
            string kbPath = UniqueKbPath();
            var cache = new IndexCacheService();
            cache.Initialize(kbPath, proactiveLoad: false);
            try
            {
                cache.ReplaceAll(new[] { Entry("Procedure", "HashProbe") });
                Assert.True(cache.FlushNow(), IndexCacheService.LastFlushErrorMessage ?? "no error");
                int shard = IndexCacheService.ShardOf("Procedure:HashProbe");
                File.AppendAllText(cache.ShardFilePathForTest(shard), "crash-mix");
                var reloaded = new IndexCacheService();
                reloaded.Initialize(kbPath, proactiveLoad: false);
                Assert.ThrowsAny<Exception>(() => reloaded.GetIndex());
                Assert.Null(reloaded.TryGetLoadedIndex());
            }
            finally { cache.DeleteOnDiskSnapshot(); }
        }

        [Fact]
        public void VersionedSnapshot_PublishesCertifiedPointerOnlyAfterCompleteSlot()
        {
            string kbPath = UniqueKbPath();
            var cache = new IndexCacheService();
            cache.Initialize(kbPath, proactiveLoad: false);
            try
            {
                cache.ReplaceAll(new[] { Entry("Procedure", "Certified") });
                Assert.True(cache.FlushNow(), IndexCacheService.LastFlushErrorMessage ?? "no error");
                string firstPointer = File.ReadAllText(cache.SnapshotPointerPathForTest);
                string firstSlot = cache.CertifiedSlotPathForTest;
                Assert.True(Directory.Exists(firstSlot));

                cache.ReplaceAll(new[] { Entry("Procedure", "Rebuilt") });
                Assert.True(cache.FlushNow(), IndexCacheService.LastFlushErrorMessage ?? "no error");
                Assert.NotEqual(firstPointer, File.ReadAllText(cache.SnapshotPointerPathForTest));
                Assert.NotEqual(firstSlot, cache.CertifiedSlotPathForTest);
                Assert.True(File.Exists(Path.Combine(cache.CertifiedSlotPathForTest, "manifest.json")));
            }
            finally { cache.DeleteOnDiskSnapshot(); }
        }

        [Fact]
        public void VersionedSnapshot_StaleWorkerCannotReplaceCertifiedGeneration()
        {
            string kbPath = UniqueKbPath();
            var current = new IndexCacheService();
            var lagging = new IndexCacheService();
            current.Initialize(kbPath, proactiveLoad: false);
            lagging.Initialize(kbPath, proactiveLoad: false);
            try
            {
                current.ReplaceAll(new[] { Entry("Procedure", "Initial") });
                Assert.True(current.FlushNow(), IndexCacheService.LastFlushErrorMessage ?? "no error");

                // Force the second cache to remember the first certified generation.
                Assert.True(lagging.GetIndex().Objects.ContainsKey("Procedure:Initial"));
                current.AddOrUpdateBatch(new[] { Entry("Procedure", "NewerWorker") });
                Assert.True(current.FlushNow(), IndexCacheService.LastFlushErrorMessage ?? "no error");
                string currentPointer = File.ReadAllText(current.SnapshotPointerPathForTest);

                lagging.AddOrUpdateBatch(new[] { Entry("Procedure", "OlderWorker") });
                Assert.False(lagging.FlushNow(250));
                Assert.Equal(currentPointer, File.ReadAllText(current.SnapshotPointerPathForTest));

                var reloaded = new IndexCacheService();
                reloaded.Initialize(kbPath, proactiveLoad: false);
                var objects = reloaded.GetIndex().Objects;
                Assert.True(objects.ContainsKey("Procedure:NewerWorker"));
                Assert.False(objects.ContainsKey("Procedure:OlderWorker"));
            }
            finally
            {
                current.DeleteOnDiskSnapshot();
                lagging.DeleteOnDiskSnapshot();
            }
        }

        [Fact]
        public void LiteWalkCheckpoint_RoundTripsPartialIndexForResume()
        {
            string kbPath = UniqueKbPath();
            var cache = new IndexCacheService();
            cache.Initialize(kbPath, proactiveLoad: false);
            try
            {
                var first = Entry("Procedure", "CheckpointFirst");
                cache.ReplaceAll(new[] { first });
                Assert.True(cache.WriteLiteWalkCheckpoint(cache.GetIndex(), 500, first.Guid, DateTime.UtcNow.AddMinutes(-1)));

                var resumed = new IndexCacheService();
                resumed.Initialize(kbPath, proactiveLoad: false);
                var checkpoint = resumed.TryLoadLiteWalkCheckpoint();
                Assert.NotNull(checkpoint);
                Assert.Equal(500, checkpoint.ProcessedCount);
                Assert.Equal(first.Guid, checkpoint.LastProcessedGuid);
                Assert.True(checkpoint.Index.Objects.ContainsKey("Procedure:CheckpointFirst"));

                resumed.LoadLiteWalkCheckpoint(checkpoint.Index);
                Assert.True(resumed.GetIndex().Objects.ContainsKey("Procedure:CheckpointFirst"));
            }
            finally { cache.DeleteOnDiskSnapshot(); }
        }

        [Fact]
        public void VersionedSnapshot_FailedPublicationRetriesEveryDirtyShard()
        {
            string kbPath = UniqueKbPath();
            var cache = new IndexCacheService();
            cache.Initialize(kbPath, proactiveLoad: false);
            try
            {
                var entry = Entry("Procedure", "RetryProbe");
                entry.Description = "before";
                cache.ReplaceAll(new[] { entry });
                Assert.True(cache.FlushNow(), IndexCacheService.LastFlushErrorMessage ?? "no error");
                string originalPointer = File.ReadAllText(cache.SnapshotPointerPathForTest);
                long originalGeneration = cache.FlushedGeneration;

                cache.AddOrUpdateBatch(new[] {
                    new SearchIndex.IndexEntry {
                        Name = entry.Name, Type = entry.Type, Guid = entry.Guid, Description = "after"
                    }
                });
                using (File.Open(cache.SnapshotPointerPathForTest, FileMode.Open, FileAccess.Read, FileShare.Read))
                {
                    Assert.False(cache.FlushNow(100));
                    Assert.False(cache.IsFullyFlushed);
                    Assert.Equal(originalGeneration, cache.FlushedGeneration);
                    Assert.Equal(originalPointer, File.ReadAllText(cache.SnapshotPointerPathForTest));
                }

                Assert.True(cache.FlushNow(), IndexCacheService.LastFlushErrorMessage ?? "no error");
                Assert.True(cache.IsFullyFlushed);
                var reloaded = new IndexCacheService();
                reloaded.Initialize(kbPath, proactiveLoad: false);
                Assert.Equal("after", reloaded.GetIndex().Objects["Procedure:RetryProbe"].Description);
            }
            finally { cache.DeleteOnDiskSnapshot(); }
        }

        [Fact]
        public void FlushAndStampSidecar_PreservesPreviousSidecarWhenFlushCannotCertify()
        {
            string kbPath = UniqueKbPath();
            var cache = new IndexCacheService();
            cache.Initialize(kbPath, proactiveLoad: false);
            try
            {
                cache.ReplaceAll(new[] { Entry("Procedure", "StampProbe") });
                cache.ObserveLastUpdate(DateTime.UtcNow.AddMinutes(-30));
                Assert.True(cache.FlushAndStampSidecar(1, "test"), IndexCacheService.LastFlushErrorMessage ?? "no error");

                var stamped = cache.ValidateOnDiskCache();
                Assert.True(stamped.MetaPresent);
                DateTime baseline = stamped.HighWaterMark;

                // A newer hwm observed, but the flush cannot certify it (pointer file held).
                cache.ObserveLastUpdate(DateTime.UtcNow);
                cache.AddOrUpdateBatch(new[] { Entry("Procedure", "StampProbe2") });
                using (File.Open(cache.SnapshotPointerPathForTest, FileMode.Open, FileAccess.Read, FileShare.Read))
                {
                    // Issue #208: ignoring FlushNow()'s false verdict here would stamp a hwm the
                    // on-disk body does not contain, and the next warm start would skip these
                    // objects until they were edited again.
                    Assert.False(cache.FlushAndStampSidecar(2, "test", timeoutMs: 100));
                }

                var preserved = cache.ValidateOnDiskCache();
                Assert.True(preserved.MetaPresent);
                Assert.Equal(baseline, preserved.HighWaterMark);

                // Once the flush can certify, the sidecar advances with the body.
                Assert.True(cache.FlushAndStampSidecar(2, "test"));
                Assert.True(cache.ValidateOnDiskCache().HighWaterMark > baseline);
            }
            finally { cache.DeleteOnDiskSnapshot(); }
        }

        [Fact]
        public void FlushAndStampSidecar_DoesNotCreateSidecarWithoutCertifiedFlush()
        {
            string kbPath = UniqueKbPath();
            var cache = new IndexCacheService();
            cache.Initialize(kbPath, proactiveLoad: false);
            try
            {
                cache.ReplaceAll(new[] { Entry("Procedure", "NoSidecarProbe") });
                cache.ObserveLastUpdate(DateTime.UtcNow);
                Assert.True(cache.FlushNow(), IndexCacheService.LastFlushErrorMessage ?? "no error");
                Assert.False(cache.ValidateOnDiskCache().MetaPresent);

                cache.AddOrUpdateBatch(new[] { Entry("Procedure", "NoSidecarProbe2") });
                using (File.Open(cache.SnapshotPointerPathForTest, FileMode.Open, FileAccess.Read, FileShare.Read))
                {
                    Assert.False(cache.FlushAndStampSidecar(2, "test", timeoutMs: 100));
                }

                var validation = cache.ValidateOnDiskCache();
                Assert.False(validation.MetaPresent);
                Assert.False(validation.CanDelta);
            }
            finally { cache.DeleteOnDiskSnapshot(); }
        }

        // issue #372: a 32-bit Worker under private-memory pressure keeps sources in the store only.
        [Fact]
        public void SourcePromotion_IsSkippedWhileThePrivateMemoryCeilingIsExceeded()
        {
            string kbPath = UniqueKbPath();
            var cache = new IndexCacheService();
            cache.Initialize(kbPath, proactiveLoad: false);
            try
            {
                var entry = Entry("Procedure", "SourcePressure");
                cache.ReplaceAll(new[] { entry });

                cache.PrivateBytesProbe = () => IndexCacheService.PromotionPrivateBytesCeiling + 1;
                Assert.False(cache.PromoteSourceForSearch(entry, "parm(in:&Value);"));
                Assert.Equal(0, cache.FullSourceChars);

                cache.PrivateBytesProbe = () => IndexCacheService.PromotionPrivateBytesCeiling;
                Assert.True(cache.PromoteSourceForSearch(entry, "parm(in:&Value);"));
                Assert.Equal("parm(in:&Value);".Length, cache.FullSourceChars);
            }
            finally { cache.DeleteOnDiskSnapshot(); }
        }

        [Fact]
        public void SourcePromotion_PreservesCertifiedSidecarAcrossSnapshotGeneration()
        {
            string kbPath = UniqueKbPath();
            var cache = new IndexCacheService();
            cache.Initialize(kbPath, proactiveLoad: false);
            try
            {
                var entry = Entry("Procedure", "SourcePromotion");
                cache.ReplaceAll(new[] { entry });
                Assert.True(cache.FlushNow(), IndexCacheService.LastFlushErrorMessage ?? "no error");
                cache.ObserveLastUpdate(DateTime.UtcNow);
                cache.WriteMetaSidecar(1);
                Assert.True(cache.ValidateOnDiskCache().CanDelta);

                const string source = "parm(in:&Value);";
                Assert.True(cache.PromoteSourceForSearch(entry, source));
                Assert.True(cache.FlushNow(), IndexCacheService.LastFlushErrorMessage ?? "no error");

                var validation = cache.ValidateOnDiskCache();
                Assert.True(validation.MetaPresent);
                Assert.True(validation.CanDelta);

                var reloaded = new IndexCacheService();
                reloaded.Initialize(kbPath, proactiveLoad: false);
                var restored = reloaded.GetIndex().Objects["Procedure:SourcePromotion"];
                Assert.Equal(source, restored.FullSource);
                Assert.True(reloaded.ValidateOnDiskCache().CanDelta);
            }
            finally { cache.DeleteOnDiskSnapshot(); }
        }

        [Fact]
        public void OrdinaryMutation_CarriesPreviousCertifiedSidecarAsConservativeBaseline()
        {
            string kbPath = UniqueKbPath();
            var cache = new IndexCacheService();
            cache.Initialize(kbPath, proactiveLoad: false);
            try
            {
                cache.ReplaceAll(new[] { Entry("Procedure", "CertifiedBaseline") });
                cache.ObserveLastUpdate(DateTime.UtcNow.AddMinutes(-30));
                Assert.True(cache.FlushAndStampSidecar(1, "test"), IndexCacheService.LastFlushErrorMessage ?? "no error");
                DateTime baseline = cache.ValidateOnDiskCache().HighWaterMark;

                cache.AddOrUpdateBatch(new[] { Entry("Procedure", "OrdinaryMutation") });
                Assert.True(cache.FlushNow(), IndexCacheService.LastFlushErrorMessage ?? "no error");

                var validation = cache.ValidateOnDiskCache();
                Assert.True(validation.MetaPresent);
                Assert.Equal(baseline, validation.HighWaterMark);
                Assert.True(validation.CanDelta);

                var reloaded = new IndexCacheService();
                reloaded.Initialize(kbPath, proactiveLoad: false);
                Assert.True(reloaded.GetIndex().Objects.ContainsKey("Procedure:OrdinaryMutation"));
                Assert.True(reloaded.ValidateOnDiskCache().CanDelta);
            }
            finally { cache.DeleteOnDiskSnapshot(); }
        }

        [Fact]
        public void VersionedSnapshot_NewBodyCarriesExistingEnrichmentCertificate()
        {
            var cache = new IndexCacheService();
            cache.Initialize(UniqueKbPath(), proactiveLoad: false);
            try
            {
                cache.ReplaceAll(new[] { Entry("Procedure", "CertifiedBody") });
                Assert.True(cache.FlushNow(), IndexCacheService.LastFlushErrorMessage ?? "no error");
                cache.ObserveLastUpdate(DateTime.UtcNow);
                cache.WriteMetaSidecar(1);
                Assert.True(cache.ValidateOnDiskCache().CanDelta);

                cache.AddOrUpdateBatch(new[] { Entry("Procedure", "AwaitingEnrichment") });
                Assert.True(cache.FlushNow(), IndexCacheService.LastFlushErrorMessage ?? "no error");
                var validation = cache.ValidateOnDiskCache();
                Assert.True(validation.BodyPresent);
                Assert.True(validation.MetaPresent);
                Assert.True(validation.CanDelta);
                Assert.True(validation.CanDeltaAcrossDll);
            }
            finally { cache.DeleteOnDiskSnapshot(); }
        }

        [Fact]
        public void IsIndexMissing_RecognizesCertifiedSlotAsAvailable()
        {
            string kbPath = UniqueKbPath();
            var cache = new IndexCacheService();
            cache.Initialize(kbPath, proactiveLoad: false);
            try
            {
                cache.ReplaceAll(new[] { Entry("Procedure", "CertifiedAvailable") });
                Assert.True(cache.FlushNow(), IndexCacheService.LastFlushErrorMessage ?? "no error");

                var reloaded = new IndexCacheService();
                reloaded.Initialize(kbPath, proactiveLoad: false);
                Assert.False(reloaded.IsIndexMissing);
                Assert.True(reloaded.GetIndex().Objects.ContainsKey("Procedure:CertifiedAvailable"));
            }
            finally { cache.DeleteOnDiskSnapshot(); }
        }

        [Fact]
        public void VersionedSnapshot_IgnoresAbandonedRebuildSlotAndLoadsCertifiedGeneration()
        {
            string kbPath = UniqueKbPath();
            var cache = new IndexCacheService();
            cache.Initialize(kbPath, proactiveLoad: false);
            try
            {
                cache.ReplaceAll(new[] { Entry("Procedure", "KeepCertified") });
                Assert.True(cache.FlushNow(), IndexCacheService.LastFlushErrorMessage ?? "no error");
                string certified = cache.CertifiedSlotPathForTest;
                string abandoned = Path.Combine(cache.SnapshotSlotsPathForTest, "generation-abandoned");
                Directory.CreateDirectory(abandoned);
                File.WriteAllText(Path.Combine(abandoned, "manifest.json"), "{\"incomplete\":true}");

                var reloaded = new IndexCacheService();
                reloaded.Initialize(kbPath, proactiveLoad: false);
                var index = reloaded.GetIndex();
                Assert.True(index.Objects.ContainsKey("Procedure:KeepCertified"));
                Assert.Equal(certified, reloaded.CertifiedSlotPathForTest);
            }
            finally { cache.DeleteOnDiskSnapshot(); }
        }

        [Fact]
        public void Flush_OnlyRewritesShardsDirtiedSinceLastFlush()
        {
            var cache = new IndexCacheService();
            cache.Initialize(UniqueKbPath(), proactiveLoad: false);
            try
            {
                cache.SetFlushThrottleForTest(0);

                // Find two storage keys that land in different shards so the test
                // actually exercises shard isolation rather than colliding by luck.
                var a = Entry("Procedure", "AlphaProc");
                var b = Entry("Procedure", "BetaProc");
                int shardA = IndexCacheService.ShardOf("Procedure:AlphaProc");
                int shardB = IndexCacheService.ShardOf("Procedure:BetaProc");
                Assert.NotEqual(shardA, shardB); // fixture sanity check, not the assertion under test

                cache.ReplaceAll(new[] { a, b });
                cache.FlushNow();
                cache.ResetShardWriteCountsForTest();

                // Mutate only the "Alpha" entry.
                cache.AddOrUpdateBatch(new[] { new SearchIndex.IndexEntry { Name = "AlphaProc", Type = "Procedure", Guid = a.Guid, Description = "changed" } });
                cache.FlushNow();

                Assert.Equal(1, cache.ShardWriteCountForTest(shardA));
                Assert.Equal(0, cache.ShardWriteCountForTest(shardB));
            }
            finally { cache.DeleteOnDiskSnapshot(); }
        }

        [Fact]
        public void Flush_BurstOfUpdatesToSingleKey_StaysBoundedAndTouchesOneShard()
        {
            var cache = new IndexCacheService();
            cache.Initialize(UniqueKbPath(), proactiveLoad: false);
            try
            {
                // Clear the "every shard is dirty" state a brand-new instance starts in
                // (nothing confirmed on disk yet) before measuring the burst below —
                // otherwise the baseline flush itself would touch all 16 shards. FlushNow()
                // is a no-op while _index is still null, so force it to exist first.
                cache.GetIndex();
                cache.SetFlushThrottleForTest(0);
                cache.FlushNow();

                cache.SetFlushThrottleForTest(3600);
                cache.ResetFlushWriteCountForTest();
                cache.ResetShardWriteCountsForTest();

                int shard = IndexCacheService.ShardOf("Procedure:BurstProc");
                for (int i = 0; i < 200; i++)
                {
                    cache.AddOrUpdateBatch(new[] { new SearchIndex.IndexEntry { Name = "BurstProc", Type = "Procedure", Guid = "g", Description = "v" + i } });
                    cache.ScheduleThrottledFlush();
                }

                Assert.True(cache.FlushWriteCountForTest <= 2,
                    $"Expected coalesced flush writes (<=2), got {cache.FlushWriteCountForTest}");

                cache.FlushNow();
                // Every other shard must still show zero writes across the whole burst —
                // proves the coalesced write(s) only ever touched the one dirty shard.
                for (int id = 0; id < IndexCacheService.ShardCount; id++)
                {
                    if (id == shard) continue;
                    Assert.Equal(0, cache.ShardWriteCountForTest(id));
                }
            }
            finally { cache.DeleteOnDiskSnapshot(); }
        }

        [Fact]
        public void WarmStart_RoundTrip_LoadsIdenticalIndexAfterShardedFlush()
        {
            string kbPath = UniqueKbPath();
            var cache = new IndexCacheService();
            cache.Initialize(kbPath, proactiveLoad: false);
            try
            {
                var entries = new[] { Entry("Procedure", "One"), Entry("Transaction", "Two"), Entry("WebPanel", "Three") };
                cache.ReplaceAll(entries);
                cache.FlushNow();
                Assert.True(cache.IsFullyFlushed);

                // Fresh instance, same KB path -> same on-disk cache location.
                var reloaded = new IndexCacheService();
                reloaded.Initialize(kbPath, proactiveLoad: false);
                var idx = reloaded.GetIndex();

                Assert.Equal(entries.Length, idx.Objects.Count);
                foreach (var e in entries)
                {
                    string key = $"{e.Type}:{e.Name}";
                    Assert.True(idx.Objects.ContainsKey(key), $"missing {key} after round-trip");
                    Assert.Equal(e.Guid, idx.Objects[key].Guid);
                }
            }
            finally
            {
                cache.DeleteOnDiskSnapshot();
            }
        }

        [Fact]
        public void WarmStart_RoundTrip_PreservesFolderStorageKey()
        {
            string kbPath = UniqueKbPath();
            var cache = new IndexCacheService();
            cache.Initialize(kbPath, proactiveLoad: false);
            try
            {
                var folder = new SearchIndex.IndexEntry
                {
                    Name = "DirectionsServices",
                    Type = "Folder",
                    Path = "Root Module/GeneXus/Common/DirectionsServices",
                    Guid = Guid.NewGuid().ToString()
                };
                cache.ReplaceAll(new[] { folder });
                Assert.True(cache.FlushNow(), IndexCacheService.LastFlushErrorMessage ?? "no error");

                var reloaded = new IndexCacheService();
                reloaded.Initialize(kbPath, proactiveLoad: false);
                Assert.False(reloaded.IsIndexMissing);
                var idx = reloaded.GetIndex();
                Assert.True(idx.Objects.ContainsKey("Folder:Root Module/GeneXus/Common/DirectionsServices"));
                Assert.Equal(folder.Guid, idx.Objects["Folder:Root Module/GeneXus/Common/DirectionsServices"].Guid);
            }
            finally { cache.DeleteOnDiskSnapshot(); }
        }

        [Fact]
        public void LegacySingleFileSnapshot_StillLoads_ThenMigratesToShardsOnNextFlush()
        {
            string kbPath = UniqueKbPath();
            var cache = new IndexCacheService();
            cache.Initialize(kbPath, proactiveLoad: false);
            try
            {
                // Simulate an on-disk snapshot written by the pre-sharding code: a single
                // gzipped JSON blob at _indexPathGz, no shard directory/manifest at all.
                var legacy = new SearchIndex();
                legacy.Objects["Procedure:Legacy1"] = new SearchIndex.IndexEntry { Name = "Legacy1", Type = "Procedure", Guid = "legacy-guid-1" };
                string json = legacy.ToJson();
                string gzPath = cache.IndexPathGzForTest;
                Directory.CreateDirectory(Path.GetDirectoryName(gzPath));
                using (var fs = File.Create(gzPath))
                using (var gz = new GZipStream(fs, CompressionMode.Compress))
                using (var writer = new StreamWriter(gz, new UTF8Encoding(false)))
                {
                    writer.Write(json);
                }

                // No shard manifest exists yet -> GetIndex() must fall back to the legacy body.
                Assert.False(File.Exists(cache.ShardManifestPathForTest));
                var idx = cache.GetIndex();
                Assert.True(idx.Objects.ContainsKey("Procedure:Legacy1"));
                Assert.Equal("legacy-guid-1", idx.Objects["Procedure:Legacy1"].Guid);

                // Any subsequent flush must silently migrate: sharded manifest appears,
                // legacy single-file body is cleaned up.
                cache.SetFlushThrottleForTest(0);
                cache.MarkDirty();
                cache.FlushNow();

                Assert.True(File.Exists(cache.ShardManifestPathForTest), "expected shard manifest after migration flush");
                Assert.False(File.Exists(gzPath), "expected legacy snapshot file removed after migration flush");

                // And a fresh instance now loads from the sharded layout and still sees the
                // migrated entry.
                var reloaded = new IndexCacheService();
                reloaded.Initialize(kbPath, proactiveLoad: false);
                var idx2 = reloaded.GetIndex();
                Assert.True(idx2.Objects.ContainsKey("Procedure:Legacy1"));
                Assert.Equal("legacy-guid-1", idx2.Objects["Procedure:Legacy1"].Guid);
            }
            finally { cache.DeleteOnDiskSnapshot(); }
        }

        [Fact]
        public void ShardedLoad_RejectsInvalidManifestAndCanDeltaIsFalse()
        {
            string kbPath = UniqueKbPath();
            var cache = new IndexCacheService();
            cache.Initialize(kbPath, proactiveLoad: false);
            try
            {
                cache.ReplaceAll(new[] { Entry("Procedure", "ManifestProbe") });
                Assert.True(cache.FlushNow(), IndexCacheService.LastFlushErrorMessage ?? "no error");
                cache.ObserveLastUpdate(DateTime.UtcNow);
                cache.WriteMetaSidecar(1);
                File.WriteAllText(cache.ShardManifestPathForTest, "{\"schemaVersion\":999}");

                var validation = cache.ValidateOnDiskCache();
                Assert.False(validation.CanDelta);
                var reloaded = new IndexCacheService();
                reloaded.Initialize(kbPath, proactiveLoad: false);
                Assert.ThrowsAny<Exception>(() => reloaded.GetIndex());
                Assert.Null(reloaded.TryGetLoadedIndex());
            }
            finally { cache.DeleteOnDiskSnapshot(); }
        }

        [Fact]
        public void ShardedLoad_RejectsWrongShardAndDoesNotPublishPartialIndex()
        {
            string kbPath = UniqueKbPath();
            var cache = new IndexCacheService();
            cache.Initialize(kbPath, proactiveLoad: false);
            try
            {
                cache.ReplaceAll(new[] { Entry("Procedure", "IntegrityProbe") });
                Assert.True(cache.FlushNow(), IndexCacheService.LastFlushErrorMessage ?? "no error");
                int expected = IndexCacheService.ShardOf("Procedure:IntegrityProbe");
                int wrong = (expected + 1) % IndexCacheService.ShardCount;
                File.Copy(cache.ShardFilePathForTest(expected), cache.ShardFilePathForTest(wrong), true);
                File.Delete(cache.ShardFilePathForTest(expected));

                var reloaded = new IndexCacheService();
                reloaded.Initialize(kbPath, proactiveLoad: false);
                Assert.ThrowsAny<Exception>(() => reloaded.GetIndex());
                Assert.Null(reloaded.TryGetLoadedIndex());
            }
            finally { cache.DeleteOnDiskSnapshot(); }
        }

        // ── C3 regression: MarkDirty must mark shards BEFORE bumping the generation ──
        // FlushToDisk captures _dirtyGeneration, then pops+writes dirty shards, then
        // publishes _flushedGeneration = captured gen on success. If MarkDirtyForKey
        // incremented the generation BEFORE marking the shard dirty, a concurrent flush
        // could capture the new generation without the shard in _dirtyShards and certify
        // a mutation whose bytes never reached disk (stale-index-forever on cold start).
        // Fixed order (shard first, Interlocked.Increment last): any flush observing
        // generation N is guaranteed by the Interlocked fence to see every shard marked
        // by mutations <= N, so a certified generation always implies durable bytes.

        [Fact]
        public void MarkDirtyForKey_BumpsGeneration_AndLeavesIndexUnflushedBeforeAnyFlush()
        {
            var cache = new IndexCacheService();
            cache.Initialize(UniqueKbPath(), proactiveLoad: false);
            try
            {
                // Deterministic half of the fix: after a fully-confirmed flush, a single
                // MarkDirtyForKey raises the generation by exactly one and flips
                // IsFullyFlushed back to false — the shard went dirty together with the
                // generation, before any subsequent flush could run.
                cache.GetIndex();               // FlushNow no-ops while _index is null
                cache.SetFlushThrottleForTest(0);
                Assert.True(cache.FlushNow(), IndexCacheService.LastFlushErrorMessage ?? "no error");
                Assert.True(cache.IsFullyFlushed);

                long before = cache.DirtyGeneration;
                cache.MarkDirtyForKey("Procedure:ProbeProc");

                Assert.Equal(before + 1, cache.DirtyGeneration);
                Assert.False(cache.IsFullyFlushed);
            }
            finally { cache.DeleteOnDiskSnapshot(); }
        }

        [Fact]
        public async System.Threading.Tasks.Task FlushNow_ConcurrentWithRepeatedMarkDirtyForKey_CertifiedGenerationIsAlwaysDurable()
        {
            const int Rounds = 200;
            string kbPath = UniqueKbPath();
            var cache = new IndexCacheService();
            cache.Initialize(kbPath, proactiveLoad: false);
            try
            {
                cache.GetIndex();
                cache.SetFlushThrottleForTest(0);
                Assert.True(cache.FlushNow(), IndexCacheService.LastFlushErrorMessage ?? "no error"); // baseline

                // Background flusher keeps racing the mutations below, widening the
                // generation-capture window the old Increment-then-mark order could
                // lose a mutation in.
                int stop = 0;
                var flusher = Task.Run(() =>
                {
                    while (System.Threading.Volatile.Read(ref stop) == 0)
                        cache.FlushNow(50); // best-effort; may return false while busy
                });

                try
                {
                    for (int i = 1; i <= Rounds; i++)
                    {
                        long before = cache.DirtyGeneration;
                        cache.AddOrUpdateBatch(new[] { new SearchIndex.IndexEntry { Name = "RaceProc", Type = "Procedure", Guid = "race-guid", Description = "v" + i } });
                        Assert.True(cache.DirtyGeneration > before);
                        Assert.True(cache.FlushNow(), $"FlushNow failed to confirm at round {i}");
                        Assert.True(cache.IsFullyFlushed);

                        // The discriminating check: whatever generation FlushNow just
                        // certified MUST contain this round's bytes on disk.
                        var probe = new IndexCacheService();
                        probe.Initialize(kbPath, proactiveLoad: false);
                        var idx = probe.GetIndex();
                        Assert.True(idx.Objects.TryGetValue("Procedure:RaceProc", out var e), $"entry missing from disk at round {i}");
                        Assert.Equal("v" + i, e.Description);
                    }
                }
                finally
                {
                    System.Threading.Volatile.Write(ref stop, 1);
                    await flusher;
                }
            }
            finally { cache.DeleteOnDiskSnapshot(); }
        }

        [Fact]
        public void ShardedLoad_ColdLoadOpensEachShardFileOnce()
        {
            string kbPath = UniqueKbPath();
            var cache = new IndexCacheService();
            cache.Initialize(kbPath, proactiveLoad: false);
            try
            {
                var entries = Enumerable.Range(0, 64)
                    .Select(i => Entry("Procedure", "SinglePassProc" + i))
                    .ToArray();
                cache.ReplaceAll(entries);
                Assert.True(cache.FlushNow(), IndexCacheService.LastFlushErrorMessage ?? "no error");

                var reloaded = new IndexCacheService();
                reloaded.Initialize(kbPath, proactiveLoad: false);
                var idx = reloaded.GetIndex();

                Assert.Equal(entries.Length, idx.Objects.Count);
                Assert.Equal(IndexCacheService.ShardCount, reloaded.ShardFileOpenCountForTest);
            }
            finally { cache.DeleteOnDiskSnapshot(); }
        }

        [Fact]
        public void ShardedLoad_RejectsTrailingBytesWithShardHashMismatch()
        {
            string kbPath = UniqueKbPath();
            var cache = new IndexCacheService();
            cache.Initialize(kbPath, proactiveLoad: false);
            try
            {
                cache.ReplaceAll(new[] { Entry("Procedure", "TrailingBytesProbe") });
                Assert.True(cache.FlushNow(), IndexCacheService.LastFlushErrorMessage ?? "no error");

                int shard = IndexCacheService.ShardOf("Procedure:TrailingBytesProbe");
                File.AppendAllText(cache.ShardFilePathForTest(shard), "crash-mix");

                var reloaded = new IndexCacheService();
                reloaded.Initialize(kbPath, proactiveLoad: false);
                var ex = Assert.ThrowsAny<Exception>(() => reloaded.GetIndex());
                Assert.Contains("shard hash mismatch: " + shard, ex.Message);
                Assert.Null(reloaded.TryGetLoadedIndex());
            }
            finally { cache.DeleteOnDiskSnapshot(); }
        }

        [Fact]
        public void ShardedLoad_RejectsMidStreamCorruptedShardAndDoesNotPublishPartialIndex()
        {
            string kbPath = UniqueKbPath();
            var cache = new IndexCacheService();
            cache.Initialize(kbPath, proactiveLoad: false);
            try
            {
                var entries = Enumerable.Range(0, 32)
                    .Select(i => Entry("Procedure", "CorruptMidStream" + i))
                    .ToArray();
                cache.ReplaceAll(entries);
                Assert.True(cache.FlushNow(), IndexCacheService.LastFlushErrorMessage ?? "no error");

                int shard = IndexCacheService.ShardOf("Procedure:CorruptMidStream0");
                string shardPath = cache.ShardFilePathForTest(shard);
                byte[] bytes = File.ReadAllBytes(shardPath);
                int mid = Math.Max(10, bytes.Length / 2);
                for (int i = mid; i < Math.Min(bytes.Length, mid + 8); i++)
                    bytes[i] ^= 0xFF;
                File.WriteAllBytes(shardPath, bytes);

                var reloaded = new IndexCacheService();
                reloaded.Initialize(kbPath, proactiveLoad: false);
                Assert.ThrowsAny<Exception>(() => reloaded.GetIndex());
                Assert.Null(reloaded.TryGetLoadedIndex());
            }
            finally { cache.DeleteOnDiskSnapshot(); }
        }

        [Fact]
        public void ShardedLoad_RejectsContentAfterShardJsonRoot()
        {
            string kbPath = UniqueKbPath();
            var cache = new IndexCacheService();
            cache.Initialize(kbPath, proactiveLoad: false);
            try
            {
                cache.ReplaceAll(new[] { Entry("Procedure", "TrailingJsonProbe") });
                Assert.True(cache.FlushNow(), IndexCacheService.LastFlushErrorMessage ?? "no error");

                // Without shard hashes (older snapshots) only the parser can notice the leftover text.
                string manifestPath = cache.ShardManifestPathForTest;
                var manifest = Newtonsoft.Json.Linq.JObject.Parse(File.ReadAllText(manifestPath));
                manifest.Remove("ShardHashes");
                File.WriteAllText(manifestPath, manifest.ToString(Newtonsoft.Json.Formatting.None), new UTF8Encoding(false));

                string shardPath = cache.ShardFilePathForTest(IndexCacheService.ShardOf("Procedure:TrailingJsonProbe"));
                string json;
                using (var reader = new StreamReader(new System.IO.Compression.GZipStream(File.OpenRead(shardPath), System.IO.Compression.CompressionMode.Decompress), Encoding.UTF8))
                    json = reader.ReadToEnd();
                using (var writer = new StreamWriter(new System.IO.Compression.GZipStream(File.Create(shardPath), System.IO.Compression.CompressionMode.Compress), new UTF8Encoding(false)))
                    writer.Write(json + "{}");

                var reloaded = new IndexCacheService();
                reloaded.Initialize(kbPath, proactiveLoad: false);
                Assert.ThrowsAny<Exception>(() => reloaded.GetIndex());
                Assert.Null(reloaded.TryGetLoadedIndex());
            }
            finally { cache.DeleteOnDiskSnapshot(); }
        }

        [Fact]
        public void ShardedLoad_AllowsLegacyManifestWithoutShardHashes()
        {
            string kbPath = UniqueKbPath();
            var cache = new IndexCacheService();
            cache.Initialize(kbPath, proactiveLoad: false);
            try
            {
                var entries = new[] { Entry("Procedure", "LegacyNoHash1"), Entry("Transaction", "LegacyNoHash2") };
                cache.ReplaceAll(entries);
                Assert.True(cache.FlushNow(), IndexCacheService.LastFlushErrorMessage ?? "no error");

                string manifestPath = cache.ShardManifestPathForTest;
                var manifestObj = Newtonsoft.Json.Linq.JObject.Parse(File.ReadAllText(manifestPath));
                manifestObj.Remove("ShardHashes");
                File.WriteAllText(manifestPath, manifestObj.ToString(Newtonsoft.Json.Formatting.None), new UTF8Encoding(false));

                var reloaded = new IndexCacheService();
                reloaded.Initialize(kbPath, proactiveLoad: false);
                var idx = reloaded.GetIndex();

                Assert.Equal(entries.Length, idx.Objects.Count);
                Assert.True(idx.Objects.ContainsKey("Procedure:LegacyNoHash1"));
                Assert.True(idx.Objects.ContainsKey("Transaction:LegacyNoHash2"));
                Assert.Equal(IndexCacheService.ShardCount, reloaded.ShardFileOpenCountForTest);
            }
            finally { cache.DeleteOnDiskSnapshot(); }
        }

        [Fact]
        public void ShardedLoad_RejectsIncompleteShardHashManifestBeforeOpeningShards()
        {
            string kbPath = UniqueKbPath();
            var cache = new IndexCacheService();
            cache.Initialize(kbPath, proactiveLoad: false);
            try
            {
                cache.ReplaceAll(new[] { Entry("Procedure", "IncompleteHashManifest") });
                Assert.True(cache.FlushNow(), IndexCacheService.LastFlushErrorMessage ?? "no error");

                string manifestPath = cache.ShardManifestPathForTest;
                var manifestObj = Newtonsoft.Json.Linq.JObject.Parse(File.ReadAllText(manifestPath));
                var hashes = (Newtonsoft.Json.Linq.JObject)manifestObj["ShardHashes"];
                hashes.Remove("0");
                File.WriteAllText(manifestPath, manifestObj.ToString(Newtonsoft.Json.Formatting.None), new UTF8Encoding(false));

                var reloaded = new IndexCacheService();
                reloaded.Initialize(kbPath, proactiveLoad: false);
                var ex = Assert.ThrowsAny<Exception>(() => reloaded.GetIndex());
                Assert.Contains("shard hash manifest is incomplete", ex.Message);
                Assert.Equal(0, reloaded.ShardFileOpenCountForTest);
                Assert.Null(reloaded.TryGetLoadedIndex());
            }
            finally { cache.DeleteOnDiskSnapshot(); }
        }

        [Fact]
        public void ShardedLoad_RejectsDuplicateKeysWithinSameShard()
        {
            string kbPath = UniqueKbPath();
            var cache = new IndexCacheService();
            cache.Initialize(kbPath, proactiveLoad: false);
            try
            {
                var entry = Entry("Procedure", "DupWithinShard");
                cache.ReplaceAll(new[] { entry });
                Assert.True(cache.FlushNow(), IndexCacheService.LastFlushErrorMessage ?? "no error");

                int shard = IndexCacheService.ShardOf("Procedure:DupWithinShard");
                string shardPath = cache.ShardFilePathForTest(shard);
                string entryJson = Newtonsoft.Json.JsonConvert.SerializeObject(entry);
                string duplicateShardJson = "{\"Procedure:DupWithinShard\":" + entryJson + ",\"Procedure:DupWithinShard\":" + entryJson + "}";
                using (var fs = File.Create(shardPath))
                using (var gz = new GZipStream(fs, CompressionMode.Compress))
                using (var writer = new StreamWriter(gz, new UTF8Encoding(false)))
                {
                    writer.Write(duplicateShardJson);
                }

                // Update the manifest hash for this shard so the test specifically proves
                // streaming deserialization rejects intra-shard duplicate keys.
                string newHash;
                using (var sha = System.Security.Cryptography.SHA256.Create())
                using (var fs = File.OpenRead(shardPath))
                    newHash = BitConverter.ToString(sha.ComputeHash(fs)).Replace("-", "");

                string manifestPath = cache.ShardManifestPathForTest;
                var manifestObj = Newtonsoft.Json.Linq.JObject.Parse(File.ReadAllText(manifestPath));
                manifestObj["ShardHashes"][shard.ToString()] = newHash;
                File.WriteAllText(manifestPath, manifestObj.ToString(Newtonsoft.Json.Formatting.None), new UTF8Encoding(false));

                var reloaded = new IndexCacheService();
                reloaded.Initialize(kbPath, proactiveLoad: false);
                var ex = Assert.ThrowsAny<Exception>(() => reloaded.GetIndex());
                Assert.Contains("duplicate shard key: Procedure:DupWithinShard", ex.Message);
                Assert.Null(reloaded.TryGetLoadedIndex());
            }
            finally { cache.DeleteOnDiskSnapshot(); }
        }
    }
}
