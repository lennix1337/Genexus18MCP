namespace GxMcp.Gateway
{
    /// <summary>The captured Markdown and metadata for one copy of Nexa.</summary>
    internal sealed record NexaSkillSnapshot(string Source, Version? Revision, string Description, IReadOnlyDictionary<string, string> Resources)
    {
        internal const string RootPath = "SKILL.md";
        internal const string ReferencesPrefix = "references/";
        internal string Version => Revision?.ToString() ?? "unversioned";
        internal string CacheScope => Source == "installed" ? "private" : "public";
        internal IEnumerable<KeyValuePair<string, string>> References => Resources.Where(file => file.Key.StartsWith(ReferencesPrefix, StringComparison.Ordinal));
        internal int ReferenceCount => References.Count();
        internal string ReadRoot() => Resources[RootPath];

        // Request paths never touch the filesystem. Only the captured, checked names can match.
        internal bool TryRead(string path, out string body) => Resources.TryGetValue(path, out body!);

        internal string? ReadLegacy(string path)
        {
            if (string.Equals(path, RootPath, StringComparison.OrdinalIgnoreCase))
                return ReadRoot();
            if (!path.StartsWith(ReferencesPrefix, StringComparison.OrdinalIgnoreCase))
                return null;

            string name = DecodeReferenceName(path);
            if (TryRead(ReferencesPrefix + Uri.EscapeDataString(name), out var body))
                return body;

            var matches = References.Where(file => string.Equals(DecodeReferenceName(file.Key), name, StringComparison.OrdinalIgnoreCase))
                .Take(2).ToArray();
            return matches.Length == 1 ? matches[0].Value : null;
        }

        private static string DecodeReferenceName(string path) => Uri.UnescapeDataString(path[ReferencesPrefix.Length..]);

        internal Dictionary<string, string> BuildMetadata() => new()
        {
            { "genexus-mcp/skillSource", Source },
            { "genexus-mcp/skillVersion", Version }
        };
    }
}
