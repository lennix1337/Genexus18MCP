using System.Reflection;
using YamlException = YamlDotNet.Core.YamlException;

namespace GxMcp.Gateway
{
    /// <summary>Read-only snapshot of Nexa's Markdown; scripts and JSON are not loaded.</summary>
    internal static class NexaSkillPack
    {
        internal const string RootPath = "SKILL.md";
        private const string RootResourceName = "GxMcp.Gateway.Nexa.SKILL.md";
        private const string ReferenceResourcePrefix = "GxMcp.Gateway.Nexa.references.";
        private const string ReferencesPrefix = "references/";
        private static readonly string[] AgentDirectories = [".claude", ".agents", ".codex", ".gemini", ".grok"];
        private static readonly Version UnversionedBaseline = new(0, 0, 0);

        internal static Pack Embedded { get; } = LoadEmbedded();

        internal static Pack Select(string profile, string? overridePath, Pack? fallback = null)
        {
            var selected = fallback ?? Embedded;
            // The Gateway targets Windows. Do not probe Unix special files (e.g. FIFOs).
            if (!OperatingSystem.IsWindows())
                return selected;
            foreach (string candidate in CandidatePaths(profile, overridePath))
                selected = TryLoad(candidate, selected.Revision ?? UnversionedBaseline) ?? selected;
            return selected;
        }

        private static IEnumerable<string> CandidatePaths(string profile, string? overridePath)
        {
            // Prefer the override in a version tie. Never resolve it relative to the working directory.
            if (!string.IsNullOrWhiteSpace(overridePath))
                yield return overridePath;
            if (!string.IsNullOrEmpty(profile))
                foreach (string agent in AgentDirectories)
                    yield return Path.Combine(profile, agent, "skills", "nexa");
        }

        internal sealed record Pack(string Source, Version? Revision, string Description, IReadOnlyDictionary<string, string> Resources)
        {
            internal string Version => Revision?.ToString() ?? "unversioned";
            internal string CacheScope => Source == "installed" ? "private" : "public";
            internal IEnumerable<KeyValuePair<string, string>> References => Resources.Where(file => file.Key.StartsWith(ReferencesPrefix, StringComparison.Ordinal));
            internal int ReferenceCount => References.Count();
            internal string ReadRoot() => Resources[RootPath];

            // Request paths never touch the filesystem. Only the captured, checked names can match.
            internal bool TryRead(string path, out string body) => Resources.TryGetValue(path, out body!);

            internal Dictionary<string, string> BuildMetadata() => new()
            {
                { "genexus-mcp/skillSource", Source },
                { "genexus-mcp/skillVersion", Version }
            };
        }

        private static Pack? TryLoad(string candidate, Version minimum)
        {
            try
            {
                if (!Path.IsPathFullyQualified(candidate))
                    return null;
                string folder = Path.TrimEndingDirectorySeparator(Path.GetFullPath(candidate));
                if (!NexaLocalMarkdown.IsLocalDirectory(folder))
                    return null;
                long remainingBytes = NexaLocalMarkdown.MaxSnapshotBytes;
                string root = NexaLocalMarkdown.Read(Path.Combine(folder, RootPath), ref remainingBytes);
                var header = NexaSkillHeader.Read(root);
                if (header?.Version is not Version revision || revision <= minimum)
                    return null;

                var resources = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase) { [RootPath] = root };
                NexaLocalMarkdown.LoadReferences(folder, ReferencesPrefix, resources, ref remainingBytes);
                return new Pack("installed", revision, header.Description, resources);
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or ArgumentException
                or NotSupportedException or System.Security.SecurityException or YamlException)
            {
                return null;
            }
        }

        private static Pack LoadEmbedded()
        {
            var assembly = typeof(NexaSkillPack).Assembly;
            var root = ReadResource(assembly, RootResourceName);
            var header = NexaSkillHeader.Read(root) ?? throw new InvalidOperationException("Unexpected embedded Nexa front matter.");
            var resources = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase) { [RootPath] = root };
            foreach (var resource in assembly.GetManifestResourceNames()
                .Where(name => name.StartsWith(ReferenceResourcePrefix, StringComparison.Ordinal) && name.EndsWith(".md", StringComparison.OrdinalIgnoreCase)))
            {
                resources.Add(ReferencesPrefix + Uri.EscapeDataString(resource[ReferenceResourcePrefix.Length..]), ReadResource(assembly, resource));
            }
            return new Pack("embedded", header.Version, header.Description, resources);
        }

        private static string ReadResource(Assembly assembly, string resourceName)
        {
            using var stream = assembly.GetManifestResourceStream(resourceName)
                ?? throw new InvalidOperationException($"The embedded Nexa resource '{resourceName}' is missing.");
            using var reader = new StreamReader(stream);
            return reader.ReadToEnd();
        }
    }
}
