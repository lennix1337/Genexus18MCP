using System;
using System.Collections.Generic;
using System.Linq;
using Newtonsoft.Json.Linq;

namespace GxMcp.Gateway
{
    internal static class ToolInputVisibility
    {
        internal const string VisibilityAnnotationKey = "x-visibility";

        // Only aliases and optional refinements whose meaning is independent of an
        // action's required data belong here. Unknown inputs stay visible.
        internal static readonly IReadOnlyDictionary<string, string[]> ToolSecondaryInputs =
            new Dictionary<string, string[]>(StringComparer.OrdinalIgnoreCase)
            {
                ["genexus_edit"] = new[]
                {
                    "indentation", "scope", "estimated_seconds", "verbose",
                    "includePersistedText", "return_post_state", "verifyRollback", "verifyMode",
                    "requireObjectSave", "forceWrite", "concurrencyPolicy", "visualVerify"
                },
                ["genexus_lifecycle"] = new[]
                {
                    "jobId", "page_size", "buildPlanCap", "callerCap", "log_limit", "log_offset",
                    "fastIncremental", "skipFullDeploy"
                },
                ["genexus_io"] = new[] { "includeReferences", "includePersistedText", "intervalMs", "maxBytes" },
                ["genexus_create"] = new[] { "objectType" },
                ["genexus_whoami"] = new[] { "verbose" },
                ["genexus_wire"] = new[] { "token_budget" },
                ["genexus_query"] = new[] { "maxConcurrency", "maxTotalResults", "perKbTimeoutMs" },
                ["genexus_list_objects"] = new[] { "verbose" },
                ["genexus_inspect"] = new[] { "verbose" },
                ["genexus_analyze"] = new[] { "maxCallers", "maxSourceBytes", "maxBytes", "waitTimeoutMs" },
                ["genexus_worker_reload"] = new[] { "drainTimeoutMs" },
                ["genexus_search_source"] = new[] { "timeoutMs", "maxResults" },
                ["genexus_edit_and_build"] = new[] { "waitTimeoutMs" },
                ["genexus_db"] = new[] { "timeoutSeconds" },
                ["genexus_kb_diff"] = new[] { "maxObjects" },
                ["genexus_dfd"] = new[] { "maxDepth" },
                ["genexus_impact"] = new[] { "maxDepth", "maxNodes" },
                ["genexus_object_context"] = new[] { "maxDepth", "maxNodes" }
            };

        private static readonly Dictionary<string, HashSet<string>> SecondarySets =
            ToolSecondaryInputs.ToDictionary(pair => pair.Key,
                pair => new HashSet<string>(pair.Value, StringComparer.Ordinal), StringComparer.OrdinalIgnoreCase);

        internal static HashSet<string>? ResolveHiddenInputs(JObject toolDefinition)
        {
            if (toolDefinition["inputSchema"] is not JObject schema ||
                schema["properties"] is not JObject properties || properties.Count <= 1)
                return null;

            var required = new HashSet<string>(
                (schema["required"] as JArray)?.Values<string>().OfType<string>() ?? Enumerable.Empty<string>(),
                StringComparer.Ordinal);
            var modifiers = ActionEffectCatalog.GetModifierParams(toolDefinition);
            string name = toolDefinition["name"]?.ToString() ?? string.Empty;
            SecondarySets.TryGetValue(name, out var secondary);
            HashSet<string>? hidden = null;
            foreach (var property in properties.Properties())
            {
                if (required.Contains(property.Name) || (modifiers?.Contains(property.Name) ?? false)) continue;
                string? annotation = (property.Value as JObject)?[VisibilityAnnotationKey]?.ToString();
                bool isSecondary = string.Equals(annotation, "secondary", StringComparison.OrdinalIgnoreCase)
                    || (!string.Equals(annotation, "primary", StringComparison.OrdinalIgnoreCase)
                        && (secondary?.Contains(property.Name) ?? false));
                if (!isSecondary) continue;
                hidden ??= new HashSet<string>(StringComparer.Ordinal);
                hidden.Add(property.Name);
            }
            return hidden;
        }
    }
}
