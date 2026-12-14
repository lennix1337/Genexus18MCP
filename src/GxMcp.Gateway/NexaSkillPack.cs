using System.Reflection;
using static GxMcp.Gateway.NexaSkillSnapshot;
using YamlException = YamlDotNet.Core.YamlException;

namespace GxMcp.Gateway
{
    /// <summary>Selects and loads the newest eligible Nexa Markdown snapshot.</summary>
    internal static class NexaSkillPack
    {
        private const string RootResourceName = "GxMcp.Gateway.Nexa.SKILL.md";
        private const string ReferenceResourcePrefix = "GxMcp.Gateway.Nexa.references.";
        private static readonly string[] AgentDirectories = [".claude", ".agents", ".codex", ".gemini", ".grok"];
        private static readonly Version UnversionedBaseline = new(0, 0, 0);

        internal static NexaSkillSnapshot Embedded { get; } = LoadEmbedded();

        internal static NexaSkillSnapshot Select(string profile, string? overridePath, NexaSkillSnapshot? fallback = null)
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

        private static NexaSkillSnapshot? TryLoad(string candidate, Version minimum)
        {
            try
            {
                string? folder = NexaLocalMarkdown.ResolveLocalDirectory(candidate);
                if (folder == null)
                    return null;
                long remainingBytes = NexaLocalMarkdown.MaxSnapshotBytes;
                string root = NexaLocalMarkdown.Read(Path.Combine(folder, RootPath), ref remainingBytes);
                var header = NexaSkillHeader.Read(root);
                if (header?.Version is not Version revision || revision <= minimum)
                    return null;

                var resources = new Dictionary<string, string>(StringComparer.Ordinal) { [RootPath] = root };
                NexaLocalMarkdown.LoadReferences(folder, ReferencesPrefix, resources, ref remainingBytes);
                return new NexaSkillSnapshot("installed", revision, header.Description, resources);
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or ArgumentException
                or NotSupportedException or System.Security.SecurityException or YamlException)
            {
                return null;
            }
        }

        private static NexaSkillSnapshot LoadEmbedded()
        {
            var assembly = typeof(NexaSkillPack).Assembly;
            var root = ReadResource(assembly, RootResourceName);
            var header = NexaSkillHeader.Read(root) ?? throw new InvalidOperationException("Unexpected embedded Nexa front matter.");
            var resources = new Dictionary<string, string>(StringComparer.Ordinal) { [RootPath] = root };
            foreach (var resource in assembly.GetManifestResourceNames()
                .Where(name => name.StartsWith(ReferenceResourcePrefix, StringComparison.Ordinal) && name.EndsWith(".md", StringComparison.OrdinalIgnoreCase)))
            {
                resources.Add(ReferencesPrefix + Uri.EscapeDataString(resource[ReferenceResourcePrefix.Length..]), ReadResource(assembly, resource));
            }
            return new NexaSkillSnapshot("embedded", header.Version, header.Description, resources);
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
