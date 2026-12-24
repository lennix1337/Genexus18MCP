using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Threading;
using GxMcp.Worker.Models;
using GxMcp.Worker.Services;
using Newtonsoft.Json.Linq;
using Xunit;

namespace GxMcp.Worker.Tests
{
    public sealed class TextTreeSelectionIndexedLookupTests
    {
        private const string EntityTypeGuid = "9c1d0e2f-3a4b-4c5d-8e6f-7a8b9c0d1e2f";
        private const string ProcAGuid = "30000000-0000-4000-8000-00000000000a";
        private const string ProcBGuid = "30000000-0000-4000-8000-00000000000b";
        private const string TrnAGuid = "30000000-0000-4000-8000-00000000000c";
        private const string ModuleAGuid = "10000000-0000-4000-8000-00000000000a";
        private const string FolderAGuid = "20000000-0000-4000-8000-00000000000a";

        [Theory]
        [InlineData(true)]
        [InlineData(false)]
        public void Selects_bare_qualified_typed_and_type_wildcard_targets_identically_with_and_without_derived_indexes(bool withDerivedIndexes)
        {
            TextTreeSelectionService selection = BuildSelection(SampleEntries(), withDerivedIndexes);

            Assert.True(selection.TrySelectEntries(null, new JObject { ["targets"] = new JArray("SynthProcA") },
                allowAll: false, out List<SearchIndex.IndexEntry> bare, out string error));
            Assert.Null(error);
            Assert.Equal(new[] { "Procedure:SynthProcA" }, bare.Select(e => e.Type + ":" + e.Name).ToArray());

            Assert.True(selection.TrySelectEntries(null, new JObject { ["targets"] = new JArray("ModB.SynthProcB") },
                allowAll: false, out List<SearchIndex.IndexEntry> moduleQualified, out error));
            Assert.Null(error);
            Assert.Equal(new[] { "Procedure:SynthProcB" }, moduleQualified.Select(e => e.Type + ":" + e.Name).ToArray());

            Assert.True(selection.TrySelectEntries(null, new JObject { ["targets"] = new JArray("ModA.SubFolder.SynthProcA") },
                allowAll: false, out List<SearchIndex.IndexEntry> folderQualified, out error));
            Assert.Null(error);
            Assert.Equal(new[] { "Procedure:SynthProcA" }, folderQualified.Select(e => e.Type + ":" + e.Name).ToArray());

            Assert.True(selection.TrySelectEntries(null, new JObject { ["targets"] = new JArray("Transaction:SynthTrnA") },
                allowAll: false, out List<SearchIndex.IndexEntry> typed, out error));
            Assert.Null(error);
            Assert.Equal(new[] { "Transaction:SynthTrnA" }, typed.Select(e => e.Type + ":" + e.Name).ToArray());

            Assert.True(selection.TrySelectEntries(null, new JObject
            {
                ["targets"] = new JArray(new JObject { ["type"] = "Procedure", ["name"] = "*" })
            }, allowAll: false, out List<SearchIndex.IndexEntry> typedWildcard, out error));
            Assert.Null(error);
            Assert.Equal(new[] { "SynthProcA", "SynthProcB" }, typedWildcard.Select(e => e.Name).ToArray());
        }

        [Theory]
        [InlineData(true)]
        [InlineData(false)]
        public void Selects_guids_and_all_entity_key_formats_only_when_allowIdentity_is_enabled(bool withDerivedIndexes)
        {
            TextTreeSelectionService selection = BuildSelection(SampleEntries(), withDerivedIndexes);
            var identityTargets = new JArray(
                ProcAGuid,
                EntityTypeGuid + ":102",
                "EntityKey(" + EntityTypeGuid + ", 103)",
                ModuleAGuid);

            Assert.True(selection.TrySelectEntries(null, new JObject { ["targets"] = identityTargets },
                allowAll: false, out List<SearchIndex.IndexEntry> withIdentity, out string error,
                includeChildren: true, allowIdentity: true));
            Assert.Null(error);
            Assert.Equal(
                new[] { "Procedure:SynthProcA", "Procedure:SynthProcB", "Transaction:SynthTrnA" },
                withIdentity.Select(e => e.Type + ":" + e.Name).ToArray());

            Assert.True(selection.TrySelectEntries(null, new JObject { ["targets"] = identityTargets },
                allowAll: false, out List<SearchIndex.IndexEntry> withoutIdentity, out error,
                includeChildren: true, allowIdentity: false));
            Assert.Null(error);
            Assert.Empty(withoutIdentity);
        }

        [Theory]
        [InlineData(true)]
        [InlineData(false)]
        public void IncludeChildren_expands_containers_by_name_and_by_path_and_skips_expansion_for_non_containers(bool withDerivedIndexes)
        {
            TextTreeSelectionService selection = BuildSelection(SampleEntries(), withDerivedIndexes);

            Assert.True(selection.TrySelectEntries("ModA", new JObject(), allowAll: false,
                out List<SearchIndex.IndexEntry> byBareContainer, out string error, includeChildren: true));
            Assert.Null(error);
            Assert.Equal(new[] { "SynthProcA", "SynthTrnA" }, byBareContainer.Select(e => e.Name).ToArray());

            Assert.True(selection.TrySelectEntries("ModA.SubFolder", new JObject(), allowAll: false,
                out List<SearchIndex.IndexEntry> byQualifiedContainer, out error, includeChildren: true));
            Assert.Null(error);
            Assert.Equal(new[] { "SynthProcA" }, byQualifiedContainer.Select(e => e.Name).ToArray());

            Assert.True(selection.TrySelectEntries("SynthProcB", new JObject(), allowAll: false,
                out List<SearchIndex.IndexEntry> nonContainer, out error, includeChildren: true));
            Assert.Null(error);
            Assert.Equal(new[] { "SynthProcB" }, nonContainer.Select(e => e.Name).ToArray());
        }

        [Theory]
        [InlineData(true)]
        [InlineData(false)]
        public void Ignore_filters_match_by_last_segment_guid_entity_key_and_wildcard(bool withDerivedIndexes)
        {
            TextTreeSelectionService selection = BuildSelection(SampleEntries(), withDerivedIndexes);

            Assert.True(selection.TrySelectEntries(null, new JObject
            {
                ["targets"] = new JArray("SynthProcA", "SynthProcB", "SynthTrnA"),
                ["ignore"] = new JArray("OutdatedModule.SynthProcA", ProcBGuid)
            }, allowAll: false, out List<SearchIndex.IndexEntry> remaining, out string error, allowIdentity: true));
            Assert.Null(error);
            Assert.Equal(new[] { "SynthTrnA" }, remaining.Select(e => e.Name).ToArray());

            Assert.True(selection.TrySelectEntries(null, new JObject
            {
                ["targets"] = new JArray("SynthProcA", "SynthTrnA"),
                ["ignore"] = new JArray("EntityKey(" + EntityTypeGuid + ", 103)")
            }, allowAll: false, out List<SearchIndex.IndexEntry> afterEntityKeyIgnore, out error, allowIdentity: false));
            Assert.Null(error);
            Assert.Equal(new[] { "SynthProcA" }, afterEntityKeyIgnore.Select(e => e.Name).ToArray());

            Assert.True(selection.TrySelectEntries(null, new JObject
            {
                ["targets"] = new JArray("SynthProcA", "SynthTrnA"),
                ["ignore"] = new JArray("*")
            }, allowAll: false, out List<SearchIndex.IndexEntry> ignoredAll, out error, allowIdentity: true));
            Assert.Null(error);
            Assert.Empty(ignoredAll);
        }

        [Theory]
        [InlineData(true)]
        [InlineData(false)]
        public void TryPrepareNativeExport_skips_sdk_fallback_when_target_is_indexed_even_if_filtered_out(bool withDerivedIndexes)
        {
            IndexCacheService cache = BuildCache(SampleEntries(), withDerivedIndexes);
            var sdkLookups = new List<string>();
            var service = new SdkTextTreeService(
                new TextTreeSelectionService(cache),
                new ObjectService(null, null),
                cache,
                (t, p, ty, g, ek, path) => new JObject { ["source"] = "code" }.ToString(),
                explicitTarget =>
                {
                    sdkLookups.Add(explicitTarget.Name);
                    return null;
                });
            string root = NewTempDirectory();
            try
            {
                JObject filteredOut = JObject.Parse(service.Execute("export_kb_to_text", null, new JObject
                {
                    ["outputPath"] = root,
                    ["mode"] = "all",
                    ["listOnly"] = true,
                    ["type"] = "Transaction",
                    ["targets"] = new JArray("SynthProcA")
                }, CancellationToken.None));

                Assert.Equal("NoObjectsMatched", (string)filteredOut["error"]?["code"]);
                Assert.Empty(sdkLookups);

                JObject withMissing = JObject.Parse(service.Execute("export_kb_to_text", null, new JObject
                {
                    ["outputPath"] = root,
                    ["mode"] = "all",
                    ["listOnly"] = true,
                    ["targets"] = new JArray("SynthProcA", "SynthMissingFromIndex")
                }, CancellationToken.None));

                Assert.Equal("ok", (string)withMissing["status"]);
                Assert.Equal(1, (int)withMissing["result"]!["planned"]!);
                Assert.Equal(new[] { "SynthMissingFromIndex" }, sdkLookups.ToArray());
            }
            finally
            {
                DeleteTree(root);
            }
        }

        [Theory]
        [InlineData("11111111-1111-1111-1111-111111111111:42", true)]
        [InlineData("11111111-1111-1111-1111-111111111111-42", true)]
        [InlineData("EntityKey(11111111-1111-1111-1111-111111111111, 42)", true)]
        [InlineData("  entitykey( 11111111-1111-1111-1111-111111111111 , 42 )  ", true)]
        [InlineData("EntityKey(11111111-1111-1111-1111-111111111111, -1)", false)]
        [InlineData("11111111-1111-1111-1111-111111111111:-1", false)]
        [InlineData("11111111-1111-1111-1111-111111111111--1", false)]
        [InlineData("prefix11111111-1111-1111-1111-111111111111-1", false)]
        [InlineData("EntityKey(11111111-1111-1111-1111-111111111111, 1", false)]
        [InlineData("11111111-1111-1111-1111-111111111111,1", false)]
        [InlineData("11111111-1111-1111-1111-111111111111:2147483648", false)]
        [InlineData("11111111-1111-1111-1111-111111111111:1suffix", false)]
        public void TryParseEntityKey_accepts_valid_formats_and_rejects_malformed_inputs(string raw, bool expected)
        {
            bool parsed = ObjectService.TryParseEntityKey(raw, out Guid typeGuid, out int id);
            Assert.Equal(expected, parsed);
            if (expected)
            {
                Assert.Equal(Guid.Parse("11111111-1111-1111-1111-111111111111"), typeGuid);
                Assert.Equal(42, id);
            }
        }

        [Fact]
        public void Large_index_selection_and_native_export_preparation_stay_sub_quadratic()
        {
            const int ObjectCount = 20000;
            const int TargetCount = 200;
            IndexCacheService cache = BuildLargeIndexedCache(ObjectCount, out List<SearchIndex.IndexEntry> allEntries);
            var selection = new TextTreeSelectionService(cache);
            var nameTargets = new JArray();
            var mixedTargets = new JArray();
            int step = allEntries.Count / TargetCount;
            for (int i = 0; i < TargetCount; i++)
            {
                SearchIndex.IndexEntry entry = allEntries[i * step];
                nameTargets.Add(i % 2 == 0 ? (JToken)entry.Name : new JObject { ["name"] = entry.Name, ["type"] = entry.Type });
                if (i % 4 == 0) mixedTargets.Add(entry.Name);
                else if (i % 4 == 1) mixedTargets.Add(entry.Guid);
                else if (i % 4 == 2) mixedTargets.Add("EntityKey(" + EntityTypeGuid + ", " + (i * step + 1) + ")");
                else mixedTargets.Add(entry.Type + ":" + entry.Name);
            }

            string root = NewTempDirectory();
            try
            {
                int sdkFallbackCount = 0;
                var sdkService = new SdkTextTreeService(
                    selection,
                    new ObjectService(null, null),
                    cache,
                    (t, p, ty, g, ek, path) => new JObject { ["source"] = "code" }.ToString(),
                    explicitTarget =>
                    {
                        sdkFallbackCount++;
                        return null;
                    });

                // Warmup JIT
                Assert.True(selection.TrySelectEntries(null, new JObject { ["targets"] = nameTargets },
                    allowAll: true, out List<SearchIndex.IndexEntry> warm, out _, includeChildren: true, allowIdentity: true));
                Assert.Equal(TargetCount, warm.Count);

                var swNames = Stopwatch.StartNew();
                List<SearchIndex.IndexEntry> selectedNames = null;
                for (int iter = 0; iter < 5; iter++)
                {
                    bool okNames = selection.TrySelectEntries(null, new JObject { ["targets"] = nameTargets },
                        allowAll: true, out selectedNames, out _, includeChildren: true, allowIdentity: true);
                    Assert.True(okNames);
                    Assert.Equal(TargetCount, selectedNames.Count);
                }
                swNames.Stop();
                Assert.True(swNames.ElapsedMilliseconds < 300,
                    $"5x TrySelectEntries (names, N={ObjectCount}, T={TargetCount}) took {swNames.ElapsedMilliseconds}ms; expected < 300ms (O(T) indexed lookup).");

                var swMixed = Stopwatch.StartNew();
                JObject planResponse = JObject.Parse(sdkService.Execute("export_kb_to_text", null, new JObject
                {
                    ["outputPath"] = root,
                    ["mode"] = "all",
                    ["listOnly"] = true,
                    ["targets"] = mixedTargets
                }, CancellationToken.None));
                swMixed.Stop();

                Assert.Equal("ok", (string)planResponse["status"]);
                Assert.Equal(TargetCount, (int)planResponse["result"]!["planned"]!);
                Assert.Equal(0, sdkFallbackCount);
                Assert.True(swMixed.ElapsedMilliseconds < 500,
                    $"TryPrepareNativeExport (mixed identity, N={ObjectCount}, T={TargetCount}) took {swMixed.ElapsedMilliseconds}ms; expected < 500ms (O(N + T)).");
            }
            finally
            {
                DeleteTree(root);
            }
        }

        private static List<SearchIndex.IndexEntry> SampleEntries()
        {
            return new List<SearchIndex.IndexEntry>
            {
                new SearchIndex.IndexEntry
                {
                    Type = "Module",
                    Name = "ModA",
                    Module = "ModA",
                    Path = "ModA",
                    Guid = ModuleAGuid,
                    EntityKey = EntityTypeGuid + "-10"
                },
                new SearchIndex.IndexEntry
                {
                    Type = "Folder",
                    Name = "SubFolder",
                    Module = "ModA",
                    Parent = "ModA",
                    ParentPath = "ModA",
                    ParentFolderPath = "Root Module/ModA",
                    Path = "ModA/SubFolder",
                    Guid = FolderAGuid,
                    EntityKey = EntityTypeGuid + "-11"
                },
                new SearchIndex.IndexEntry
                {
                    Type = "Procedure",
                    Name = "SynthProcA",
                    Module = "ModA",
                    Parent = "SubFolder",
                    ParentPath = "ModA/SubFolder",
                    ParentFolderPath = "Root Module/ModA/SubFolder",
                    Path = "ModA/SubFolder/SynthProcA",
                    Guid = ProcAGuid,
                    EntityKey = EntityTypeGuid + "-101"
                },
                new SearchIndex.IndexEntry
                {
                    Type = "Procedure",
                    Name = "SynthProcB",
                    Module = "ModB",
                    Parent = "ModB",
                    ParentPath = "ModB",
                    ParentFolderPath = "Root Module/ModB",
                    Path = "ModB/SynthProcB",
                    Guid = ProcBGuid,
                    EntityKey = EntityTypeGuid + "-102"
                },
                new SearchIndex.IndexEntry
                {
                    Type = "Transaction",
                    Name = "SynthTrnA",
                    Module = "ModA",
                    Parent = "ModA",
                    ParentPath = "ModA",
                    ParentFolderPath = "Root Module/ModA",
                    Path = "ModA/SynthTrnA",
                    Guid = TrnAGuid,
                    EntityKey = EntityTypeGuid + "-103"
                }
            };
        }

        private static IndexCacheService BuildCache(IEnumerable<SearchIndex.IndexEntry> entries, bool withDerivedIndexes)
        {
            var list = entries.ToList();
            var cache = new IndexCacheService();
            if (withDerivedIndexes) cache.AddOrUpdateBatch(list);
            else cache.LoadFromEntries(list);
            cache.MarkIndexComplete(list.Count);
            return cache;
        }

        private static TextTreeSelectionService BuildSelection(IEnumerable<SearchIndex.IndexEntry> entries, bool withDerivedIndexes)
        {
            return new TextTreeSelectionService(BuildCache(entries, withDerivedIndexes));
        }

        private static IndexCacheService BuildLargeIndexedCache(int count, out List<SearchIndex.IndexEntry> entries)
        {
            string[] types = { "Procedure", "Transaction", "WebPanel", "DataProvider", "SDT", "Domain" };
            entries = new List<SearchIndex.IndexEntry>(count);
            for (int i = 0; i < count; i++)
            {
                string mod = "Mod" + (i % 40);
                string folder = "Folder" + (i % 10);
                string type = types[i % types.Length];
                string name = "Obj_" + i.ToString("D5");
                string guid = new Guid(i + 1, 0x1234, 0x4abc, 0x80, 0x00, 0, 0, 0, 0, 0, 1).ToString("D");
                entries.Add(new SearchIndex.IndexEntry
                {
                    Name = name,
                    Type = type,
                    Module = mod,
                    Parent = folder,
                    ParentPath = mod + "/" + folder,
                    ParentFolderPath = "Root Module/" + mod + "/" + folder,
                    Path = mod + "/" + folder + "/" + name,
                    Guid = guid,
                    EntityKey = EntityTypeGuid + "-" + (i + 1)
                });
            }
            var cache = new IndexCacheService();
            cache.AddOrUpdateBatch(entries);
            cache.MarkIndexComplete(count);
            return cache;
        }

        private static string NewTempDirectory()
        {
            string path = Path.Combine(Path.GetTempPath(), "gxmcp-indexed-sel-" + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(path);
            return path;
        }

        private static void DeleteTree(string path)
        {
            try
            {
                if (Directory.Exists(path)) Directory.Delete(path, recursive: true);
            }
            catch (IOException)
            {
            }
        }
    }
}
