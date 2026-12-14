using System.Text;
using YamlDotNet.RepresentationModel;

namespace GxMcp.Gateway
{
    internal sealed record NexaSkillHeader(string Description, Version? Version)
    {
        internal static NexaSkillHeader? Read(string text)
        {
            using var reader = new StringReader(text);
            if (reader.ReadLine() != "---")
                return null;
            var header = new StringBuilder();
            string? line;
            while ((line = reader.ReadLine()) != null && line != "---")
            {
                const int maxHeaderLength = 16 * 1024;
                if (line.Length >= maxHeaderLength - header.Length)
                    return null;
                header.Append(line).Append('\n');
            }
            if (line == null)
                return null;

            // Use the YAML syntax model only; never deserialize a skill into runtime objects.
            var yaml = new YamlStream();
            yaml.Load(new StringReader(header.ToString()));
            if (yaml.Documents.Count != 1 || yaml.Documents[0].RootNode is not YamlMappingNode map || ReadScalar(map, "name") != "nexa")
                return null;
            string? description = ReadScalar(map, "description");
            if (string.IsNullOrWhiteSpace(description))
                return null;

            map.Children.TryGetValue(new YamlScalarNode("metadata"), out var meta);
            var version = ParseVersion(ReadScalar(map, "version")) ?? ParseVersion(ReadScalar(meta as YamlMappingNode, "version"));
            return new NexaSkillHeader(description.Trim(), version);
        }

        private static string? ReadScalar(YamlMappingNode? map, string key) =>
            map != null && map.Children.TryGetValue(new YamlScalarNode(key), out var value)
                ? (value as YamlScalarNode)?.Value : null;

        private static Version? ParseVersion(string? value) =>
            value != null && value.All(c => char.IsAsciiDigit(c) || c == '.') &&
            System.Version.TryParse(value, out var version) && version.Build >= 0 && version.Revision < 0 ? version : null;
    }
}
