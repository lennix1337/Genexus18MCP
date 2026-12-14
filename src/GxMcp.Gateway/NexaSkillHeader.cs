using System.Text;
using YamlDotNet.RepresentationModel;

namespace GxMcp.Gateway
{
    internal sealed record NexaSkillHeader(string Description, Version? Version)
    {
        internal static NexaSkillHeader? Read(string text)
        {
            string? header = ExtractYaml(text);
            if (header == null)
                return null;

            // Use the YAML syntax model only; never deserialize a skill into runtime objects.
            var yaml = new YamlStream();
            yaml.Load(new StringReader(header));
            if (yaml.Documents.Count != 1 || yaml.Documents[0].RootNode is not YamlMappingNode map || ReadScalar(map, "name") != "nexa")
                return null;
            string? description = ReadScalar(map, "description");
            if (string.IsNullOrWhiteSpace(description))
                return null;

            map.Children.TryGetValue(new YamlScalarNode("metadata"), out var meta);
            var version = ParseVersion(ReadScalar(map, "version")) ?? ParseVersion(ReadScalar(meta as YamlMappingNode, "version"));
            return new NexaSkillHeader(description.Trim(), version);
        }

        private static string? ExtractYaml(string text)
        {
            const int maxHeaderBytes = 16 * 1024;
            var lines = text.AsSpan().EnumerateLines();
            if (!lines.MoveNext() || !lines.Current.SequenceEqual("---"))
                return null;

            // Count the original line endings, not the delimiters or the Markdown body.
            int start = text.StartsWith("---\r\n", StringComparison.Ordinal) ? 5 : 4;
            int end = start;
            while (lines.MoveNext())
            {
                var line = lines.Current;
                if (line.SequenceEqual("---"))
                {
                    var header = text.AsSpan(start, end - start);
                    return Encoding.UTF8.GetByteCount(header) <= maxHeaderBytes ? header.ToString() : null;
                }

                end += line.Length;
                if (end == text.Length)
                    return null;
                end += text.AsSpan(end).StartsWith("\r\n", StringComparison.Ordinal) ? 2 : 1;
                if (end - start > maxHeaderBytes)
                    return null;
            }

            return null;
        }

        private static string? ReadScalar(YamlMappingNode? map, string key) =>
            map != null && map.Children.TryGetValue(new YamlScalarNode(key), out var value)
                ? (value as YamlScalarNode)?.Value : null;

        private static Version? ParseVersion(string? value) =>
            value != null && value.All(c => char.IsAsciiDigit(c) || c == '.') &&
            System.Version.TryParse(value, out var version) && version.Build >= 0 && version.Revision < 0 ? version : null;
    }
}
