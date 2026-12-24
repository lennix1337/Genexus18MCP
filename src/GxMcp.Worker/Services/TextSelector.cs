using System;
using System.Collections.Generic;
using System.Linq;
using GxMcp.Worker.Models;
using Newtonsoft.Json.Linq;

namespace GxMcp.Worker.Services
{
    internal sealed class TextSelector
    {
        private ParsedTextSelector _parsed;
        private string _parsedName;
        private string _parsedType;

        public string Name { get; set; }
        public string Type { get; set; }

        internal ParsedTextSelector GetParsed()
        {
            if (_parsed == null || !ReferenceEquals(_parsedName, Name) || !ReferenceEquals(_parsedType, Type))
            {
                _parsedName = Name;
                _parsedType = Type;
                _parsed = ParsedTextSelector.Parse(Name, Type);
            }
            return _parsed;
        }
    }

    internal sealed class ParsedTextSelector
    {
        internal string RawName { get; }
        internal string TrimmedName { get; }
        internal string Type { get; }
        internal bool HasType { get; }
        internal bool IsEmptyName { get; }
        internal bool IsWildcardName { get; }
        internal bool IsAll { get; }
        internal bool HasWildcardChar { get; }
        internal bool HasColon { get; }
        internal string ColonName { get; }
        internal bool HasDot { get; }
        internal bool IsQualified { get; }
        internal string BareName { get; }
        internal string QualifierPrefix { get; }
        internal Guid? ParsedGuid { get; }
        internal bool HasGuid => ParsedGuid.HasValue;
        internal bool HasEntityKey { get; }
        internal Guid EntityTypeGuid { get; }
        internal int EntityId { get; }

        private ParsedTextSelector(
            string rawName,
            string trimmedName,
            string type,
            bool hasType,
            bool isEmptyName,
            bool isWildcardName,
            bool isAll,
            bool hasWildcardChar,
            bool hasColon,
            string colonName,
            bool hasDot,
            bool isQualified,
            string bareName,
            string qualifierPrefix,
            Guid? parsedGuid,
            bool hasEntityKey,
            Guid entityTypeGuid,
            int entityId)
        {
            RawName = rawName;
            TrimmedName = trimmedName;
            Type = type;
            HasType = hasType;
            IsEmptyName = isEmptyName;
            IsWildcardName = isWildcardName;
            IsAll = isAll;
            HasWildcardChar = hasWildcardChar;
            HasColon = hasColon;
            ColonName = colonName;
            HasDot = hasDot;
            IsQualified = isQualified;
            BareName = bareName;
            QualifierPrefix = qualifierPrefix;
            ParsedGuid = parsedGuid;
            HasEntityKey = hasEntityKey;
            EntityTypeGuid = entityTypeGuid;
            EntityId = entityId;
        }

        internal static ParsedTextSelector Parse(string rawName, string type)
        {
            bool hasType = !string.IsNullOrWhiteSpace(type);
            bool isEmptyName = string.IsNullOrWhiteSpace(rawName);
            string trimmedName = isEmptyName ? string.Empty : rawName.Trim();
            bool isWildcardName = isEmptyName || rawName == "*";
            bool isAll = !hasType
                && (string.Equals(rawName, "*", StringComparison.OrdinalIgnoreCase)
                    || string.Equals(rawName, "[all]", StringComparison.OrdinalIgnoreCase));
            bool hasWildcardChar = !isEmptyName && rawName.IndexOf('*') >= 0;

            Guid entityTypeGuid = Guid.Empty;
            int entityId = 0;
            bool hasEntityKey = !isEmptyName && ObjectService.TryParseEntityKey(rawName, out entityTypeGuid, out entityId);
            Guid? parsedGuid = !isEmptyName && !hasEntityKey && Guid.TryParse(rawName, out Guid g) ? g : (Guid?)null;

            int colon = isEmptyName ? -1 : rawName.IndexOf(':');
            bool hasColon = colon >= 0;
            string colonName = hasColon && !hasEntityKey && colon < rawName.Length - 1
                ? rawName.Substring(colon + 1)
                : null;

            int lastDot = isEmptyName ? -1 : rawName.LastIndexOf('.');
            bool hasDot = lastDot >= 0;
            bool isQualified = !isEmptyName && rawName.IndexOf('.') > 0;
            string bareName = hasDot ? rawName.Substring(lastDot + 1) : rawName;
            string qualifierPrefix = hasDot ? rawName.Substring(0, lastDot) : null;

            return new ParsedTextSelector(
                rawName,
                trimmedName,
                type,
                hasType,
                isEmptyName,
                isWildcardName,
                isAll,
                hasWildcardChar,
                hasColon,
                colonName,
                hasDot,
                isQualified,
                bareName,
                qualifierPrefix,
                parsedGuid,
                hasEntityKey,
                hasEntityKey ? entityTypeGuid : Guid.Empty,
                hasEntityKey ? entityId : 0);
        }
    }

    internal static class TextSelectorParser
    {
        private const string RootModule = "Root Module";

        internal static List<TextSelector> ParseMany(JToken token)
        {
            var selectors = new List<TextSelector>();
            if (token == null || token.Type == JTokenType.Null) return selectors;
            if (token is JArray array)
            {
                foreach (JToken item in array)
                {
                    TextSelector selector = ParseOne(item);
                    if (selector != null) selectors.Add(selector);
                }
                return selectors;
            }

            foreach (string value in SplitSelectors(token.ToString()))
            {
                TextSelector selector = ParseOne(value.Trim());
                if (selector != null) selectors.Add(selector);
            }
            return selectors;
        }

        // The separators of a selector list, except inside parentheses: EntityKey(guid, id) holds a comma.
        private static IEnumerable<string> SplitSelectors(string text)
        {
            int depth = 0;
            int start = 0;
            for (int i = 0; i < text.Length; i++)
            {
                char c = text[i];
                if (c == '(') depth++;
                else if (c == ')' && depth > 0) depth--;
                else if (depth == 0 && (c == ',' || c == ';'))
                {
                    yield return text.Substring(start, i - start);
                    start = i + 1;
                }
            }
            yield return text.Substring(start);
        }

        internal static TextSelector ParseOne(JToken token)
        {
            if (token == null) return null;
            if (token.Type == JTokenType.Object)
            {
                string name = token["name"]?.ToString() ?? token["target"]?.ToString();
                string type = token["type"]?.ToString();
                if (string.IsNullOrWhiteSpace(name) && string.IsNullOrWhiteSpace(type)) return null;
                var objSelector = new TextSelector { Name = name, Type = type };
                objSelector.GetParsed();
                return objSelector;
            }

            string raw = token.ToString().Trim();
            if (raw.Length == 0) return null;
            // guid:id is an EntityKey, not a Type:Name pair.
            if (ObjectService.TryParseEntityKey(raw, out _, out _))
            {
                var ekSelector = new TextSelector { Name = raw };
                ekSelector.GetParsed();
                return ekSelector;
            }
            int colon = raw.IndexOf(':');
            if (colon > 0 && colon < raw.Length - 1)
            {
                var typedSelector = new TextSelector { Type = raw.Substring(0, colon), Name = raw.Substring(colon + 1) };
                typedSelector.GetParsed();
                return typedSelector;
            }
            var plainSelector = new TextSelector { Name = raw };
            plainSelector.GetParsed();
            return plainSelector;
        }

        internal static bool IsAll(TextSelector selector)
        {
            return selector != null && selector.GetParsed().IsAll;
        }

        // An entry is selected by its name and type. Its GUID or EntityKey selects it only when the caller allows
        // identity: the native export does; the delete and the legacy export select by name and type alone. The ignore
        // list passes qualifiedByModule false: an ignored name matches by its last segment, so it spares more, never less.
        internal static bool Matches(TextSelector selector, SearchIndex.IndexEntry entry, bool allowIdentity = false, bool qualifiedByModule = true)
        {
            if (selector == null || entry == null) return false;
            ParsedTextSelector parsed = selector.GetParsed();
            if (parsed.HasType && !string.Equals(parsed.Type, entry.Type, StringComparison.OrdinalIgnoreCase))
                return false;
            if (MatchesName(parsed, entry, qualifiedByModule)) return true;
            // A GUID or EntityKey names one object whatever its type. A folder or module is a container: selecting
            // it by identity would also select its same-named children elsewhere.
            if (!allowIdentity || parsed.IsEmptyName || IsContainer(entry)) return false;
            if (string.Equals(parsed.RawName, entry.Guid, StringComparison.OrdinalIgnoreCase)) return true;
            return MatchesEntityKey(parsed, entry.EntityKey);
        }

        private static bool MatchesName(ParsedTextSelector parsed, SearchIndex.IndexEntry entry, bool qualifiedByModule)
        {
            if (parsed.IsWildcardName) return true;
            if (string.Equals(parsed.RawName, entry.Name, StringComparison.OrdinalIgnoreCase)) return true;
            if (parsed.HasColon && !string.IsNullOrWhiteSpace(entry.Type)
                && MatchesTypedName(parsed.RawName, entry.Type, entry.Name)) return true;
            if (!parsed.HasDot || !string.Equals(parsed.BareName, entry.Name, StringComparison.OrdinalIgnoreCase))
                return false;
            if (!qualifiedByModule) return true;
            foreach (string known in QualifiersOf(entry))
            {
                if (string.Equals(known, parsed.QualifierPrefix, StringComparison.OrdinalIgnoreCase))
                    return true;
            }
            return false;
        }

        private static bool MatchesEntityKey(ParsedTextSelector parsed, string entryEntityKey)
        {
            if (string.IsNullOrWhiteSpace(entryEntityKey)) return false;
            if (EqualsTrimmedIgnoreCase(parsed.TrimmedName, entryEntityKey)) return true;
            return parsed.HasEntityKey
                && ObjectService.TryParseEntityKey(entryEntityKey, out Guid rightType, out int rightId)
                && parsed.EntityTypeGuid == rightType
                && parsed.EntityId == rightId;
        }

        private static bool MatchesTypedName(string rawName, string type, string name)
        {
            string safeName = name ?? string.Empty;
            return rawName.Length == type.Length + 1 + safeName.Length
                && rawName[type.Length] == ':'
                && rawName.StartsWith(type, StringComparison.OrdinalIgnoreCase)
                && rawName.EndsWith(safeName, StringComparison.OrdinalIgnoreCase);
        }

        private static bool EqualsTrimmedIgnoreCase(string trimmedLeft, string right)
        {
            int start = 0;
            int end = right.Length;
            while (start < end && char.IsWhiteSpace(right[start])) start++;
            while (end > start && char.IsWhiteSpace(right[end - 1])) end--;
            int len = end - start;
            return len == trimmedLeft.Length
                && string.Compare(right, start, trimmedLeft, 0, len, StringComparison.OrdinalIgnoreCase) == 0;
        }

        // Two EntityKeys name the same object when their parsed identities match, whatever form each one is written in.
        internal static bool SameEntityKey(string left, string right)
        {
            if (string.IsNullOrWhiteSpace(left) || string.IsNullOrWhiteSpace(right)) return false;
            if (string.Equals(left.Trim(), right.Trim(), StringComparison.OrdinalIgnoreCase)) return true;
            return ObjectService.TryParseEntityKey(left, out Guid leftType, out int leftId)
                && ObjectService.TryParseEntityKey(right, out Guid rightType, out int rightId)
                && leftType == rightType
                && leftId == rightId;
        }

        internal static bool IsContainer(SearchIndex.IndexEntry entry)
        {
            return entry != null
                && (string.Equals(entry.Type, "Folder", StringComparison.OrdinalIgnoreCase)
                    || string.Equals(entry.Type, "Module", StringComparison.OrdinalIgnoreCase));
        }

        // A name written Qualifier.Name selects the object only when the qualifier is one of the names that hold it. Null
        // qualifiers mean the caller cannot tell the module (a manifest of the legacy export has none): the name then matches
        // on its last segment alone, as before.
        internal static bool Matches(TextSelector selector, string name, string type, IEnumerable<string> qualifiers = null)
        {
            if (selector == null) return false;
            ParsedTextSelector parsed = selector.GetParsed();
            if (parsed.HasType && !string.Equals(parsed.Type, type, StringComparison.OrdinalIgnoreCase)) return false;
            if (parsed.IsWildcardName) return true;
            if (string.Equals(parsed.RawName, name, StringComparison.OrdinalIgnoreCase)) return true;
            if (parsed.HasColon && !string.IsNullOrWhiteSpace(type)
                && MatchesTypedName(parsed.RawName, type, name)) return true;
            if (!parsed.HasDot || !string.Equals(parsed.BareName, name, StringComparison.OrdinalIgnoreCase)) return false;
            if (qualifiers == null) return true;
            foreach (string known in qualifiers)
            {
                if (string.Equals(known, parsed.QualifierPrefix, StringComparison.OrdinalIgnoreCase))
                    return true;
            }
            return false;
        }

        // The module that holds an object, or null when it sits in the root module or in none.
        internal static string ModuleOf(SearchIndex.IndexEntry entry)
        {
            string module = entry?.Module;
            return string.IsNullOrWhiteSpace(module) || string.Equals(module, RootModule, StringComparison.OrdinalIgnoreCase)
                ? null
                : module;
        }

        // A name written with a dot before its last segment: Qualifier.Name, a folder path or a module. An identity has none.
        internal static bool IsQualified(TextSelector selector)
        {
            return selector != null && selector.GetParsed().IsQualified;
        }

        // The name a delete sends for one selected object: qualified by its module, so the resolution reaches that object
        // and not a homonym in another module.
        internal static string QualifiedName(SearchIndex.IndexEntry entry)
        {
            string module = ModuleOf(entry);
            return module == null ? entry?.Name : module + "." + entry.Name;
        }

        // The names a Qualifier.Name selector may use for an object: its module, the chain of modules that holds it
        // (nested modules are written A.B), and its full folder path.
        internal static IEnumerable<string> QualifiersOf(SearchIndex.IndexEntry entry)
        {
            var qualifiers = new List<string>();
            string module = ModuleOf(entry);
            if (module != null) qualifiers.Add(module);
            string[] container = ContainerSegments(entry);
            if (container.Length == 0) return qualifiers;
            qualifiers.Add(string.Join(".", container));
            int moduleAt = module == null
                ? -1
                : Array.FindLastIndex(container, segment => string.Equals(segment, module, StringComparison.OrdinalIgnoreCase));
            if (moduleAt >= 0) qualifiers.Add(string.Join(".", container.Take(moduleAt + 1)));
            return qualifiers;
        }

        // The folders and modules that hold an object, from the root down, without the root module and the object's name.
        private static string[] ContainerSegments(SearchIndex.IndexEntry entry)
        {
            var segments = TextTreePath.NormalizePath(entry?.Path)
                .Split(new[] { '/' }, StringSplitOptions.RemoveEmptyEntries)
                .ToList();
            if (segments.Count > 0 && string.Equals(segments[0], RootModule, StringComparison.OrdinalIgnoreCase)) segments.RemoveAt(0);
            if (segments.Count > 0 && string.Equals(segments[segments.Count - 1], entry?.Name, StringComparison.OrdinalIgnoreCase))
                segments.RemoveAt(segments.Count - 1);
            return segments.ToArray();
        }
    }
}
