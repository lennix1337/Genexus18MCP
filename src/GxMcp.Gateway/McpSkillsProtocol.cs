using System.Security.Cryptography;
using System.Text;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;

namespace GxMcp.Gateway
{
    /// <summary>Publishes the skill catalog as MCP Skills manifests and Markdown resources.</summary>
    internal sealed class McpSkillsProtocol
    {
        internal const string Capability = "io.modelcontextprotocol/skills";
        private const string UriPrefix = "skill://";
        private const int TtlMs = 300_000;
        private const string NexaDirectory = UriPrefix + "nexa/";
        private static readonly Lazy<McpSkillsProtocol> Default = new(() => new McpSkillsProtocol(NexaSkillPack.Select(
            Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),
            Environment.GetEnvironmentVariable("GENEXUS_MCP_NEXA_SKILL_DIR"))));

        private readonly Lazy<Publication> _published;
        internal static McpSkillsProtocol Current => Default.Value;
        internal NexaSkillPack.Pack Nexa { get; }

        internal McpSkillsProtocol(NexaSkillPack.Pack nexa)
        {
            Nexa = nexa;
            _published = new(BuildPublication);
        }

        internal object List(JObject request)
        {
            // This catalog fits on one page, so no valid continuation cursor exists.
            if ((request["params"] as JObject)?["cursor"] != null)
                return new McpRouterError(-32602, "Invalid skill cursor.");

            return new { resultType = "complete", skills = _published.Value.Skills.Values, ttlMs = TtlMs, cacheScope = Nexa.CacheScope };
        }

        internal object Get(JObject request)
        {
            string? uri = ((request["params"] as JObject)?["uri"] as JValue)?.Value as string;
            if (uri == null || !_published.Value.Skills.TryGetValue(uri, out var skill))
                return new McpRouterError(-32602, "Expected the URI of a published SKILL.md.");

            return new { resultType = "complete", skill, ttlMs = TtlMs, cacheScope = GetNexaSource(uri)?.CacheScope ?? "public" };
        }

        internal static bool IsSkillUri(string uri) => uri.StartsWith(UriPrefix, StringComparison.OrdinalIgnoreCase);

        internal NexaSkillPack.Pack? GetNexaSource(string uri) =>
            uri.StartsWith(NexaDirectory, StringComparison.Ordinal) ? Nexa : null;

        internal bool TryRead(string uri, out string text) => _published.Value.Files.TryGetValue(uri, out text!);

        private sealed record Publication(Dictionary<string, JObject> Skills, Dictionary<string, string> Files);

        private Publication BuildPublication()
        {
            var publication = new Publication(new(StringComparer.Ordinal), new(StringComparer.Ordinal));
            foreach (var entry in SkillCatalog.All)
            {
                bool nexa = entry.Key == "nexa";
                string description = nexa ? Nexa.Description : entry.Description;
                string text = nexa ? Nexa.ReadRoot() :
                    $"---\nname: {entry.Key}\ndescription: {JsonConvert.ToString(description)}\n---\n\n{entry.Body}";
                string directory = $"{UriPrefix}{entry.Key}/";
                string uri = directory + "SKILL.md";
                var manifest = new JArray(AddFile(publication.Files, uri, text));
                if (nexa)
                {
                    foreach (var reference in Nexa.References.OrderBy(file => file.Key, StringComparer.Ordinal))
                        manifest.Add(AddFile(publication.Files, directory + reference.Key, reference.Value));
                }

                var skill = new JObject
                {
                    ["uri"] = uri,
                    ["frontmatter"] = new JObject { ["name"] = entry.Key, ["description"] = description },
                    ["resources"] = manifest
                };
                if (nexa)
                    skill["_meta"] = JObject.FromObject(Nexa.BuildMetadata());
                publication.Skills.Add(uri, skill);
            }
            return publication;
        }

        private static JObject AddFile(Dictionary<string, string> files, string uri, string text)
        {
            files.Add(uri, text);
            var bytes = Encoding.UTF8.GetBytes(text);
            return new JObject
            {
                ["uri"] = uri,
                ["digest"] = "sha256:" + Convert.ToHexStringLower(SHA256.HashData(bytes)),
                ["size"] = bytes.Length
            };
        }
    }
}
