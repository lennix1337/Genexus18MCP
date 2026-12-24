using System;
using System.Collections.Generic;
using System.Linq;
using GxMcp.Worker.Models;
using Newtonsoft.Json.Linq;

namespace GxMcp.Worker.Services
{
    internal sealed class TextTreeSelectionService
    {
        private readonly IndexCacheService _indexCacheService;

        internal TextTreeSelectionService(IndexCacheService indexCacheService)
        {
            _indexCacheService = indexCacheService;
        }

        // allowIdentity is true only for the native export: a GUID or EntityKey selects an object there. The delete and
        // the legacy export select by name and type, so a GUID selects nothing on those paths.
        internal bool TrySelectEntries(string target, JObject args, bool allowAll,
            out List<SearchIndex.IndexEntry> selected, out string error, bool includeChildren = false, bool allowIdentity = false)
        {
            return TrySelectEntries(target, args, allowAll, out selected, out error, includeChildren, allowIdentity, out _);
        }

        internal bool TrySelectEntries(string target, JObject args, bool allowAll,
            out List<SearchIndex.IndexEntry> selected, out string error, bool includeChildren, bool allowIdentity,
            out List<TextSelector> unmatchedExplicitTargets)
        {
            selected = new List<SearchIndex.IndexEntry>();
            unmatchedExplicitTargets = new List<TextSelector>();
            error = null;
            SearchIndex index;
            try { index = _indexCacheService?.TryGetLoadedIndex() ?? _indexCacheService?.GetIndex(); }
            catch (Exception ex) { error = "The object index could not be read: " + ex.Message; return false; }
            if (index?.Objects == null || index.Objects.Count == 0)
            {
                error = "The active object index is empty. Run genexus_lifecycle action=index first.";
                return false;
            }

            List<TextSelector> selectors = ReadSelectors(target, args);
            bool allSelector = selectors.Any(TextSelectorParser.IsAll);
            List<TextSelector> explicitWithAll = allSelector
                ? selectors.Where(IsExplicitTarget).ToList()
                : null;
            if (allSelector) selectors.Clear();
            bool explicitSelection = HasExplicitSelector(args, target);
            if (selectors.Count == 0 && (!allowAll || (explicitSelection && !allSelector)))
            {
                error = allowAll
                    ? "The Object Text selector was empty or invalid. Omit targets/name to export the full indexed KB."
                    : "A target is required for this Object Text action. Supply name or targets[].";
                return false;
            }

            TextTreeFilters filters = TextTreeFilters.Read(args);
            if (selectors.Count == 0)
            {
                if (explicitWithAll != null && explicitWithAll.Count > 0)
                    unmatchedExplicitTargets = FindUnmatchedExplicitTargets(index, explicitWithAll, allowIdentity);
                if (filters.IgnoresAll)
                {
                    selected = new List<SearchIndex.IndexEntry>();
                    return true;
                }
                IEnumerable<SearchIndex.IndexEntry> fullSource = !string.IsNullOrWhiteSpace(filters.Type) && index.TypeIndex != null
                    ? (IEnumerable<SearchIndex.IndexEntry>)index.FindByType(filters.Type)
                    : index.Objects.Values;
                IEnumerable<SearchIndex.IndexEntry> fullQuery = fullSource
                    .Where(entry => entry != null && !string.IsNullOrWhiteSpace(entry.Name))
                    .Where(entry => !IsContainerEntry(entry))
                    .Where(filters.Accepts);
                selected = Finish(fullQuery, filters.Limit);
                return true;
            }

            bool hasDerivedIndexes = index.ByNameIndex != null && index.GuidToKey != null && index.TypeIndex != null;
            bool hasUntypedWildcard = false;
            for (int i = 0; i < selectors.Count; i++)
            {
                ParsedTextSelector parsed = selectors[i].GetParsed();
                if (!parsed.HasType && parsed.IsWildcardName)
                {
                    hasUntypedWildcard = true;
                    break;
                }
            }

            bool[] selectorMatchedInIndex = new bool[selectors.Count];
            var matchedEntries = new List<SearchIndex.IndexEntry>();
            List<SearchIndex.IndexEntry> byNameContainers = includeChildren ? new List<SearchIndex.IndexEntry>() : null;
            List<SearchIndex.IndexEntry> byPathContainers = includeChildren ? new List<SearchIndex.IndexEntry>() : null;

            if (hasDerivedIndexes && !hasUntypedWildcard)
            {
                ResolveWithDerivedIndexes(
                    index,
                    selectors,
                    allowIdentity,
                    includeChildren,
                    filters,
                    selectorMatchedInIndex,
                    matchedEntries,
                    byNameContainers,
                    byPathContainers);
            }
            else
            {
                ResolveWithLinearScan(
                    index,
                    selectors,
                    allowIdentity,
                    includeChildren,
                    filters,
                    selectorMatchedInIndex,
                    matchedEntries,
                    byNameContainers,
                    byPathContainers);
            }

            for (int i = 0; i < selectors.Count; i++)
            {
                if (!selectorMatchedInIndex[i] && IsExplicitTarget(selectors[i]))
                    unmatchedExplicitTargets.Add(selectors[i]);
            }

            if (filters.IgnoresAll)
            {
                selected = new List<SearchIndex.IndexEntry>();
                return true;
            }

            if (includeChildren && (byNameContainers.Count > 0 || byPathContainers.Count > 0))
            {
                AppendContainerDescendants(index, byNameContainers, byPathContainers, filters, matchedEntries);
            }

            selected = Finish(matchedEntries, filters.Limit);
            return true;
        }

        internal static bool IsExplicitTarget(TextSelector selector)
        {
            if (selector == null) return false;
            ParsedTextSelector parsed = selector.GetParsed();
            return !parsed.IsAll && !parsed.IsEmptyName && !parsed.HasWildcardChar;
        }

        private static void ResolveWithDerivedIndexes(
            SearchIndex index,
            List<TextSelector> selectors,
            bool allowIdentity,
            bool includeChildren,
            TextTreeFilters filters,
            bool[] selectorMatchedInIndex,
            List<SearchIndex.IndexEntry> matchedEntries,
            List<SearchIndex.IndexEntry> byNameContainers,
            List<SearchIndex.IndexEntry> byPathContainers)
        {
            Dictionary<(Guid, int), List<int>> entityKeySelectors = null;

            for (int i = 0; i < selectors.Count; i++)
            {
                TextSelector selector = selectors[i];
                ParsedTextSelector parsed = selector.GetParsed();

                if (parsed.HasType && parsed.IsWildcardName)
                {
                    List<SearchIndex.IndexEntry> byType = index.FindByType(parsed.Type);
                    for (int j = 0; j < byType.Count; j++)
                    {
                        AcceptCandidate(selector, parsed, i, byType[j], allowIdentity, includeChildren, filters,
                            selectorMatchedInIndex, matchedEntries, byNameContainers, byPathContainers);
                    }
                    continue;
                }

                if (allowIdentity && parsed.HasEntityKey)
                {
                    if (entityKeySelectors == null) entityKeySelectors = new Dictionary<(Guid, int), List<int>>();
                    var key = (parsed.EntityTypeGuid, parsed.EntityId);
                    if (!entityKeySelectors.TryGetValue(key, out List<int> indices))
                        entityKeySelectors[key] = indices = new List<int>(1);
                    indices.Add(i);

                    List<SearchIndex.IndexEntry> exactName = index.FindByName(parsed.BareName);
                    for (int j = 0; j < exactName.Count; j++)
                    {
                        AcceptCandidate(selector, parsed, i, exactName[j], allowIdentity, includeChildren, filters,
                            selectorMatchedInIndex, matchedEntries, byNameContainers, byPathContainers);
                    }
                    continue;
                }

                if (allowIdentity && parsed.HasGuid)
                {
                    SearchIndex.IndexEntry byGuid = index.FindByGuid(parsed.RawName);
                    if (byGuid != null)
                    {
                        AcceptCandidate(selector, parsed, i, byGuid, allowIdentity, includeChildren, filters,
                            selectorMatchedInIndex, matchedEntries, byNameContainers, byPathContainers);
                    }
                    List<SearchIndex.IndexEntry> byGuidName = index.FindByName(parsed.RawName);
                    for (int j = 0; j < byGuidName.Count; j++)
                    {
                        AcceptCandidate(selector, parsed, i, byGuidName[j], allowIdentity, includeChildren, filters,
                            selectorMatchedInIndex, matchedEntries, byNameContainers, byPathContainers);
                    }
                    continue;
                }

                List<SearchIndex.IndexEntry> byBareName = index.FindByName(parsed.BareName);
                for (int j = 0; j < byBareName.Count; j++)
                {
                    AcceptCandidate(selector, parsed, i, byBareName[j], allowIdentity, includeChildren, filters,
                        selectorMatchedInIndex, matchedEntries, byNameContainers, byPathContainers);
                }

                if (parsed.HasDot && !string.Equals(parsed.RawName, parsed.BareName, StringComparison.OrdinalIgnoreCase))
                {
                    List<SearchIndex.IndexEntry> byFullName = index.FindByName(parsed.RawName);
                    for (int j = 0; j < byFullName.Count; j++)
                    {
                        AcceptCandidate(selector, parsed, i, byFullName[j], allowIdentity, includeChildren, filters,
                            selectorMatchedInIndex, matchedEntries, byNameContainers, byPathContainers);
                    }
                }

                if (parsed.HasColon && !parsed.HasEntityKey && !string.IsNullOrWhiteSpace(parsed.ColonName))
                {
                    List<SearchIndex.IndexEntry> byColonName = index.FindByName(parsed.ColonName);
                    for (int j = 0; j < byColonName.Count; j++)
                    {
                        AcceptCandidate(selector, parsed, i, byColonName[j], allowIdentity, includeChildren, filters,
                            selectorMatchedInIndex, matchedEntries, byNameContainers, byPathContainers);
                    }
                }
            }

            if (entityKeySelectors != null && entityKeySelectors.Count > 0)
            {
                foreach (SearchIndex.IndexEntry entry in index.Objects.Values)
                {
                    if (entry == null || IsContainerEntry(entry) || string.IsNullOrWhiteSpace(entry.EntityKey)) continue;
                    if (!ObjectService.TryParseEntityKey(entry.EntityKey, out Guid entryType, out int entryId)) continue;
                    if (!entityKeySelectors.TryGetValue((entryType, entryId), out List<int> indices)) continue;

                    for (int k = 0; k < indices.Count; k++)
                    {
                        int selectorIndex = indices[k];
                        ParsedTextSelector parsed = selectors[selectorIndex].GetParsed();
                        if (parsed.HasType && !string.Equals(parsed.Type, entry.Type, StringComparison.OrdinalIgnoreCase))
                            continue;
                        selectorMatchedInIndex[selectorIndex] = true;
                        if (!filters.IgnoresAll && !string.IsNullOrWhiteSpace(entry.Name) && filters.Accepts(entry))
                            matchedEntries.Add(entry);
                    }
                }
            }
        }

        private static void ResolveWithLinearScan(
            SearchIndex index,
            List<TextSelector> selectors,
            bool allowIdentity,
            bool includeChildren,
            TextTreeFilters filters,
            bool[] selectorMatchedInIndex,
            List<SearchIndex.IndexEntry> matchedEntries,
            List<SearchIndex.IndexEntry> byNameContainers,
            List<SearchIndex.IndexEntry> byPathContainers)
        {
            foreach (SearchIndex.IndexEntry entry in index.Objects.Values)
            {
                if (entry == null) continue;
                bool isContainer = IsContainerEntry(entry);
                bool matchedNonContainer = false;
                bool matchedByNameContainer = false;
                bool matchedByPathContainer = false;

                for (int i = 0; i < selectors.Count; i++)
                {
                    TextSelector selector = selectors[i];
                    if (!TextSelectorParser.Matches(selector, entry, allowIdentity)) continue;
                    selectorMatchedInIndex[i] = true;
                    if (isContainer)
                    {
                        if (includeChildren)
                        {
                            if (selector.GetParsed().IsQualified) matchedByPathContainer = true;
                            else matchedByNameContainer = true;
                        }
                    }
                    else
                    {
                        matchedNonContainer = true;
                    }
                }

                if (isContainer)
                {
                    if (includeChildren)
                    {
                        if (matchedByNameContainer) byNameContainers.Add(entry);
                        if (matchedByPathContainer) byPathContainers.Add(entry);
                    }
                }
                else if (matchedNonContainer && !filters.IgnoresAll && !string.IsNullOrWhiteSpace(entry.Name) && filters.Accepts(entry))
                {
                    matchedEntries.Add(entry);
                }
            }
        }

        private static void AcceptCandidate(
            TextSelector selector,
            ParsedTextSelector parsed,
            int selectorIndex,
            SearchIndex.IndexEntry entry,
            bool allowIdentity,
            bool includeChildren,
            TextTreeFilters filters,
            bool[] selectorMatchedInIndex,
            List<SearchIndex.IndexEntry> matchedEntries,
            List<SearchIndex.IndexEntry> byNameContainers,
            List<SearchIndex.IndexEntry> byPathContainers)
        {
            if (entry == null) return;
            if (!TextSelectorParser.Matches(selector, entry, allowIdentity)) return;
            selectorMatchedInIndex[selectorIndex] = true;
            if (IsContainerEntry(entry))
            {
                if (includeChildren)
                {
                    if (parsed.IsQualified) byPathContainers.Add(entry);
                    else byNameContainers.Add(entry);
                }
                return;
            }
            if (!filters.IgnoresAll && !string.IsNullOrWhiteSpace(entry.Name) && filters.Accepts(entry))
                matchedEntries.Add(entry);
        }

        private static void AppendContainerDescendants(
            SearchIndex index,
            List<SearchIndex.IndexEntry> byNameContainers,
            List<SearchIndex.IndexEntry> byPathContainers,
            TextTreeFilters filters,
            List<SearchIndex.IndexEntry> matchedEntries)
        {
            List<SearchIndex.IndexEntry> dedupByName = DeduplicateContainers(byNameContainers);
            List<SearchIndex.IndexEntry> dedupByPath = DeduplicateContainers(byPathContainers);

            foreach (SearchIndex.IndexEntry entry in index.Objects.Values)
            {
                if (entry == null || IsContainerEntry(entry)) continue;
                bool isDescendant = false;
                for (int i = 0; i < dedupByName.Count; i++)
                {
                    if (IsDescendantOf(entry, dedupByName[i]))
                    {
                        isDescendant = true;
                        break;
                    }
                }
                if (!isDescendant)
                {
                    for (int i = 0; i < dedupByPath.Count; i++)
                    {
                        if (IsChildByPath(entry, dedupByPath[i]))
                        {
                            isDescendant = true;
                            break;
                        }
                    }
                }
                if (isDescendant && filters.Accepts(entry))
                    matchedEntries.Add(entry);
            }
        }

        private static List<SearchIndex.IndexEntry> DeduplicateContainers(List<SearchIndex.IndexEntry> containers)
        {
            if (containers.Count <= 1) return containers;
            var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            var unique = new List<SearchIndex.IndexEntry>(containers.Count);
            for (int i = 0; i < containers.Count; i++)
            {
                if (seen.Add(ObjectKey(containers[i])))
                    unique.Add(containers[i]);
            }
            return unique;
        }

        private static List<TextSelector> FindUnmatchedExplicitTargets(SearchIndex index, List<TextSelector> explicitTargets, bool allowIdentity)
        {
            bool[] matched = new bool[explicitTargets.Count];
            bool hasDerivedIndexes = index.ByNameIndex != null && index.GuidToKey != null && index.TypeIndex != null;
            TextTreeFilters noopFilters = TextTreeFilters.Read(null);
            var sink = new List<SearchIndex.IndexEntry>();
            if (hasDerivedIndexes)
            {
                ResolveWithDerivedIndexes(index, explicitTargets, allowIdentity, includeChildren: false, noopFilters, matched, sink, null, null);
            }
            else
            {
                ResolveWithLinearScan(index, explicitTargets, allowIdentity, includeChildren: false, noopFilters, matched, sink, null, null);
            }
            var unmatched = new List<TextSelector>();
            for (int i = 0; i < explicitTargets.Count; i++)
            {
                if (!matched[i]) unmatched.Add(explicitTargets[i]);
            }
            return unmatched;
        }

        // The entries the SDK found for explicit targets that the index does not hold. They take the request's filters
        // and limit as indexed entries do, so the union is ordered and limited once more.
        internal static List<SearchIndex.IndexEntry> AddLookedUp(
            IEnumerable<SearchIndex.IndexEntry> selected,
            IEnumerable<SearchIndex.IndexEntry> lookedUp,
            JObject args)
        {
            TextTreeFilters filters = TextTreeFilters.Read(args);
            if (filters.IgnoresAll) return new List<SearchIndex.IndexEntry>();
            IEnumerable<SearchIndex.IndexEntry> found = lookedUp.Where(entry => entry != null
                && !string.IsNullOrWhiteSpace(entry.Name)
                && !IsContainerEntry(entry)
                && filters.Accepts(entry));
            return Finish(selected.Concat(found), filters.Limit);
        }

        // One object reached by two selectors is one entry. Two homonyms (same type and name, other folder or module)
        // are two objects, so the key carries the GUID, or the path when there is no GUID.
        private static List<SearchIndex.IndexEntry> Finish(IEnumerable<SearchIndex.IndexEntry> query, int limit)
        {
            List<SearchIndex.IndexEntry> selected = query
                .GroupBy(ObjectKey, StringComparer.OrdinalIgnoreCase)
                .Select(group => group.First())
                .OrderBy(entry => entry.Type ?? string.Empty, StringComparer.OrdinalIgnoreCase)
                .ThenBy(entry => entry.Name ?? string.Empty, StringComparer.OrdinalIgnoreCase)
                .ThenBy(entry => TextTreePath.NormalizePath(entry.Path) ?? string.Empty, StringComparer.OrdinalIgnoreCase)
                .ToList();
            return limit > 0 ? selected.Take(limit).ToList() : selected;
        }

        internal static string ObjectKey(SearchIndex.IndexEntry entry)
        {
            string place = string.IsNullOrWhiteSpace(entry.Guid) ? TextTreePath.NormalizePath(entry.Path) : entry.Guid;
            return (entry.Type ?? string.Empty) + "|" + (place ?? string.Empty) + "|" + (entry.Name ?? string.Empty);
        }

        // The filters one request puts on the entries it selects. An entry the SDK finds for an explicit target passes
        // the same filters as an indexed one, so the two paths select alike.
        internal sealed class TextTreeFilters
        {
            private readonly string _type;
            private readonly string _module;
            private readonly string _pathPrefix;
            private readonly List<TextSelector> _ignored;

            private TextTreeFilters(JObject args)
            {
                _type = args?["type"]?.ToString();
                _module = args?["module"]?.ToString();
                _pathPrefix = TextTreePath.NormalizePath(args?["pathPrefix"]?.ToString());
                _ignored = TextSelectorParser.ParseMany(args?["ignore"]);
                Limit = args?["limit"]?.ToObject<int?>() ?? 0;
            }

            internal string Type => _type;

            internal int Limit { get; }

            internal bool IgnoresAll => _ignored.Any(TextSelectorParser.IsAll);

            internal static TextTreeFilters Read(JObject args) => new TextTreeFilters(args);

            internal bool Accepts(SearchIndex.IndexEntry entry)
            {
                if (entry == null || IgnoresAll) return false;
                if (!string.IsNullOrWhiteSpace(_type) && !string.Equals(entry.Type, _type, StringComparison.OrdinalIgnoreCase)) return false;
                if (!string.IsNullOrWhiteSpace(_module) && !string.Equals(entry.Module, _module, StringComparison.OrdinalIgnoreCase)) return false;
                if (!string.IsNullOrWhiteSpace(_pathPrefix) && !TextTreePath.NormalizePath(entry.Path).StartsWith(_pathPrefix, StringComparison.OrdinalIgnoreCase)) return false;
                // The ignore list takes a GUID or EntityKey on every path. It only removes entries, so an identity cannot
                // send an action to a homonym by name. A name in it matches by its last segment: written with the folder, or
                // with an outdated module, it still spares the object, which is the safe side of a list that removes.
                return !_ignored.Any(selector => TextSelectorParser.Matches(selector, entry, allowIdentity: true, qualifiedByModule: false));
            }
        }

        internal static List<TextSelector> ReadSelectors(string target, JObject args)
        {
            JToken token = args?["targets"] ?? args?["names"] ?? args?["objects"];
            return token != null
                ? TextSelectorParser.ParseMany(token)
                : TextSelectorParser.ParseMany((JToken)(args?["name"]?.ToString() ?? target));
        }

        private static bool HasExplicitSelector(JObject args, string target)
        {
            if (!string.IsNullOrWhiteSpace(target)) return true;
            if (args == null) return false;
            if (args["targets"] != null || args["names"] != null || args["objects"] != null) return true;
            return !string.IsNullOrWhiteSpace(args["name"]?.ToString());
        }

        private static bool IsContainerEntry(SearchIndex.IndexEntry entry)
        {
            return TextSelectorParser.IsContainer(entry);
        }

        private static bool IsDescendantOf(SearchIndex.IndexEntry entry, SearchIndex.IndexEntry container)
        {
            if (entry == null || container == null || string.IsNullOrWhiteSpace(container.Name)) return false;
            if (string.Equals(entry.Module, container.Name, StringComparison.OrdinalIgnoreCase)) return true;
            foreach (string value in new[] { entry.Parent, entry.ParentPath, entry.ParentFolderPath, entry.Path })
            {
                if (PathContainsSegment(value, container.Name)) return true;
            }
            return false;
        }

        // A container named with its qualifier holds the entries whose path starts with its own. A container without a path
        // holds none: the name rule would reach the homonyms the qualifier excludes.
        private static bool IsChildByPath(SearchIndex.IndexEntry entry, SearchIndex.IndexEntry container)
        {
            string containerPath = PathBelowRoot(container?.Path);
            if (entry == null || containerPath.Length == 0) return false;
            return PathBelowRoot(entry.Path).StartsWith(containerPath + "/", StringComparison.OrdinalIgnoreCase);
        }

        private static string PathBelowRoot(string path)
        {
            string normalized = TextTreePath.NormalizePath(path);
            return normalized.StartsWith("Root Module/", StringComparison.OrdinalIgnoreCase)
                ? normalized.Substring("Root Module/".Length)
                : normalized;
        }

        private static bool PathContainsSegment(string path, string segment)
        {
            if (string.IsNullOrWhiteSpace(path) || string.IsNullOrWhiteSpace(segment)) return false;
            return path.Replace('\\', '/').Split(new[] { '/' }, StringSplitOptions.RemoveEmptyEntries)
                .Any(value => string.Equals(value, segment, StringComparison.OrdinalIgnoreCase));
        }
    }
}
