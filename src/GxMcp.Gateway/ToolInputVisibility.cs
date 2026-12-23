using System;
using System.Collections.Generic;
using System.Linq;
using Newtonsoft.Json.Linq;

namespace GxMcp.Gateway
{
    internal enum InputVisibilityTier
    {
        Primary,
        Secondary
    }

    /// <summary>
    /// Declarative input visibility tiers for all 60 MCP tools.
    ///
    /// <para>
    /// Optional parameters classified as <see cref="InputVisibilityTier.Secondary"/> are omitted
    /// from compacted <c>tools/list</c> schemas by default so LLM clients pay a much smaller
    /// discovery and per-turn prompt cost. They remain intact in <c>tool_definitions.json</c>,
    /// <c>McpRouter</c> runtime validation, and <c>genexus://kb/tool-help/&lt;tool&gt;</c>.
    /// </para>
    ///
    /// <para>
    /// Invariants enforced unconditionally during resolution:
    /// <list type="bullet">
    ///   <item><description>Required properties are always <see cref="InputVisibilityTier.Primary"/>.</description></item>
    ///   <item><description>Every parameter referenced by an <see cref="ActionEffectCatalog"/> modifier is always <see cref="InputVisibilityTier.Primary"/>.</description></item>
    ///   <item><description>A tool's sole property is always <see cref="InputVisibilityTier.Primary"/>.</description></item>
    /// </list>
    /// </para>
    /// </summary>
    internal static class ToolInputVisibility
    {
        internal const string VisibilityAnnotationKey = "x-visibility";

        /// <summary>
        /// Cross-tool secondary optional parameters hidden by default unless a tool marks
        /// them primary (via <see cref="PrimaryOverrides"/> or inline <c>x-visibility: "primary"</c>)
        /// or they are protected by required/modifier/sole-parameter invariants.
        /// Categories: concurrency tokens, verification/rollback overrides, timeout/cap refinements,
        /// paging/verbosity refinements, and legacy/advanced identity aliases.
        /// </summary>
        internal static readonly IReadOnlySet<string> SharedSecondaryInputs = new HashSet<string>(StringComparer.Ordinal)
        {
            // Concurrency tokens & policies
            "expectedVersion",
            "baseVersion",
            "versionToken",
            "concurrencyPolicy",

            // Verification, validation & rollback overrides
            "rollbackOnFailure",
            "validationMode",
            "verifyRollback",
            "verifyMode",
            "requireObjectSave",
            "forceWrite",
            "visualVerify",
            "includePersistedText",
            "return_post_state",

            // Timeout, wait & cap refinements
            "estimated_seconds",
            "waitTimeoutMs",
            "waitForIndex",
            "timeoutMs",
            "timeoutSeconds",
            "buildPlanCap",
            "callerCap",
            "drainTimeoutMs",
            "perKbTimeoutMs",
            "maxConcurrency",
            "maxTotalResults",
            "maxSourceBytes",
            "maxCallers",
            "maxBytes",

            // Paging, projection & verbosity refinements
            "verbose",
            "axiCompact",
            "inline_read_top",
            "page",
            "pageSize",
            "page_size",
            "log_offset",
            "log_limit",
            "since",
            "until",
            "modifiedBefore",

            // Legacy aliases & verbose identity selectors
            "jobId",
            "partName",
            "outputDirectory",
            "includeReferences",
            "entityKey"
        };

        /// <summary>
        /// Per-tool overrides that keep a <see cref="SharedSecondaryInputs"/> parameter visible
        /// as <see cref="InputVisibilityTier.Primary"/>.
        /// </summary>
        internal static readonly IReadOnlyDictionary<string, string[]> PrimaryOverrides =
            new Dictionary<string, string[]>(StringComparer.OrdinalIgnoreCase)
            {
                ["genexus_whoami"] = new[] { "verbose" }
            };

        private static readonly Dictionary<string, HashSet<string>> PrimaryOverrideSets =
            PrimaryOverrides.ToDictionary(
                kvp => kvp.Key,
                kvp => new HashSet<string>(kvp.Value, StringComparer.Ordinal),
                StringComparer.OrdinalIgnoreCase);

        /// <summary>
        /// Per-tool secondary optional parameters beyond <see cref="SharedSecondaryInputs"/>.
        /// Never list a required parameter, the sole parameter of an action, or a parameter
        /// referenced by <see cref="ActionEffectCatalog"/> modifiers.
        /// </summary>
        internal static readonly IReadOnlyDictionary<string, string[]> ToolSecondaryInputs =
            new Dictionary<string, string[]>(StringComparer.OrdinalIgnoreCase)
            {
                // Largest multi-action tools
                ["genexus_wwp"] = new[]
                {
                    "variableReference", "expectedVersions", "basicType", "length",
                    "icon", "description", "buttonClass", "fromGroup",
                    "includeInPanel", "panelTitle", "numberOfColumns", "controlKind",
                    "webComponentLoad", "trigger", "controlType", "deleteAction",
                    "gridName", "popup", "offset", "limit", "after"
                },
                ["genexus_lifecycle"] = new[]
                {
                    "fastIncremental", "skipFullDeploy", "freshness", "compact",
                    "includeCallees", "callers", "wait_seconds", "observedTargetIds",
                    "observedRevision", "verification", "confirmed"
                },
                ["genexus_io"] = new[]
                {
                    "includeModuleMetadata", "includeModulePackages", "includeTableProjections",
                    "indentString", "importMissingReferences", "forceSave", "skip",
                    "stopOnError", "intervalMs", "initialSync", "full", "relativeRoot",
                    "ignore", "pathPrefix", "includeChildren", "includeBase64", "async"
                },
                ["genexus_edit"] = new[]
                {
                    "indentation", "scope", "contentPath", "expectedCount",
                    "replaceAll", "autoDeclareVariables", "async", "module"
                },
                ["genexus_create"] = new[]
                {
                    "objectType", "parentPath", "decimals", "signed", "enumValues",
                    "firstItem", "firstItemType", "includePatternInstance", "validate"
                },
                ["genexus_layout"] = new[]
                {
                    "x", "y", "controlType", "font", "fontName", "fontSize",
                    "alignment", "picture", "after", "below", "appendPrintToSource", "limit"
                },
                ["genexus_db"] = new[]
                {
                    "dataStore", "dataStoreAlias", "databaseManagedFields", "expectedCount",
                    "includeSubordinated", "levelNumber", "includeExecutionPlan",
                    "includeIndexAdvisor", "format", "rows", "deep"
                },
                ["genexus_variable"] = new[]
                {
                    "newTypeName", "dataType", "length", "decimals",
                    "dimensions", "dimensionSizes", "async", "description"
                },
                ["genexus_structure"] = new[]
                {
                    "levelPath", "after", "position", "module"
                },
                ["genexus_apply_pattern"] = new[]
                {
                    "visibleWhen", "icon", "description", "confirmation",
                    "confirmTitle", "settings", "validate", "selection",
                    "enabledWhen", "position"
                },
                ["genexus_properties"] = new[]
                {
                    "targetModule", "folder", "module", "destKind",
                    "reconcileTimedOutWrite", "refresh", "projection", "expressions"
                },
                ["genexus_versioning"] = new[]
                {
                    "context", "discard", "async", "last", "snapshot"
                },

                // Remaining multi-action and single-action tools
                ["genexus_kb"] = new[]
                {
                    "driver", "installationPath", "dbServer", "dbName", "dbUser",
                    "dbPassword", "template", "sdkPath", "major", "openAfterCreate", "persist"
                },
                ["genexus_api"] = new[]
                {
                    "content", "pathPrefix", "title", "version", "operation"
                },
                ["genexus_gxserver"] = new[]
                {
                    "apply", "async", "runTests", "limit", "strategy"
                },
                ["genexus_module"] = new[]
                {
                    "preserveConfiguration", "serverType", "filter"
                },
                ["genexus_workwith"] = new[]
                {
                    "condition", "description", "domain", "default", "level", "caption"
                },
                ["genexus_browser"] = new[]
                {
                    "launcher", "waitMs", "inlineImage", "diffBaseline",
                    "fill", "click", "auth", "emulate", "network", "parms", "browsers"
                },
                ["genexus_telemetry"] = new[]
                {
                    "filterCorrelation", "grep", "tail", "severity", "last", "n", "top"
                },
                ["genexus_edit_form"] = new[]
                {
                    "format", "position", "legend"
                },
                ["genexus_data_view"] = new[]
                {
                    "dataStore", "schema", "updatable"
                },
                ["genexus_refactor"] = new[]
                {
                    "type", "controlAttribute"
                },
                ["genexus_search_source"] = new[]
                {
                    "startIndex", "caseSensitive", "includeComments",
                    "argMatches", "fields", "maxResults"
                },
                ["genexus_query"] = new[]
                {
                    "domainFilter", "cursors", "exactMatch"
                },
                ["genexus_k2b_designer"] = new[]
                {
                    "index"
                },
                ["genexus_analyze"] = new[]
                {
                    "format", "top"
                },
                ["genexus_wire"] = new[]
                {
                    "token_budget", "full", "dir", "format"
                },
                ["genexus_list_objects"] = new[]
                {
                    "filter", "parentPath", "projection", "offset"
                },
                ["genexus_kb_version"] = new[]
                {
                    "offset", "limit", "backupModel", "includeEnvironments",
                    "autoUpdate", "parentVersion"
                },
                ["genexus_transfer"] = new[]
                {
                    "async", "type", "includeDependencies"
                },
                ["genexus_connection_recover"] = new[]
                {
                    "guid", "path", "part", "type"
                },
                ["genexus_edit_and_build"] = new[]
                {
                    "validate", "buildIncludeCallees"
                },
                ["genexus_memory"] = new[]
                {
                    "type", "tags"
                },
                ["genexus_impact"] = new[]
                {
                    "maxDepth", "maxNodes", "typeFilter"
                },
                ["genexus_recipe"] = new[]
                {
                    "windowMinutes", "minRepetitions"
                },
                ["genexus_read"] = new[]
                {
                    "ifUnchangedSince", "refresh", "offset", "limit"
                },
                ["genexus_inspect"] = new[]
                {
                    "projection"
                },
                ["genexus_security"] = new[]
                {
                    "guid", "path"
                },
                ["genexus_merge"] = new[]
                {
                    "mode", "ignoreConflicts"
                },
                ["genexus_object_context"] = new[]
                {
                    "maxDepth", "maxNodes"
                },
                ["genexus_gam"] = new[]
                {
                    "forceTableCreation"
                },
                ["genexus_run_object"] = new[]
                {
                    "gamSession"
                },
                ["genexus_worker_reload"] = new[]
                {
                    "kb"
                },
                ["genexus_kb_diff"] = new[]
                {
                    "maxObjects"
                },
                ["genexus_sdk_probe"] = new[]
                {
                    "outputDir"
                },
                ["genexus_dfd"] = new[]
                {
                    "maxDepth"
                },
                ["genexus_worker_pool"] = new[]
                {
                    "count"
                }
            };

        private static readonly Dictionary<string, HashSet<string>> ToolSecondaryInputSets =
            ToolSecondaryInputs.ToDictionary(
                kvp => kvp.Key,
                kvp => new HashSet<string>(kvp.Value, StringComparer.Ordinal),
                StringComparer.OrdinalIgnoreCase);

        /// <summary>
        /// Resolves the set of top-level property names to hide for <paramref name="toolDefinition"/>,
        /// or <c>null</c> when all properties remain visible.
        /// </summary>
        internal static HashSet<string>? ResolveHiddenInputs(JObject toolDefinition)
        {
            if (toolDefinition["inputSchema"] is not JObject schema) return null;
            if (schema["properties"] is not JObject properties || properties.Count == 0) return null;

            string? toolName = toolDefinition["name"]?.ToString();

            HashSet<string>? required = null;
            if (schema["required"] is JArray reqArray && reqArray.Count > 0)
            {
                required = new HashSet<string>(StringComparer.Ordinal);
                for (int i = 0; i < reqArray.Count; i++)
                {
                    string? name = reqArray[i]?.ToString();
                    if (!string.IsNullOrEmpty(name)) required.Add(name!);
                }
            }

            // Never hide a tool's sole property when there are no required inputs.
            if (properties.Count == 1 && (required == null || required.Count == 0))
            {
                return null;
            }

            HashSet<string>? modifierParams = ActionEffectCatalog.GetModifierParams(toolDefinition);

            HashSet<string>? primaryOverrides = !string.IsNullOrEmpty(toolName)
                && PrimaryOverrideSets.TryGetValue(toolName!, out var overrides)
                ? overrides
                : null;

            HashSet<string>? toolSecondary = !string.IsNullOrEmpty(toolName)
                && ToolSecondaryInputSets.TryGetValue(toolName!, out var secondary)
                ? secondary
                : null;

            HashSet<string>? hidden = null;
            for (JToken? child = properties.First; child != null; child = child.Next)
            {
                if (child is not JProperty prop) continue;
                string propName = prop.Name;

                if (required != null && required.Contains(propName)) continue;
                if (modifierParams != null && modifierParams.Contains(propName)) continue;

                InputVisibilityTier tier = ClassifyProperty(propName, prop.Value as JObject, primaryOverrides, toolSecondary);
                if (tier == InputVisibilityTier.Secondary)
                {
                    hidden ??= new HashSet<string>(StringComparer.Ordinal);
                    hidden.Add(propName);
                }
            }

            return hidden;
        }

        private static InputVisibilityTier ClassifyProperty(
            string propName,
            JObject? propSchema,
            HashSet<string>? primaryOverrides,
            HashSet<string>? toolSecondary)
        {
            if (propSchema != null
                && propSchema[VisibilityAnnotationKey] is JValue visValue
                && visValue.Type == JTokenType.String
                && visValue.Value is string visText)
            {
                if (string.Equals(visText, "primary", StringComparison.OrdinalIgnoreCase))
                    return InputVisibilityTier.Primary;
                if (string.Equals(visText, "secondary", StringComparison.OrdinalIgnoreCase))
                    return InputVisibilityTier.Secondary;
            }

            if (primaryOverrides != null && primaryOverrides.Contains(propName))
                return InputVisibilityTier.Primary;

            if (toolSecondary != null && toolSecondary.Contains(propName))
                return InputVisibilityTier.Secondary;

            if (SharedSecondaryInputs.Contains(propName))
                return InputVisibilityTier.Secondary;

            return InputVisibilityTier.Primary;
        }
    }
}
