using System;
using System.IO;
using System.Linq;
using System.Collections.Generic;
using System.Diagnostics;
using System.Text.RegularExpressions;
using GxMcp.Worker.Models;
using GxMcp.Worker.Helpers;
using Newtonsoft.Json.Linq;

namespace GxMcp.Worker.Services
{
    public class SearchService
    {
        private readonly IndexCacheService _indexCacheService;
        private readonly ObjectService _objectService;
        private readonly VectorService _vectorService = new VectorService();
        private static readonly BoundedStringCache _queryCache = new BoundedStringCache(512, 32L * 1024 * 1024);
        internal static long ResponseCacheBytes => _queryCache.EstimatedBytes;
        internal bool LastSearchUsedFullScan { get; private set; }
        internal bool LastSearchUsedParallelScan { get; private set; }
        internal int LastSearchCandidateCount { get; private set; }
        private static DateTime _lastIndexTime = DateTime.MinValue;
        // The query cache must also be dropped when the object GRAPH changes. A write
        // (genexus_edit / genexus_io / pattern apply) goes through IndexCacheService.UpdateEntry,
        // which calls TouchGraph and bumps GraphRevision WITHOUT advancing LastUpdated —
        // LastUpdated only moves on a bulk walk (AddOrUpdateBatch / ReplaceAll). Clearing on
        // LastUpdated alone therefore left a pre-edit result in the cache for the life of its
        // LRU slot, and this cache has no TTL. ListService already keyed its own cache on both
        // counters; this mirrors that so a query cannot outlive the edit it describes.
        private static long _lastGraphRevision;

        // PERFORMANCE (perf-review): these hot-path patterns only vary by a fixed
        // filter name, so precompile once instead of compiling a fresh Regex per
        // query — ParseQuery runs 7 ExtractFilter calls per search and each used
        // to build a new Regex (plus the @quick strip and the bare-quoted name
        // match). RegexOptions.Compiled pays a one-time JIT and then runs native.
        private static readonly Regex QuickSuffixRegex = new Regex(@"\s*@quick\b", RegexOptions.IgnoreCase | RegexOptions.Compiled);
        private static readonly Regex BareQuotedNameRegex = new Regex("^\"(?<v>[^\"]+)\"$", RegexOptions.Compiled);

        // PERFORMANCE (perf-review): hoisted separator arrays. TryDirectLookup's
        // IndexOfAny and ParseQuery's Split used to allocate a fresh char[] on every
        // search query (these run before the query-cache lookup, so even cached
        // queries paid them).
        private static readonly char[] DirectLookupStopChars = { ' ', ':', '*', '@', '"', '?', '/' };
        private static readonly char[] SpaceSeparator = { ' ' };
        private static readonly IComparer<RankedResult> RelevanceComparer = Comparer<RankedResult>.Create(CompareRankedResults);
        private static readonly IComparer<RankedResult> LastUpdateComparer = Comparer<RankedResult>.Create(CompareRankedResultsByLastUpdate);

        public SearchService(IndexCacheService indexCacheService, ObjectService objectService = null)
        {
            _indexCacheService = indexCacheService;
            _objectService = objectService;
        }

        // Extracted from Search so the invalidation rule is testable without a live SDK
        // index. Returns true when the cache was actually dropped.
        internal static bool InvalidateQueryCacheIfStale(SearchIndex index)
        {
            if (index == null) return false;
            if (index.LastUpdated <= _lastIndexTime
                && index.GraphRevision == _lastGraphRevision)
            {
                return false;
            }

            _queryCache.Clear();
            _lastIndexTime = index.LastUpdated;
            _lastGraphRevision = index.GraphRevision;
            return true;
        }

        internal static void ResetQueryCacheForTest()
        {
            _queryCache.Clear();
            _lastIndexTime = DateTime.MinValue;
            _lastGraphRevision = 0;
        }

        public string Search(string query, string typeFilter = null, string domainFilter = null, int limit = 50, bool exactMatch = false,
            string sort = null, DateTime since = default(DateTime), DateTime modifiedBefore = default(DateTime), string cursor = null)
        {
            // PERFORMANCE (W-M3): instrument the search hot path so regressions surface in logs.
            // Threshold 50ms keeps noise low while catching any real degradation.
            var sw = Stopwatch.StartNew();
            try
            {
                // Fast-path: a literal name lookup that doesn't need the index. Cold-start
                // indexing on huge KBs takes minutes — agents asking for a known-name object
                // shouldn't block on it. Falls through to the normal index path if the
                // direct SDK lookup misses.
                var directHit = TryDirectLookup(query, typeFilter, exactMatch);
                if (directHit != null) return directHit;

                bool indexMissing = _indexCacheService.IsIndexMissing;
                bool scanning = _indexCacheService.IsScanning;
                if (indexMissing && !scanning)
                {
                    try { _indexCacheService.KbService?.BulkIndex(); } catch { }
                    scanning = _indexCacheService.IsScanning;
                }

                var index = _indexCacheService.GetIndex();
                bool indexEmpty = index == null || index.Objects.Count == 0;

                if (indexEmpty)
                {
                    // Distinguish a genuinely-empty KB (index built — the walk completed and
                    // found no model objects, e.g. a KB whose LocalDB model is missing) from a
                    // build still in progress. The former must return a plain zero-result
                    // response; the latter keeps the "warming" partial + BulkIndex kick below
                    // (which would otherwise loop forever on an empty KB).
                    var st = _indexCacheService.GetState();
                    bool indexBuilt = st != null
                        && (string.Equals(st.Status, "Ready", StringComparison.OrdinalIgnoreCase)
                            || string.Equals(st.Status, "LiteReady", StringComparison.OrdinalIgnoreCase)
                            || string.Equals(st.Status, "Enriching", StringComparison.OrdinalIgnoreCase));
                    if (indexBuilt)
                    {
                        return BuildEmptyKbResponse(limit);
                    }

                    // If we genuinely have nothing yet, return progress info — but DON'T pretend
                    // it's a "zero results" search. _meta.indexStatus = "warming" tells the agent
                    // to retry once indexing progresses, while still reporting the (zero) snapshot.
                    if (scanning)
                    {
                        return BuildPartialResponse(query, new object[0], 0, scanning: true);
                    }
                    try { _indexCacheService.KbService?.BulkIndex(); } catch { }
                    return BuildPartialResponse(query, new object[0], 0, scanning: true);
                }

                InvalidateQueryCacheIfStale(index);

                bool isQuick = !string.IsNullOrEmpty(query) && query.IndexOf("@quick", StringComparison.OrdinalIgnoreCase) >= 0;
                if (isQuick)
                {
                    query = QuickSuffixRegex.Replace(query, "").Trim();
                }

                // v2.6.8: temporal/sort/cursor controls participate in the cache key
                // so callers paging by cursor or filtering by date don't collide with
                // the cached relevance-sorted page.
                string cacheKey = string.Concat(
                    query ?? "", "|", typeFilter ?? "", "|", domainFilter ?? "", "|",
                    limit.ToString(), "|", isQuick ? "quick" : "full", "|", exactMatch ? "exact" : "fuzzy",
                    "|s=", sort ?? "", "|sn=", since.Ticks.ToString(), "|mb=", modifiedBefore.Ticks.ToString(),
                    "|cu=", cursor ?? "");
                if (_queryCache.TryGetValue(cacheKey, out var cached)) return cached;

                var criteria = ParseQuery(query);
                if (!string.IsNullOrEmpty(typeFilter)) criteria.TypeFilter = typeFilter;
                if (!string.IsNullOrEmpty(domainFilter)) criteria.DomainFilter = domainFilter;

                if (exactMatch && criteria.Terms.Count > 0)
                {
                    List<SearchIndex.IndexEntry> exactList = null;
                    if (!string.IsNullOrEmpty(criteria.TypeFilter) && index.Objects != null)
                    {
                        exactList = new List<SearchIndex.IndexEntry>();
                        foreach (var t in criteria.Terms)
                        {
                            string key = criteria.TypeFilter + ":" + t;
                            if (index.Objects.TryGetValue(key, out var directEntry) && directEntry != null)
                            {
                                exactList.Add(directEntry);
                            }
                        }
                    }

                    if (exactList == null || exactList.Count == 0)
                    {
                        var exactCandidates = criteria.Terms
                            .SelectMany(t => index.FindByName(t))
                            .Distinct();
                        if (!string.IsNullOrEmpty(criteria.TypeFilter))
                            exactCandidates = exactCandidates.Where(e => IsTypeMatch(e.Type, criteria.TypeFilter));
                        exactList = exactCandidates.ToList();
                    }
                    var exactResultsArr = new JArray();
                    foreach (var e in exactList)
                    {
                        exactResultsArr.Add(new JObject
                        {
                            ["guid"] = e.Guid,
                            ["name"] = e.Name,
                            ["type"] = e.Type,
                            ["description"] = e.Description,
                            ["parent"] = e.Parent,
                            ["module"] = e.Module,
                            ["path"] = e.Path,
                            ["parentPath"] = e.ParentPath,
                            ["dataType"] = e.DataType,
                            ["table"] = e.RootTable
                        });
                    }
                    var exactObj = new JObject
                    {
                        ["count"] = exactList.Count,
                        ["total"] = exactList.Count,
                        ["hasMore"] = false,
                        ["results"] = exactResultsArr
                    };
                    // v2.8.0: canonical pagination block
                    exactObj["pagination"] = new JObject
                    {
                        ["offset"]     = 0,
                        ["limit"]      = exactList.Count,
                        ["returned"]   = exactList.Count,
                        ["total"]      = exactList.Count,
                        ["hasMore"]    = false,
                        ["nextOffset"] = JValue.CreateNull()
                    };
                    if (exactList.Count > 0)
                    {
                        var top = exactList[0];
                        exactObj["_meta"] = new JObject
                        {
                            ["suggested_next"] = new JObject
                            {
                                ["tool"] = "genexus_read",
                                ["args"] = new JObject { ["name"] = top.Name, ["type"] = top.Type }
                            }
                        };
                    }
                    var exactJson = exactObj.ToString(Newtonsoft.Json.Formatting.None);
                    _queryCache.TryAdd(cacheKey, exactJson);
                    return exactJson;
                }

                IEnumerable<SearchIndex.IndexEntry> sourceSet = null;
                // Plan 002: true only when sourceSet ends up as the unfiltered
                // full-catalog scan (no parent/parentPath filter already narrowed it).
                bool sourceIsFullScan = false;
                bool parentFilteredByIndex = false;

                if (criteria.ParentPathFilter != null && index.ChildrenByParent != null)
                {
                    parentFilteredByIndex = true;
                    if (index.ChildrenByParent.TryGetValue(criteria.ParentPathFilter, out var children))
                    {
                        sourceSet = children;
                    }
                    else
                    {
                        sourceSet = Enumerable.Empty<SearchIndex.IndexEntry>();
                    }
                }
                else if (!string.IsNullOrEmpty(criteria.ParentFilter) && index.ChildrenByParent != null)
                {
                    parentFilteredByIndex = true;
                    sourceSet = index.FindChildrenByParentName(criteria.ParentFilter);
                }
                else
                {
                    sourceIsFullScan = true;
                }

                // PERFORMANCE: When no parent/path filter narrowed sourceSet and criteria.NameFilter is specified,
                // resolve candidate entries directly through index.FindByName instead of scanning all objects.
                if (sourceIsFullScan && !string.IsNullOrEmpty(criteria.NameFilter))
                {
                    sourceSet = index.FindByName(criteria.NameFilter);
                    sourceIsFullScan = false;
                }

                // PERFORMANCE: When no parent/path/name filter narrowed sourceSet and criteria.UsedByFilter
                // is specified, resolve referencing candidates directly via ReferencedByIndex + ByNameIndex
                // instead of scanning every object in the KB. Falls back to full-KB scan when
                // ReferencedByIndex has not been built (e.g. LoadFromEntries test fixtures).
                if (sourceIsFullScan && !string.IsNullOrEmpty(criteria.UsedByFilter))
                {
                    var usedByCandidates = index.FindReferencedBy(criteria.UsedByFilter);
                    if (usedByCandidates != null)
                    {
                        sourceSet = usedByCandidates;
                        sourceIsFullScan = false;
                    }
                }

                // Plan 002: when no parent/parentPath filter already narrowed sourceSet,
                // intersect the derived TypeIndex/DomainIndex buckets instead of scanning
                // every object. IsTypeMatch is alias-aware ("prc" contains-matches
                // "Procedure"), so resolve the filter to the concrete Type bucket(s) that
                // actually match before touching Objects; DomainFilter is an exact
                // case-insensitive match so its bucket key applies directly. The existing
                // TypeFilter/DomainFilter .Where() below still runs afterwards (cheap safety
                // net) — this only shrinks the candidate set that reaches it. Falls back to
                // the unchanged full scan when TypeIndex/DomainIndex haven't been built yet
                // (e.g. the LoadFromEntries test seam).
                if (sourceIsFullScan && index.TypeIndex != null && index.DomainIndex != null
                    && (!string.IsNullOrEmpty(criteria.TypeFilter) || !string.IsNullOrEmpty(criteria.DomainFilter)))
                {
                    bool hasTypeFilter = !string.IsNullOrEmpty(criteria.TypeFilter);
                    bool hasDomainFilter = !string.IsNullOrEmpty(criteria.DomainFilter);

                    if (hasTypeFilter && !hasDomainFilter)
                    {
                        List<HashSet<string>> matchedBuckets = null;
                        HashSet<string> singleBucket = null;
                        foreach (var kv in index.TypeIndex)
                        {
                            if (!IsTypeMatch(kv.Key, criteria.TypeFilter) || kv.Value == null) continue;
                            if (singleBucket == null && matchedBuckets == null)
                            {
                                singleBucket = kv.Value;
                            }
                            else
                            {
                                if (matchedBuckets == null)
                                    matchedBuckets = new List<HashSet<string>>(4) { singleBucket };
                                matchedBuckets.Add(kv.Value);
                            }
                        }

                        if (matchedBuckets == null && singleBucket != null)
                        {
                            var resolved = new List<SearchIndex.IndexEntry>();
                            lock (singleBucket)
                            {
                                if (resolved.Capacity < singleBucket.Count) resolved.Capacity = singleBucket.Count;
                                foreach (var k in singleBucket)
                                {
                                    if (index.Objects.TryGetValue(k, out var e) && e != null)
                                        resolved.Add(e);
                                }
                            }
                            sourceSet = resolved;
                        }
                        else if (matchedBuckets != null)
                        {
                            var candidateKeys = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                            for (int b = 0; b < matchedBuckets.Count; b++)
                            {
                                var bucket = matchedBuckets[b];
                                lock (bucket) { candidateKeys.UnionWith(bucket); }
                            }
                            var resolved = new List<SearchIndex.IndexEntry>(candidateKeys.Count);
                            foreach (var k in candidateKeys)
                            {
                                if (index.Objects.TryGetValue(k, out var e) && e != null)
                                    resolved.Add(e);
                            }
                            sourceSet = resolved;
                        }
                        else
                        {
                            sourceSet = Array.Empty<SearchIndex.IndexEntry>();
                        }
                        sourceIsFullScan = false;
                    }
                    else if (!hasTypeFilter && hasDomainFilter)
                    {
                        if (index.DomainIndex.TryGetValue(criteria.DomainFilter, out var domainBucket) && domainBucket != null)
                        {
                            var resolved = new List<SearchIndex.IndexEntry>();
                            lock (domainBucket)
                            {
                                if (resolved.Capacity < domainBucket.Count) resolved.Capacity = domainBucket.Count;
                                foreach (var k in domainBucket)
                                {
                                    if (index.Objects.TryGetValue(k, out var e) && e != null)
                                        resolved.Add(e);
                                }
                            }
                            sourceSet = resolved;
                        }
                        else
                        {
                            sourceSet = Array.Empty<SearchIndex.IndexEntry>();
                        }
                        sourceIsFullScan = false;
                    }
                    else
                    {
                        var candidateKeys = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                        foreach (var kv in index.TypeIndex)
                        {
                            if (!IsTypeMatch(kv.Key, criteria.TypeFilter) || kv.Value == null) continue;
                            lock (kv.Value) { candidateKeys.UnionWith(kv.Value); }
                        }

                        if (index.DomainIndex.TryGetValue(criteria.DomainFilter, out var domainBucket) && domainBucket != null)
                        {
                            var resolved = new List<SearchIndex.IndexEntry>();
                            lock (domainBucket)
                            {
                                foreach (var k in domainBucket)
                                {
                                    if (candidateKeys.Contains(k) && index.Objects.TryGetValue(k, out var e) && e != null)
                                        resolved.Add(e);
                                }
                            }
                            sourceSet = resolved;
                        }
                        else
                        {
                            sourceSet = Array.Empty<SearchIndex.IndexEntry>();
                        }
                        sourceIsFullScan = false;
                    }
                }

                if (sourceIsFullScan)
                {
                    sourceSet = index.EnumerateObjects();
                }

                // PERFORMANCE (W-M4): cap PLINQ parallelism so large KBs (50k+ objects) on
                // 16+ core machines don't spawn one task per core and pressure the GC.
                int dop = Math.Min(4, Math.Max(1, Environment.ProcessorCount));
                // PERFORMANCE (perf-review): PLINQ's partition/merge overhead dominates for
                // small candidate sets — a TypeIndex/DomainIndex-filtered query often lands
                // well under a few thousand candidates. Stay on sequential LINQ below the
                // threshold and only parallelize genuinely large scans.
                //
                // Calibrated by SearchRankParallelismBenchmark (DOP=4, faithful ranker work
                // incl. 128-dim cosine, dev hardware): PLINQ is 1.17-1.46x SLOWER for
                // 64..2048 candidates (allocating up to 2.2x more), breaking even only
                // around 4096. Threshold 2048 keeps the common filtered range sequential
                // and only engages PLINQ where it is at worst neutral.
                const int ParallelScanThreshold = 2048;
                int knownSourceCount = sourceIsFullScan
                    ? index.Objects.Count
                    : (sourceSet is ICollection<SearchIndex.IndexEntry> sourceCol ? sourceCol.Count : -1);
                bool parallelize = knownSourceCount < 0 || knownSourceCount >= ParallelScanThreshold;
                LastSearchUsedFullScan = sourceIsFullScan;
                LastSearchUsedParallelScan = parallelize;
                LastSearchCandidateCount = knownSourceCount;
                IEnumerable<SearchIndex.IndexEntry> queryResults = parallelize
                    ? sourceSet.AsParallel().WithDegreeOfParallelism(dop)
                    : sourceSet;

                // name:"X" demands exact-name match. Hard filter so the ranker never
                // sees substring / vector candidates — those were poisoning results
                // when an agent passed a long unique identifier.
                if (!string.IsNullOrEmpty(criteria.NameFilter))
                    queryResults = queryResults.Where(e => string.Equals(e.Name, criteria.NameFilter, StringComparison.OrdinalIgnoreCase));

                if (!string.IsNullOrEmpty(criteria.TypeFilter))
                    queryResults = queryResults.Where(e => IsTypeMatch(e.Type, criteria.TypeFilter));
                
                if (!string.IsNullOrEmpty(criteria.DomainFilter))
                    queryResults = queryResults.Where(e => string.Equals(e.BusinessDomain, criteria.DomainFilter, StringComparison.OrdinalIgnoreCase));

                if (!string.IsNullOrEmpty(criteria.DescriptionFilter))
                    queryResults = queryResults.Where(IndexEntryFilterBuilder.DescriptionContains(criteria.DescriptionFilter));

                if (!string.IsNullOrEmpty(criteria.MetadataFilter))
                    queryResults = queryResults.Where(e => 
                        (e.ParmRule ?? "").IndexOf(criteria.MetadataFilter, StringComparison.OrdinalIgnoreCase) >= 0 ||
                        (e.DataType ?? "").IndexOf(criteria.MetadataFilter, StringComparison.OrdinalIgnoreCase) >= 0 ||
                        (e.RootTable ?? "").IndexOf(criteria.MetadataFilter, StringComparison.OrdinalIgnoreCase) >= 0
                    );

                if (criteria.ParentPathFilter != null && !parentFilteredByIndex)
                    queryResults = queryResults.Where(e => string.Equals(e.ParentPath ?? string.Empty, criteria.ParentPathFilter, StringComparison.OrdinalIgnoreCase));

                if (!string.IsNullOrEmpty(criteria.ParentFilter) && !parentFilteredByIndex)
                    queryResults = queryResults.Where(e => string.Equals(e.Parent, criteria.ParentFilter, StringComparison.OrdinalIgnoreCase));

                // v2.6.8: temporal bounds. Same semantics as list_objects — Since
                // inclusive, ModifiedBefore exclusive. Applied before ranking so
                // the score budget doesn't get spent on out-of-window items.
                if (since > DateTime.MinValue)
                    queryResults = queryResults.Where(IndexEntryFilterBuilder.SinceInclusive(since));
                if (modifiedBefore > DateTime.MinValue)
                    queryResults = queryResults.Where(IndexEntryFilterBuilder.ModifiedBeforeExclusive(modifiedBefore));

                if (!string.IsNullOrEmpty(criteria.UsedByFilter))
                {
                    // Build the set of objects that reference the target via the inverted CalledBy index.
                    // Multiple entries can share a name across types (e.g. Attribute:X and Domain:X), so collect all.
                    var consumerNames = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                    var candidates = index.FindByName(criteria.UsedByFilter);
                    foreach (var t in candidates)
                    {
                        var calledBy = t?.CalledByOrNull;
                        if (calledBy == null) continue;
                        lock (calledBy)
                        {
                            foreach (var c in calledBy)
                            {
                                if (!string.IsNullOrEmpty(c)) consumerNames.Add(c);
                            }
                        }
                    }

                    queryResults = queryResults.Where(e =>
                        consumerNames.Contains(e.Name) ||
                        (e.RootTable != null && string.Equals(e.RootTable, criteria.UsedByFilter, StringComparison.OrdinalIgnoreCase)) ||
                        (e.CallsOrNull != null && e.CallsOrNull.Exists(c => string.Equals(c, criteria.UsedByFilter, StringComparison.OrdinalIgnoreCase))) ||
                        (e.TablesOrNull != null && e.TablesOrNull.Exists(t => string.Equals(t, criteria.UsedByFilter, StringComparison.OrdinalIgnoreCase)))
                    );
                }

                bool hasTerms = criteria.Terms.Count > 0;
                string[] termsArray = hasTerms ? criteria.Terms.ToArray() : Array.Empty<string>();
                bool[] termIsAscii = hasTerms ? new bool[termsArray.Length] : Array.Empty<bool>();
                bool isTableFilter = string.Equals(criteria.TypeFilter, "Table", StringComparison.OrdinalIgnoreCase);
                bool[] termLooksLikeAttr = (hasTerms && isTableFilter) ? new bool[termsArray.Length] : Array.Empty<bool>();
                for (int i = 0; i < termsArray.Length; i++)
                {
                    termIsAscii[i] = IndexEntryFilterBuilder.TryPrepareLowerAscii(termsArray[i], out termsArray[i]);
                    if (isTableFilter)
                        termLooksLikeAttr[i] = _indexCacheService.LooksLikeAttributeName(termsArray[i]);
                }

                bool hasTypeFilterForNoise = !string.IsNullOrEmpty(criteria.TypeFilter);
                bool allowFolderNoise = hasTypeFilterForNoise && IsTypeMatch("Folder", criteria.TypeFilter);
                bool allowModuleNoise = hasTypeFilterForNoise && IsTypeMatch("Module", criteria.TypeFilter);
                bool allowIndexNoise = hasTypeFilterForNoise && IsTypeMatch("Index", criteria.TypeFilter);

                float[] queryEmbedding = null;
                if (!isQuick && hasTerms)
                {
                    queryEmbedding = _vectorService.ComputeEmbedding(query);
                }

                var rankedStream = queryResults
                    .Select(entry =>
                    {
                        int score = 0;
                        float vectorScore = 0;

                        if (hasTerms)
                        {
                            // SHORT-CIRCUIT: structural noise types should never surface unless
                            // the caller explicitly asked for them via typeFilter. Checking this
                            // before semantic scoring avoids wasted work on Folder/Module/Index.
                            string entryType = entry.Type;
                            if ((entryType == "Folder" && !allowFolderNoise)
                                || (entryType == "Module" && !allowModuleNoise)
                                || (entryType == "Index" && !allowIndexNoise))
                            {
                                return new RankedResult(null, -1, 0);
                            }

                            score = CalculateSemanticScore(entry, termsArray, termIsAscii, isTableFilter, termLooksLikeAttr);

                            if (!isQuick && entry.Embedding != null && queryEmbedding != null)
                            {
                                vectorScore = _vectorService.CosineSimilarity(queryEmbedding, entry.Embedding);
                            }
                            if (!isQuick && score <= 0 && vectorScore < 0.45f)
                                return new RankedResult(null, -1, 0);
                        }
                        else
                        {
                            score = (entry.Type == "Folder" || entry.Type == "Module") ? 1000 : 1; // Default browsing order
                        }

                        int finalScore = score + (int)(vectorScore * 1000);
                        return new RankedResult(entry, finalScore, vectorScore);
                    })
                    .Where(r => r.Score > 0);

                // v2.6.8: sort selector. "lastUpdate" bypasses relevance ranking and
                // returns newest-first — the agent explicitly opted out of score
                // ordering in favor of recency.
                bool sortByLastUpdate = !string.IsNullOrEmpty(sort) &&
                    string.Equals(sort, "lastUpdate", StringComparison.OrdinalIgnoreCase);
                var comparer = sortByLastUpdate ? LastUpdateComparer : RelevanceComparer;

                int total;
                int startIndex = 0;
                List<RankedResult> rankedAll;
                // PERFORMANCE: For bounded pages without a cursor (default limit=50),
                // select Top-K in O(N log K) via bounded heap instead of materializing
                // and sorting all N RankedResult entries in O(N log N).
                if (string.IsNullOrEmpty(cursor) && limit > 0 && limit <= 200)
                {
                    rankedAll = TopKHelper.SelectTopK(rankedStream, limit, comparer, out total);
                }
                else
                {
                    rankedAll = rankedStream.ToList();
                    rankedAll.Sort(comparer);
                    total = rankedAll.Count;

                    // v2.6.8: stable cursor (only honored with sort=lastUpdate, same as list_objects).
                    if (sortByLastUpdate && !string.IsNullOrEmpty(cursor))
                    {
                        var decoded = ListService.DecodeCursor(cursor);
                        if (decoded.HasValue)
                        {
                            var (cursorTs, cursorName, cursorGuid) = decoded.Value;
                            // v2.6.8 (review C1): predicate mirrors the sort tuple
                            // (LastUpdate desc, Name asc, Guid asc) — see ListService
                            // for the rationale.
                            int resumeAt = rankedAll.FindIndex(r =>
                            {
                                if (r.Entry.LastUpdate < cursorTs) return true;
                                if (r.Entry.LastUpdate != cursorTs) return false;
                                int byName = string.Compare(r.Entry.Name ?? string.Empty, cursorName ?? string.Empty, StringComparison.OrdinalIgnoreCase);
                                if (byName > 0) return true;
                                if (byName < 0) return false;
                                return string.Compare(r.Entry.Guid ?? string.Empty, cursorGuid ?? string.Empty, StringComparison.OrdinalIgnoreCase) > 0;
                            });
                            if (resumeAt >= 0) startIndex = resumeAt;
                            else startIndex = total;
                        }
                    }
                }

                var effectiveLimit = limit <= 0 ? total : limit;
                int endIndex = Math.Min(total, (int)Math.Min((long)total, (long)startIndex + effectiveLimit));
                int returnedCount = Math.Max(0, endIndex - startIndex);
                bool hasMore = (startIndex + returnedCount) < total;

                JObject responseObj;
                // v2.6.8: stringify lastUpdate once per row; null when unknown so the
                // gateway projector can detect "no lifecycle data" cleanly.
                string FormatLu(SearchIndex.IndexEntry e) =>
                    e.LastUpdate > DateTime.MinValue ? e.LastUpdate.ToUniversalTime().ToString("o") : null;

                var resultsArr = new JArray();
                if (isQuick)
                {
                    for (int i = startIndex; i < endIndex; i++)
                    {
                        var e = rankedAll[i].Entry;
                        resultsArr.Add(new JObject
                        {
                            ["guid"] = e.Guid,
                            ["name"] = e.Name,
                            ["type"] = e.Type,
                            ["parent"] = e.Parent,
                            ["module"] = e.Module,
                            ["path"] = e.Path,
                            ["parentPath"] = e.ParentPath,
                            ["lastUpdate"] = FormatLu(e)
                        });
                    }
                }
                else
                {
                    for (int i = startIndex; i < endIndex; i++)
                    {
                        var r = rankedAll[i];
                        var e = r.Entry;
                        resultsArr.Add(new JObject
                        {
                            ["guid"] = e.Guid,
                            ["name"] = e.Name,
                            ["type"] = e.Type,
                            ["description"] = e.Description,
                            ["parm"] = e.ParmRule,
                            ["snippet"] = e.SourceSnippet,
                            ["parent"] = e.Parent,
                            ["module"] = e.Module,
                            ["path"] = e.Path,
                            ["parentPath"] = e.ParentPath,
                            ["dataType"] = e.DataType,
                            ["length"] = e.Length,
                            ["decimals"] = e.Decimals,
                            ["table"] = e.RootTable,
                            ["similarity"] = r.VectorSimilarity,
                            ["lastUpdate"] = FormatLu(e)
                        });
                    }
                }

                responseObj = new JObject
                {
                    ["count"] = returnedCount,
                    ["total"] = total,
                    ["hasMore"] = hasMore,
                    ["results"] = resultsArr
                };

                // v2.6.8: nextCursor for stable temporal paging. Mirrors list_objects.
                if (sortByLastUpdate && hasMore && returnedCount > 0 && endIndex > 0)
                {
                    var last = rankedAll[endIndex - 1].Entry;
                    if (last != null)
                    {
                        var token = ListService.EncodeCursor(last.LastUpdate, last.Name, last.Guid);
                        if (!string.IsNullOrEmpty(token)) responseObj["nextCursor"] = token;
                    }
                }

                // v2.8.0: canonical pagination block
                responseObj["pagination"] = new JObject
                {
                    ["offset"]     = startIndex,
                    ["limit"]      = effectiveLimit,
                    ["returned"]   = returnedCount,
                    ["total"]      = total,
                    ["hasMore"]    = hasMore,
                    ["nextOffset"] = hasMore ? (JToken)(int)(startIndex + returnedCount) : JValue.CreateNull()
                };

                // Only surface a "suggested_next" when the top result is a confident
                // name match (exact >= 10000, prefix >= 1000). Substring/vector-only
                // hits had been driving agents to wrong objects (e.g. literal
                // "Country" suggesting "QueryViewerCountry"). Always emit a
                // match_quality so the caller can decide.
                var meta = (responseObj["_meta"] as JObject) ?? new JObject();
                string matchQuality = "none";
                if (returnedCount > 0 && startIndex < total)
                {
                    var topResult = rankedAll[startIndex];
                    int topScore = topResult.Score;
                    string topName = topResult.Entry?.Name ?? "";
                    bool topIsExact = criteria.Terms.Any(t => string.Equals(topName, t, StringComparison.OrdinalIgnoreCase));
                    bool topIsPrefix = !topIsExact && criteria.Terms.Any(t => topName.StartsWith(t, StringComparison.OrdinalIgnoreCase));
                    if (topIsExact) matchQuality = "exact";
                    else if (topIsPrefix) matchQuality = "prefix";
                    else if (topScore >= 500) matchQuality = "substring";
                    else matchQuality = "vector";

                    meta["match_quality"] = matchQuality;
                    if (matchQuality == "exact" || matchQuality == "prefix")
                    {
                        var suggestion = BuildSuggestedNext(topResult.Entry);
                        if (suggestion != null) meta["suggested_next"] = suggestion;
                    }
                }
                else
                {
                    meta["match_quality"] = matchQuality;
                }
                responseObj["_meta"] = meta;

                // issue #25 follow-up (P0): usedby (reads CalledBy/Calls) and semantic
                // ranking (reads Embedding) depend on ENRICHMENT, which lazily lags the
                // "Ready" state. IsScanning is false in that window, so without this an
                // empty usedby set / degraded semantic recall looks authoritative. Flag
                // it so a zero/short result isn't read as "nothing uses X".
                bool enrichmentSensitive = !string.IsNullOrEmpty(criteria.UsedByFilter)
                    || (!isQuick && criteria.Terms.Count > 0);
                if (enrichmentSensitive && !_indexCacheService.IsScanning && _indexCacheService.HasPendingEnrichment())
                {
                    meta["enrichmentPending"] = true;
                    meta["enrichmentHint"] = "The index is still enriching (cross-reference edges / semantic vectors are incomplete). A zero or short result here may be an artifact of pending enrichment, not the truth — re-run once whoami reports enrichment complete before concluding nothing matches.";
                    responseObj["_meta"] = meta;
                }

                if (_indexCacheService.IsScanning)
                {
                    AnnotatePartial(responseObj);
                }

                string json = responseObj.ToString(Newtonsoft.Json.Formatting.None);
                if (!_indexCacheService.IsScanning) _queryCache.TryAdd(cacheKey, json);

                return json;
            }
            catch (Exception ex) { return "{\"status\":\"Error\",\"message\": \"" + CommandDispatcher.EscapeJsonString(ex.Message) + "\"}"; }
            finally
            {
                sw.Stop();
                if (sw.ElapsedMilliseconds > 50)
                {
                    Logger.Info($"[SEARCH-SLOW] {sw.ElapsedMilliseconds}ms query='{query}' type='{typeFilter}' limit={limit} exact={exactMatch}");
                }
            }
        }

        // Returns a serialized result if the query looks like a literal object name
        // and an SDK direct lookup succeeded. Returns null to fall through to the
        // normal index-based path.
        private string TryDirectLookup(string query, string typeFilter, bool exactMatch)
        {
            if (_objectService == null) return null;
            // STA guard: search runs on the thread-pool (MTA) because it's marked
            // thread-safe in CommandDispatcher.IsThreadSafe, but FindObject touches
            // the COM-flavoured SDK — same class of native AV documented for
            // SearchSource. Losing the exact-match boost off-STA is acceptable;
            // crashing the worker is not. Fall through to the in-memory index path.
            if (System.Threading.Thread.CurrentThread.GetApartmentState() != System.Threading.ApartmentState.STA) return null;
            if (string.IsNullOrWhiteSpace(query)) return null;

            string trimmed = query.Trim();
            // Skip if the query carries filter syntax, wildcards, or multi-term semantics.
            if (trimmed.IndexOfAny(DirectLookupStopChars) >= 0) return null;
            // Object names are typically reasonable identifiers.
            if (trimmed.Length > 80) return null;

            try
            {
                var obj = _objectService.FindObject(trimmed, typeFilter);
                if (obj == null) return null;

                string typeName = null;
                try { typeName = obj.TypeDescriptor?.Name; } catch { }
                string guid = null;
                try { guid = obj.Guid.ToString(); } catch { }

                var single = new JObject
                {
                    ["guid"] = guid,
                    ["name"] = obj.Name,
                    ["type"] = typeName
                };

                var responseObj = new JObject
                {
                    ["count"] = 1,
                    ["total"] = 1,
                    ["hasMore"] = false,
                    ["results"] = new JArray(single),
                    // v2.8.0: canonical pagination block
                    ["pagination"] = new JObject
                    {
                        ["offset"]     = 0,
                        ["limit"]      = 1,
                        ["returned"]   = 1,
                        ["total"]      = 1,
                        ["hasMore"]    = false,
                        ["nextOffset"] = JValue.CreateNull()
                    },
                    ["_meta"] = new JObject
                    {
                        ["direct_lookup"] = true,
                        // Direct lookup means the SDK returned an exact name match —
                        // surface match_quality so the envelope is consistent with the
                        // index path (callers can branch on this field uniformly).
                        ["match_quality"] = "exact",
                        ["suggested_next"] = BuildSuggestedReadFor(obj.Name, typeName)
                    }
                };

                // Annotate partial whenever the background bulk index hasn't finished —
                // even on a direct-lookup success — so the agent knows that a re-query
                // (e.g. broader search by attribute) may yield more results once the
                // index is warm. Probe#1 observed cold-state queries silently omitting
                // this flag.
                if (_indexCacheService.IsScanning || _indexCacheService.IsIndexMissing)
                    AnnotatePartial(responseObj);

                return responseObj.ToString(Newtonsoft.Json.Formatting.None);
            }
            catch (Exception ex)
            {
                Logger.Debug("Direct lookup failed (" + trimmed + "): " + ex.Message);
                return null;
            }
        }

        // Build a plain zero-result payload for a built-and-empty index (the KB genuinely
        // has no model objects). Mirrors the canonical search response shape so callers can
        // branch uniformly; _meta.empty_reason = "kb_has_no_objects" makes it unambiguous
        // versus the "warming" partial responses (and stops the redundant BulkIndex kick).
        private string BuildEmptyKbResponse(int limit)
        {
            var resp = new JObject
            {
                ["count"] = 0,
                ["total"] = 0,
                ["hasMore"] = false,
                ["results"] = new JArray(),
                ["pagination"] = new JObject
                {
                    ["offset"]     = 0,
                    ["limit"]      = limit,
                    ["returned"]   = 0,
                    ["total"]      = 0,
                    ["hasMore"]    = false,
                    ["nextOffset"] = JValue.CreateNull()
                },
                ["_meta"] = new JObject
                {
                    ["empty_reason"] = "kb_has_no_objects",
                    ["emptyHint"] = "This KB's model reports no objects (empty KB — e.g. a missing LocalDB model). Create objects with genexus_create or open a different KB; re-running lifecycle action=index cannot populate it."
                }
            };
            return resp.ToString(Newtonsoft.Json.Formatting.None);
        }

        // Build a zero/partial-result payload that signals indexing is still running,
        // so agents know to retry and clients can render a progress hint.
        private string BuildPartialResponse(string query, object[] results, int total, bool scanning)
        {
            int returned = results?.Length ?? 0;
            var resp = new JObject
            {
                ["count"] = returned,
                ["total"] = total,
                ["hasMore"] = false,
                ["results"] = results == null ? new JArray() : JArray.FromObject(results),
                // v2.8.0: canonical pagination block
                ["pagination"] = new JObject
                {
                    ["offset"]     = 0,
                    ["limit"]      = returned,
                    ["returned"]   = returned,
                    ["total"]      = total,
                    ["hasMore"]    = false,
                    ["nextOffset"] = JValue.CreateNull()
                }
            };
            AnnotatePartial(resp);
            if (!scanning) resp["_meta"]["indexStatus"] = "empty";
            return resp.ToString(Newtonsoft.Json.Formatting.None);
        }

        private void AnnotatePartial(JObject responseObj)
        {
            var meta = responseObj["_meta"] as JObject ?? new JObject();
            int processed = _indexCacheService.KbService?.IndexProcessed ?? 0;
            int total = _indexCacheService.KbService?.IndexTotal ?? 0;
            int pct = total > 0 ? (int)Math.Round(100.0 * processed / total) : 0;

            meta["partial"] = true;
            meta["indexStatus"] = "scanning";
            meta["indexed_count"] = processed;
            meta["index_total_estimated"] = total;
            meta["indexed_pct"] = pct;
            meta["progress_token"] = "genexus-mcp-bulk-index";
            var state = _indexCacheService.GetState();
            if (string.Equals(state?.Status, "Cold", StringComparison.OrdinalIgnoreCase))
                meta["indexState"] = "cold";
            bool recoverable = state?.Recoverable == true
                || (string.Equals(state?.Status, "Cold", StringComparison.OrdinalIgnoreCase)
                    && string.Equals(state?.OperationState, "Idle", StringComparison.OrdinalIgnoreCase));
            meta["operationId"] = state?.OperationId != null ? (JToken)state.OperationId : JValue.CreateNull();
            meta["operationState"] = state?.OperationState ?? "Unknown";
            meta["workerAlive"] = state?.WorkerAlive ?? false;
            meta["recoverable"] = recoverable;
            meta["retry_hint"] = recoverable
                ? "The index worker is stalled or unavailable. Recover with genexus_lifecycle action=index force=true, then retry query."
                : "Indexing in background. Wait with genexus_lifecycle action=status wait=30 freshness=current, then re-run query; an empty snapshot does not establish that the object does not exist.";
            if (recoverable)
                meta["retry_hint"] += " Check progress with genexus_lifecycle action=status wait=30 freshness=current; an empty snapshot does not establish that the object does not exist.";
            responseObj["_meta"] = meta;
        }

        private static JObject BuildSuggestedNext(SearchIndex.IndexEntry top)
        {
            if (top == null) return null;
            return BuildSuggestedReadFor(top.Name, top.Type);
        }

        private static JObject BuildSuggestedNext(List<RankedResult> results)
        {
            if (results == null || results.Count == 0) return null;
            return BuildSuggestedNext(results[0].Entry);
        }

        public static JObject BuildSuggestedReadFor(string name, string type)
        {
            if (string.IsNullOrEmpty(name)) return null;
            return new JObject
            {
                ["tool"] = "genexus_read",
                ["args"] = new JObject { ["name"] = name, ["type"] = type }
            };
        }

        private static bool ContainsIgnoreCase(List<string> list, string term)
        {
            if (list == null || list.Count == 0) return false;
            int termLen = term.Length;
            for (int i = 0; i < list.Count; i++)
            {
                var s = list[i];
                if (s != null && s.Length == termLen && string.Equals(s, term, StringComparison.OrdinalIgnoreCase)) return true;
            }
            return false;
        }

        private int CalculateSemanticScore(
            SearchIndex.IndexEntry entry,
            string[] terms,
            bool[] termIsAscii,
            bool isTableFilter,
            bool[] termLooksLikeAttr)
        {
            int score = 0;
            string name = entry.Name ?? "";
            string desc = entry.Description ?? "";
            int nameLen = name.Length;
            int descLen = desc.Length;
            bool isTableType = isTableFilter && string.Equals(entry.Type, "Table", StringComparison.OrdinalIgnoreCase);
            var keywords = entry.KeywordsOrNull;
            var tags = entry.TagsOrNull;
            var tables = entry.TablesOrNull;
            var calls = entry.CallsOrNull;

            for (int i = 0; i < terms.Length; i++)
            {
                string term = terms[i];
                bool ascii = termIsAscii[i];
                int termLen = term.Length;
                if (nameLen == termLen)
                {
                    if (IndexEntryFilterBuilder.StartsWithIgnoreCaseFast(name, term, ascii)) score += 10000;
                }
                else if (nameLen > termLen)
                {
                    if (IndexEntryFilterBuilder.StartsWithIgnoreCaseFast(name, term, ascii)) score += 1000;
                    else if (IndexEntryFilterBuilder.ContainsIgnoreCaseFast(name, 1, term, ascii)) score += 500;
                }

                if (descLen >= termLen && IndexEntryFilterBuilder.ContainsIgnoreCaseFast(desc, 0, term, ascii)) score += 300;

                if (keywords != null && ContainsIgnoreCase(keywords, term)) score += 800;
                if (tags != null && ContainsIgnoreCase(tags, term)) score += 800;

                if (tables != null && ContainsIgnoreCase(tables, term))
                {
                    bool boostForAttributeMember = isTableType && termLooksLikeAttr[i];
                    score += boostForAttributeMember ? 5000 : 400;
                }
                if (calls != null && ContainsIgnoreCase(calls, term)) score += 400;
            }
            return score;
        }

        // Plan 006: alias/synonym-aware type match, factored into the shared
        // IndexEntryFilterBuilder (see that file for why ListService keeps its own
        // exact-match instead of calling this).
        private static bool IsTypeMatch(string type, string query) => IndexEntryFilterBuilder.IsTypeMatchAliasAware(type, query);

        private SearchCriteria ParseQuery(string query)
        {
            var c = new SearchCriteria();
            if (string.IsNullOrEmpty(query)) return c;

            var parsed = QueryGrammar.Parse(query);
            c.DescriptionFilter = parsed.DescriptionFilter;
            c.MetadataFilter = parsed.MetadataFilter;
            c.UsedByFilter = parsed.UsedByFilter;
            c.ParentPathFilter = parsed.ParentPathFilter;
            c.ParentFilter = parsed.ParentFilter;
            c.TypeFilter = parsed.TypeFilter;
            c.NameFilter = parsed.NameFilter;

            if (string.IsNullOrEmpty(c.NameFilter))
            {
                var bareQuoted = BareQuotedNameRegex.Match(query.Trim());
                if (bareQuoted.Success)
                {
                    c.NameFilter = bareQuoted.Groups["v"].Value;
                }
            }

            foreach (var part in parsed.FreeTerms)
            {
                if (part == "*") continue;
                c.Terms.Add(part.ToLowerInvariant());
            }
            return c;
        }

        internal readonly struct RankedResult
        {
            public SearchIndex.IndexEntry Entry { get; }
            public int Score { get; }
            public float VectorSimilarity { get; }

            public RankedResult(SearchIndex.IndexEntry entry, int score, float vectorSimilarity)
            {
                Entry = entry;
                Score = score;
                VectorSimilarity = vectorSimilarity;
            }
        }

        internal static int CompareRankedResults(RankedResult a, RankedResult b)
        {
            int scoreComp = b.Score.CompareTo(a.Score);
            if (scoreComp != 0) return scoreComp;

            string nameA = a.Entry != null ? a.Entry.Name : string.Empty;
            string nameB = b.Entry != null ? b.Entry.Name : string.Empty;
            return string.Compare(nameA ?? string.Empty, nameB ?? string.Empty, StringComparison.Ordinal);
        }

        internal static int CompareRankedResultsByLastUpdate(RankedResult a, RankedResult b)
        {
            if (a.Entry == null && b.Entry == null) return 0;
            if (a.Entry == null) return 1;
            if (b.Entry == null) return -1;

            int dateComp = b.Entry.LastUpdate.CompareTo(a.Entry.LastUpdate);
            if (dateComp != 0) return dateComp;

            int nameComp = string.Compare(a.Entry.Name ?? string.Empty, b.Entry.Name ?? string.Empty, StringComparison.OrdinalIgnoreCase);
            if (nameComp != 0) return nameComp;

            return string.Compare(a.Entry.Guid ?? string.Empty, b.Entry.Guid ?? string.Empty, StringComparison.OrdinalIgnoreCase);
        }
        private class SearchCriteria {
            public string TypeFilter { get; set; } public string ParentFilter { get; set; } public string ParentPathFilter { get; set; }
            public string UsedByFilter { get; set; } public string DomainFilter { get; set; }
            public string DescriptionFilter { get; set; } public string MetadataFilter { get; set; }
            public string NameFilter { get; set; }
            public HashSet<string> Terms { get; set; } = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        }
    }
}
