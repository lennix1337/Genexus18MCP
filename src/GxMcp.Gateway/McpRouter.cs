using System;
using System.Threading;
using System.Threading.Tasks;
using Newtonsoft.Json.Linq;
using System.Collections.Generic;
using System.Linq;
using System.IO;
using System.Reflection;
using GxMcp.Gateway.Routers;

namespace GxMcp.Gateway
{
    internal sealed class McpRouterError
    {
        public McpRouterError(int code, string message, JObject? data = null)
        {
            Code = code;
            Message = message;
            Data = data;
        }

        public int Code { get; }
        public string Message { get; }
        public JObject? Data { get; }
    }

    public class McpRouter
    {
        public static readonly string ServerVersion = ResolveServerVersion();
        // Keep the legacy default for initialize-based clients while also serving
        // the sessionless per-request metadata protocol. A client that explicitly
        // asks for the modern revision is negotiated onto it; old clients continue
        // to receive the 2025-11-25 handshake shape.
        public const string ModernProtocolVersion = "2026-07-28";
        public const string SupportedProtocolVersion = "2025-11-25";

        /// <summary>
        /// Cache lifetime for a static document or discovery listing: an hour,
        /// publicly cacheable. Everything the Gateway serves that is a function of
        /// the installed software rather than of live state uses this - tools/list,
        /// prompts/list, resources/list, resources/templates/list, server discover
        /// and the doc resources. It was written as the bare literal <c>3600000</c>
        /// in eight places, and a client reads it, so it is a wire-visible
        /// contract; one constant keeps that from becoming eight independent
        /// decisions.
        /// </summary>
        private const int PublicResourceTtlMs = 3600000;

        /// <summary>
        /// Cache lifetime for a resource that reflects live state, and private so a
        /// client cannot serve it from a shared cache. Health is the only one:
        /// caching it for an hour would report a stale Gateway.
        /// </summary>
        private const int LiveResourceTtlMs = 1000;

        private static string ResolveServerVersion()
        {
            // Prefer the InformationalVersion (set in the csproj via <InformationalVersion>),
            // fall back to FileVersion, then AssemblyVersion. release.ps1 keeps the csproj
            // in sync with package.json so this surface always matches the published build.
            var asm = Assembly.GetExecutingAssembly();
            try
            {
                var info = asm.GetCustomAttribute<AssemblyInformationalVersionAttribute>()?.InformationalVersion;
                if (!string.IsNullOrWhiteSpace(info))
                {
                    int plus = info.IndexOf('+');
                    return plus > 0 ? info.Substring(0, plus) : info;
                }
                var file = asm.GetCustomAttribute<AssemblyFileVersionAttribute>()?.Version;
                if (!string.IsNullOrWhiteSpace(file)) return file;
                var name = asm.GetName().Version;
                if (name != null) return name.ToString(3);
            }
            catch { }
            return "0.0.0";
        }

        private static readonly string[] _objectParts = { "Source", "Rules", "Events", "Variables", "Structure", "Layout", "WebForm", "PatternInstance", "PatternVirtual" };
        private static readonly string[] _analysisIncludes = { "metadata", "variables", "signature", "structure" };
        private static readonly string[] _targetLanguages = { "CSharp", "TypeScript", "Java", "Python" };
        private static readonly string[] _visualSurfaces = { "Layout", "WebForm", "PatternInstance", "PatternVirtual" };
        private static readonly IReadOnlyDictionary<string, PromptDefinition> _promptDefinitions = BuildPromptDefinitions();
        private static readonly string[] _promptNames = _promptDefinitions.Keys.ToArray();
        private static readonly List<IMcpModuleRouter> _routers;
        private static Dictionary<string, IMcpModuleRouter> _routerByTool = new Dictionary<string, IMcpModuleRouter>(StringComparer.OrdinalIgnoreCase);
        private static HashSet<string> _declaredToolNames = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        private static Dictionary<string, JObject> _toolDefinitionsByName = new Dictionary<string, JObject>(StringComparer.OrdinalIgnoreCase);
        private static HashSet<string> _toolsWithOutputSchema = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        private static JArray _toolDefinitions = new JArray();
        private static JObject? _cachedToolsListResponse;
        private static readonly System.Collections.Concurrent.ConcurrentDictionary<string, JObject> _cachedProfileResponses =
            new System.Collections.Concurrent.ConcurrentDictionary<string, JObject>(StringComparer.OrdinalIgnoreCase);
        private static readonly object _cachedResourcesListResponse = BuildResourcesListResponse();
        private static readonly object _cachedResourceTemplatesListResponse = BuildResourceTemplatesListResponse();
        private static readonly object _cachedPromptsListResponse = new
        {
            resultType = "complete",
            prompts = BuildPromptCatalog(),
            ttlMs = PublicResourceTtlMs,
            cacheScope = "public"
        };
        // PERFORMANCE (G-B3): hot-reload tool_definitions.json without restarting the gateway.
        // The watcher is kept in a static field so it is rooted for the lifetime of the process.
        // Debounced with a System.Threading.Timer because editors (e.g. VS Code) often fire
        // multiple Changed events for a single save.
        private static FileSystemWatcher? _toolDefinitionsWatcher;
        private static System.Threading.Timer? _toolDefinitionsReloadTimer;
        private static readonly object _toolDefinitionsReloadLock = new object();

        private sealed class PromptArgumentDefinition
        {
            public PromptArgumentDefinition(string name, string description, bool required, params string[] allowedValues)
            {
                Name = name;
                Description = description;
                Required = required;
                AllowedValues = allowedValues?.Where(value => !string.IsNullOrWhiteSpace(value)).ToArray() ?? Array.Empty<string>();
            }

            public string Name { get; }
            public string Description { get; }
            public bool Required { get; }
            public string[] AllowedValues { get; }
        }

        private sealed class PromptDefinition
        {
            public PromptDefinition(string name, string description, Func<JObject, string> buildMessage, params PromptArgumentDefinition[] arguments)
            {
                Name = name;
                Description = description;
                BuildMessage = buildMessage;
                Arguments = arguments ?? Array.Empty<PromptArgumentDefinition>();
            }

            public string Name { get; }
            public string Description { get; }
            public PromptArgumentDefinition[] Arguments { get; }
            public Func<JObject, string> BuildMessage { get; }
        }

        static McpRouter()
        {
            _routers = new List<IMcpModuleRouter>
            {
                new SearchRouter(),
                new ObjectRouter(),
                new AnalyzeRouter(),
                new SystemRouter(),
                new OperationsRouter(),
                // Wave-3 doc-flagged long-term / speculative items. Schema only;
                // every tool dispatches to FutureItemStub.Deferred in the worker.
                new FutureItemRouter()
            };

            LoadToolDefinitions();
            SetupToolDefinitionsWatcher();
            AssertNoDuplicateRouterCoverage();
        }

        // v2.6.6 router-dup guard: each tool must be claimed by AT MOST one router.
        // The router list is iterated in order and the first non-null return wins, so
        // a duplicate doesn't fail at runtime — it silently strips fields that the
        // losing router would have forwarded. The genexus_history live bug (Stream H
        // forwarded `discard`/`part`/`snapshot` in OperationsRouter but SystemRouter
        // had a legacy duplicate that ran first and dropped them) cost us a release
        // pass. Detecting at startup turns the bug class into a fail-fast.
        private static void AssertNoDuplicateRouterCoverage()
        {
            try
            {
                if (_toolDefinitions == null || _toolDefinitions.Count == 0) return;
                var duplicates = new List<string>();
                var routerByTool = new Dictionary<string, IMcpModuleRouter>(StringComparer.OrdinalIgnoreCase);
                foreach (var def in _toolDefinitions.OfType<JObject>())
                {
                    string? toolName = def["name"]?.ToString();
                    if (string.IsNullOrEmpty(toolName)) continue;
                    int hits = 0;
                    var claimers = new List<string>();
                    IMcpModuleRouter? claimingRouter = null;
                    foreach (var router in _routers)
                    {
                        try
                        {
                            // empty JObject probe — safer than null; routers that gate on
                            // required args will return null without throwing.
                            object? result = router.ConvertToolCall(toolName, new JObject());
                            if (result != null)
                            {
                                hits++;
                                claimers.Add(router.GetType().Name);
                                claimingRouter = router;
                            }
                        }
                        catch { /* throwing router doesn't claim the tool */ }
                    }
                    if (hits > 1)
                    {
                        duplicates.Add(toolName + " → " + string.Join(", ", claimers));
                    }
                    else if (hits == 1 && claimingRouter != null)
                    {
                        routerByTool[toolName] = claimingRouter;
                    }
                }
                if (duplicates.Count > 0)
                {
                    string msg = "[McpRouter] FATAL: duplicate router coverage detected. "
                               + "Each tool must be claimed by exactly one router. Offenders: "
                               + string.Join(" | ", duplicates);
                    Program.Log(msg);
                    throw new InvalidOperationException(msg);
                }
                _routerByTool = routerByTool;
                Program.Log($"[McpRouter] Router-dup guard OK ({_toolDefinitions.Count} tools, {_routers.Count} routers, {_routerByTool.Count} mapped).");
            }
            catch (InvalidOperationException) { throw; }
            catch (Exception ex)
            {
                Program.Log("[McpRouter] router-dup guard self-check failed: " + ex.Message);
            }
        }

        // NOTE: this is the THIRD way the Gateway looks for tool_definitions.json.
            // GatewayArgsValidator and ToolIdentity both go through
            // ToolDefinitionsLocator.Locate(), which checks beside the assembly and
            // then walks up eight parent directories for the dev/test layouts.
            // This one checks beside the executing assembly ONLY, with no walk-up.
            //
            // Left as it is deliberately. Pointing it at the shared locator would
            // change where it finds the file in any layout where the JSON is not
            // next to the binary - it would start loading schemas there instead of
            // logging "not found" - which is a behaviour change, not a
            // consolidation. Worth deciding deliberately: as it stands, a dev or
            // test run with the JSON only under the project loads no tool
            // definitions at all here while argument validation and tool identity
            // both still work, so the Gateway can serve tools it will not validate.
            private static void LoadToolDefinitions()
        {
            try
            {
                string exeDir = Path.GetDirectoryName(Assembly.GetExecutingAssembly().Location) ?? "";
                string defPath = Path.Combine(exeDir, "tool_definitions.json");
                if (File.Exists(defPath))
                {
                    // Share the parsed + compatibility-patched JArray with GatewayArgsValidator
                    // and ToolIdentity via ToolDefinitionsLocator so startup only parses
                    // tool_definitions.json once while preserving McpRouter's beside-assembly lookup.
                    var parsed = ToolDefinitionsLocator.GetOrLoadDefinitions(defPath);
                    if (parsed == null)
                    {
                        string json = File.ReadAllText(defPath);
                        parsed = JArray.Parse(json);
                        ToolSchemaCompatibility.Apply(parsed);
                    }
                    // MCP clients cache tools/list aggressively; deterministic ordering
                    // keeps discovery diffs stable and avoids model-visible churn when
                    // the source JSON is edited in a different order.
                    _toolDefinitions = new JArray(parsed.OfType<JObject>()
                        .OrderBy(definition => definition["name"]?.ToString() ?? string.Empty, StringComparer.Ordinal));
                    var declaredToolNames = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                    var toolDefsByName = new Dictionary<string, JObject>(_toolDefinitions.Count, StringComparer.OrdinalIgnoreCase);
                    var toolsWithOutputSchema = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                    foreach (var definition in _toolDefinitions.OfType<JObject>())
                    {
                        string? defName = definition["name"]?.ToString();
                        if (string.IsNullOrEmpty(defName)) continue;
                        declaredToolNames.Add(defName);
                        if (!toolDefsByName.ContainsKey(defName))
                            toolDefsByName[defName] = definition;
                        if (definition["outputSchema"] != null)
                            toolsWithOutputSchema.Add(defName);
                    }
                    _declaredToolNames = declaredToolNames;
                    _toolDefinitionsByName = toolDefsByName;
                    _toolsWithOutputSchema = toolsWithOutputSchema;
                    _cachedToolsListResponse = null;
                    _cachedProfileResponses.Clear();
                    _adaptiveListResponses.Clear();
                    ToolProfileFilter.InvalidateCache();
                    Program.Log($"[McpRouter] Loaded {_toolDefinitions.Count} tool definitions from JSON.");
                }
                else
                {
                    Program.Log($"[McpRouter] ERROR: tool_definitions.json not found at {defPath}");
                }
            }
            catch (Exception ex)
            {
                Program.Log($"[McpRouter] ERROR loading tool definitions: {ex.Message}");
            }
        }

        internal static JObject? FindToolDefinitionForHelp(string toolName)
        {
            if (string.IsNullOrWhiteSpace(toolName)) return null;

            string lookupName = toolName;
            if (!_declaredToolNames.Contains(lookupName)
                && TryRewriteLegacyTool(toolName, null, out string canonicalName, out _))
            {
                lookupName = canonicalName;
            }

            return _toolDefinitionsByName.TryGetValue(lookupName, out var definition) ? definition : null;
        }

        internal static bool ToolDeclaresOutputSchema(string? toolName)
        {
            if (string.IsNullOrWhiteSpace(toolName)) return false;

            string lookupName = toolName!;
            if (!_declaredToolNames.Contains(lookupName)
                && TryRewriteLegacyTool(toolName!, null, out string canonicalName, out _))
            {
                lookupName = canonicalName;
            }

            return _toolsWithOutputSchema.Contains(lookupName);
        }

        private static void SetupToolDefinitionsWatcher()
        {
            try
            {
                string exeDir = Path.GetDirectoryName(Assembly.GetExecutingAssembly().Location) ?? "";
                if (string.IsNullOrEmpty(exeDir) || !Directory.Exists(exeDir)) return;

                _toolDefinitionsWatcher = new FileSystemWatcher(exeDir, "tool_definitions.json")
                {
                    NotifyFilter = NotifyFilters.LastWrite | NotifyFilters.Size | NotifyFilters.CreationTime
                };

                FileSystemEventHandler onChange = (_, __) =>
                {
                    // PERFORMANCE (G-B3): coalesce a burst of events into a single reload 500ms later.
                    lock (_toolDefinitionsReloadLock)
                    {
                        _toolDefinitionsReloadTimer?.Dispose();
                        _toolDefinitionsReloadTimer = new System.Threading.Timer(_ =>
                        {
                            try
                            {
                                ToolDefinitionsLocator.ClearCache();
                                LoadToolDefinitions();
                            }
                            catch (Exception ex)
                            {
                                Program.Log($"[McpRouter] tool_definitions reload failed: {ex.Message}");
                            }
                        }, null, 500, System.Threading.Timeout.Infinite);
                    }
                };

                _toolDefinitionsWatcher.Changed += onChange;
                _toolDefinitionsWatcher.Created += onChange;
                _toolDefinitionsWatcher.Renamed += (_, e) => onChange(_, e);
                _toolDefinitionsWatcher.EnableRaisingEvents = true;
            }
            catch (Exception ex)
            {
                Program.Log($"[McpRouter] FileSystemWatcher setup failed: {ex.Message}");
            }
        }

        public const string McpAxiSchemaVersion = "mcp-axi/2";

        // Fix 6d: known MCP protocol versions this server supports (oldest → newest).
        public static readonly string[] KnownProtocolVersions =
        {
            "2024-11-05",
            "2025-03-26",
            "2025-06-18",
            "2025-11-25",
            ModernProtocolVersion
        };

        internal static bool IsModernProtocolVersion(string? version)
        {
            return string.Equals(version, ModernProtocolVersion, StringComparison.Ordinal);
        }

        internal static string? GetRequestProtocolVersion(JObject request)
        {
            var parameters = request["params"] as JObject;
            return parameters?["protocolVersion"]?.ToString()
                ?? (parameters?["_meta"] as JObject)?["io.modelcontextprotocol/protocolVersion"]?.ToString();
        }

        internal static bool IsModernRequest(JObject request)
        {
            return IsModernProtocolVersion(GetRequestProtocolVersion(request));
        }

        internal static string NegotiateProtocolVersion(string? clientRequestedVersion)
        {
            return !string.IsNullOrEmpty(clientRequestedVersion)
                && Array.IndexOf(KnownProtocolVersions, clientRequestedVersion) >= 0
                ? clientRequestedVersion
                : SupportedProtocolVersion;
        }

        private static JObject BuildInitializeResponse(string? clientRequestedVersion = null)
        {
            // Echo the client's requested version if it is one we support; otherwise
            // keep initialize-based clients on the legacy session protocol. The modern
            // HTTP revision is discovered through server/discover instead.
            string negotiatedVersion = NegotiateProtocolVersion(clientRequestedVersion);

            var removed = new JArray();
            foreach (var kvp in RemovedToolsRegistry.Map)
            {
                removed.Add(new JObject
                {
                    ["name"] = kvp.Key,
                    ["replacedBy"] = kvp.Value.ReplacedBy,
                    ["argHint"] = kvp.Value.ArgHint
                });
            }

            return new JObject
            {
                ["protocolVersion"] = negotiatedVersion,
                ["capabilities"] = new JObject
                {
                    ["prompts"] = new JObject { ["listChanged"] = false },
                    ["tools"] = new JObject { ["listChanged"] = true },
                    ["resources"] = new JObject { ["listChanged"] = true, ["subscribe"] = true },
                    ["logging"] = new JObject(),
                    ["completion"] = new JObject()
                },
                ["serverInfo"] = new JObject
                {
                    ["name"] = "genexus-mcp-server",
                    ["version"] = ServerVersion
                },
                ["instructions"] = ServerInstructions.ForActiveProfile(),
                ["_meta"] = new JObject
                {
                    ["schemaVersion"] = McpAxiSchemaVersion,
                    ["removedTools"] = removed
                }
            };
        }

        private static JObject BuildServerDiscoverResponse(JObject request)
        {
            bool modern = IsModernRequest(request);
            var extensions = new JObject { ["io.modelcontextprotocol/tasks"] = new JObject() };
            // SEP-2640 targets 2026-07-28 and newer, which use discovery rather than initialize.
            if (modern) extensions[McpSkillsProtocol.Capability] = new JObject();
            bool files = modern && McpFileUploadsProtocol.DeclaresSupport(request);
            if (files)
                extensions[McpFileUploadsProtocol.Capability] = new JObject { ["maxInlineBytes"] = McpFileUploadsProtocol.MaxInlineBytes };

            return new JObject
            {
                ["resultType"] = "complete",
                ["supportedVersions"] = new JArray(KnownProtocolVersions),
                ["capabilities"] = new JObject
                {
                    ["tools"] = new JObject { ["listChanged"] = true },
                    ["resources"] = new JObject { ["listChanged"] = true, ["subscribe"] = true },
                    ["prompts"] = new JObject { ["listChanged"] = false },
                    ["logging"] = new JObject(),
                    ["completion"] = new JObject(),
                    ["extensions"] = extensions
                },
                ["_meta"] = new JObject
                {
                    ["io.modelcontextprotocol/serverInfo"] = new JObject
                    {
                        ["name"] = "genexus-mcp-server",
                        ["version"] = ServerVersion
                    }
                },
                ["instructions"] = ServerInstructions.ForActiveProfile(),
                ["profiles"] = new JArray("exploration", "safe-edit", "ui", "build", "versioning", "deploy"),
                ["ttlMs"] = files ? 0 : PublicResourceTtlMs,
                ["cacheScope"] = files ? "private" : "public"
            };
        }

        // At most 2^groups entries (one per combination of enabled groups).
        private static readonly System.Collections.Concurrent.ConcurrentDictionary<string, JObject> _adaptiveListResponses =
            new System.Collections.Concurrent.ConcurrentDictionary<string, JObject>(StringComparer.Ordinal);

        /// <summary>tools/list for the adaptive profile: core + meta tool + the session's enabled groups.</summary>
        internal static JObject BuildAdaptiveToolsList(IReadOnlyCollection<string> enabledGroups, bool sessionScoped = true)
        {
            string key = (sessionScoped ? "session:" : "stateless:") + string.Join(",", enabledGroups);
            return _adaptiveListResponses.GetOrAdd(key, _ => new JObject
            {
                ["resultType"] = "complete",
                ["tools"] = ToolProfileFilter.FilterAdaptive(_toolDefinitions, AdaptiveTools.ToolsOf(enabledGroups)),
                ["profile"] = AdaptiveTools.ProfileName,
                ["ttlMs"] = sessionScoped ? 0 : PublicResourceTtlMs,
                ["cacheScope"] = sessionScoped ? "private" : "public"
            });
        }

        private static JObject BuildToolsListResponse()
        {
            string activeProfile = ToolProfileFilter.ResolveActiveProfile(Program.ActiveConfig?.Server?.ToolProfile);
            if (string.IsNullOrEmpty(activeProfile) || activeProfile == "all")
            {
                return _cachedToolsListResponse ??= new JObject
                {
                    ["resultType"] = "complete",
                    ["tools"] = ToolProfileFilter.GetOrCreateFiltered(_toolDefinitions, "all"),
                    ["ttlMs"] = PublicResourceTtlMs,
                    ["cacheScope"] = "public"
                };
            }
            return _cachedProfileResponses.GetOrAdd(activeProfile, p => new JObject
            {
                ["resultType"] = "complete",
                ["tools"] = ToolProfileFilter.GetOrCreateFiltered(_toolDefinitions, p),
                ["profile"] = p,
                ["ttlMs"] = PublicResourceTtlMs,
                ["cacheScope"] = "public"
            });
        }

        public static object? Handle(JObject request) => Handle(request, null);

        internal static object? Handle(JObject request, McpSkillsProtocol? skills)
        {
            string? method = request["method"]?.ToString();
            switch (method)
            {
                case "initialize":
                    {
                        // Modern protocol revisions replaced the initialize/session
                        // handshake with per-request metadata and server/discover.
                        // Returning null lets the normal JSON-RPC method-not-found path
                        // produce the deterministic stdio error; HTTP applies its 404
                        // binding-specific status before dispatching here.
                        if (IsModernRequest(request)) return null;
                        string? clientVersion = (request["params"] as JObject)?["protocolVersion"]?.ToString();
                        return BuildInitializeResponse(clientVersion);
                    }
                case "server/discover":
                    return BuildServerDiscoverResponse(request);
                case "skills/list" when IsModernRequest(request):
                    return (skills ?? McpSkillsProtocol.Current).List(request);
                case "skills/get" when IsModernRequest(request):
                    return (skills ?? McpSkillsProtocol.Current).Get(request);
                case "tools/list":
                    return McpFileUploadsProtocol.ProjectToolsList(request, BuildToolsListResponse());
                case "resources/list":
                    return _cachedResourcesListResponse;
                case "resources/read":
                    return BuildSkillResourceResponse(request, skills) ?? BuildStaticResourceResponse(request, skills);
                case "resources/templates/list":
                    return _cachedResourceTemplatesListResponse;
                case "resources/subscribe":
                    {
                        var uri = (request["params"] as JObject)?["uri"]?.ToString();
                        return new
                        {
                            resultType = "complete",
                            subscribed = true,
                            uri = uri
                        };
                    }
                case "resources/unsubscribe":
                    {
                        var uri = (request["params"] as JObject)?["uri"]?.ToString();
                        return new
                        {
                            resultType = "complete",
                            subscribed = false,
                            uri = uri
                        };
                    }
                case "completion/complete":
                    return HandleCompletion(request);
                case "prompts/list":
                    return _cachedPromptsListResponse;
                case "prompts/get":
                    return BuildPromptResponse(request);
                case "logging/setLevel":
                    {
                        string? level = (request["params"] as JObject)?["level"]?.ToString();
                        if (!Program.TrySetMinimumLogLevel(level))
                        {
                            return new McpRouterError(
                                -32602,
                                $"Unknown logging level '{level}'. Use one of: debug, info, notice, warning, error, critical, alert, emergency.",
                                new JObject { ["level"] = level });
                        }
                        return new { resultType = "complete" };
                    }
                case "ping":
                    return new { resultType = "complete" };
                default:
                    return null;
            }
        }

        private static object HandleCompletion(JObject request)
        {
            var paramsObj = request["params"] as JObject;
            var argument = paramsObj?["argument"] as JObject;
            string argumentName = argument?["name"]?.ToString() ?? "";
            string currentValue = argument?["value"]?.ToString() ?? "";
            string refType = paramsObj?["ref"]?["type"]?.ToString() ?? "";
            string refName = paramsObj?["ref"]?["name"]?.ToString() ?? "";
            string uriTemplate = paramsObj?["ref"]?["uriTemplate"]?.ToString() ?? "";

            IEnumerable<string> values = Enumerable.Empty<string>();

            if (argumentName == "part")
            {
                values = _objectParts;
            }
            else if (argumentName == "action")
            {
                // Prefer the published schema over a hand-maintained action list so
                // completion cannot drift when a new umbrella action is added.
                string toolName = refName;
                var tool = _toolDefinitions
                    .OfType<JObject>()
                    .FirstOrDefault(item => string.Equals(item["name"]?.ToString(), toolName, StringComparison.OrdinalIgnoreCase));
                values = tool?["inputSchema"]?["properties"]?["action"]?["enum"] is JArray actions
                    ? actions.Values<string>().OfType<string>().Where(value => !string.IsNullOrWhiteSpace(value))
                    : refName == "genexus_asset"
                        ? new[] { "find", "read", "write" }
                        : Enumerable.Empty<string>();
            }
            // v2.8.0 (S1) — autocomplete object names from the cached index.
            // 'name' / 'target' / 'targets' all carry object references in
            // various tools; offer the same shortlist. Falls back to empty
            // when the index hasn't warmed yet.
            else if (argumentName == "name" || argumentName == "target" || argumentName == "targets")
            {
                // Plan 038: completion/complete runs outside ProcessMcpRequest's per-tool
                // dispatch, but _currentKb is still resolved for this request by the time
                // McpRouter.Handle runs (set earlier in ProcessMcpRequest) — reuse it so
                // suggestions come from the right KB's name→type map.
                string? kbAlias = Program.GetCurrentKb()?.NormalizedAlias;
                values = string.IsNullOrEmpty(kbAlias)
                    ? Enumerable.Empty<string>()
                    : AutoTypeInjector.CompleteName(kbAlias!, currentValue, cap: 25);
            }
            else if (argumentName == "attribute" || argumentName == "attributeName")
            {
                string? kbAlias = Program.GetCurrentKb()?.NormalizedAlias;
                values = string.IsNullOrEmpty(kbAlias)
                    ? Enumerable.Empty<string>()
                    : AutoTypeInjector.CompleteNameByType(kbAlias!, currentValue, "Attribute", cap: 25);
            }
            else if (argumentName == "module" || argumentName == "moduleName")
            {
                string? kbAlias = Program.GetCurrentKb()?.NormalizedAlias;
                values = string.IsNullOrEmpty(kbAlias)
                    ? Enumerable.Empty<string>()
                    : AutoTypeInjector.CompleteNameByType(kbAlias!, currentValue, "Module", cap: 25);
            }
            else if (argumentName == "environment" || argumentName == "environmentName")
            {
                string? activeEnvironment = Program.GetCurrentKb()?.ActiveEnvironment;
                values = string.IsNullOrWhiteSpace(activeEnvironment)
                    ? Enumerable.Empty<string>()
                    : new[] { activeEnvironment };
            }
            else if (argumentName == "language" || argumentName == "targetLanguage")
            {
                values = _targetLanguages;
            }
            else if (argumentName == "include")
            {
                values = _analysisIncludes;
            }
            else if (argumentName == "prompt")
            {
                values = _promptNames;
            }
            else if (refType == "ref/resource")
            {
                if (uriTemplate.Contains("/part/{part}", StringComparison.OrdinalIgnoreCase))
                    values = _objectParts;
                else if (uriTemplate.Contains("/conversion-context", StringComparison.OrdinalIgnoreCase))
                    values = _analysisIncludes;
            }
            else if (refType == "ref/prompt" && TryGetPromptArgumentDefinition(refName, argumentName, out var promptArgument))
            {
                values = promptArgument.AllowedValues;
            }
            else if (refType == "ref/tool")
            {
                if (refName == "genexus_read")
                    values = _objectParts;
                else if (refName == "genexus_inspect")
                    values = _analysisIncludes;
                else if (refName == "genexus_forge")
                    values = _targetLanguages;
                else if (refName == "genexus_lifecycle")
                    values = new[] { "build", "build_all", "rebuild", "reorg", "validate", "sync", "index", "status", "result" };
                else if (refName == "genexus_properties")
                    values = new[] { "get", "set", "move" };
                else if (refName == "genexus_asset")
                    values = new[] { "find", "read", "write" };
                else if (refName == "genexus_history")
                    values = new[] { "list", "get_source", "save", "restore" };
                else if (refName == "genexus_structure")
                    values = new[] { "get_visual", "update_visual", "get_indexes", "get_logic", "move_attribute", "get_item_property", "set_item_property" };
                else if (refName == "genexus_refactor")
                    values = new[] { "RenameAttribute", "RenameVariable", "RenameObject", "ExtractProcedure" };
                else if (refName == "prompts/get")
                    values = _promptNames;
            }

            var filteredValues = values
                .Where(value => value.StartsWith(currentValue, StringComparison.OrdinalIgnoreCase))
                .Distinct(StringComparer.OrdinalIgnoreCase)
                .Select(value => new { value })
                .ToArray();

            return new
            {
                resultType = "complete",
                completion = new
                {
                    values = filteredValues
                }
            };
        }

        private static object BuildResourcesListResponse()
        {
            var baseResources = new List<object>
            {
                new { uri = "genexus://kb/index-status", name = "KB Index Status", description = "Current indexing status for the active Knowledge Base." },
                new { uri = "genexus://kb/health", name = "Gateway Health Report", description = "Health report for the GeneXus MCP worker and gateway." },
                new { uri = "genexus://kb/capabilities", name = "GeneXus SDK Capabilities", description = "Capability evidence for the active KB and installed GeneXus SDK; availability is queried explicitly and is not hidden in tools/list." },
                new { uri = "genexus://kb/agent-playbook", name = "GeneXus Agent Playbook", description = "Recommended MCP workflow to operate this GeneXus server in an agent-native, Git-friendly way." },
                new { uri = "genexus://kb/llm-playbook", name = "LLM CLI+MCP Playbook", description = "Protocol-first guide for choosing CLI vs MCP, token-efficient calls, and timeout/lifecycle handling." },
                new { uri = "genexus://kb/changes", name = "KB External Changes", description = "Recent object changes made outside this session (for example saved in the GeneXus IDE), detected by polling about every 5 s. Subscribe to be notified; the KB-scoped form is genexus://kb/{alias}/kb/changes." },
                new { uri = "genexus://objects", name = "GeneXus Objects Index", description = "Browsable index of all objects in the KB." },
                new { uri = "genexus://attributes", name = "GeneXus Attributes", description = "Browsable list of all attributes." }
            };
            foreach (var skill in SkillCatalog.All)
            {
                baseResources.Add(new
                {
                    uri = "genexus://kb/skills/" + skill.Key,
                    name = skill.Title,
                    description = skill.Description,
                    mimeType = "text/markdown"
                });
            }
            return new
            {
                resultType = "complete",
                resources = baseResources,
                ttlMs = PublicResourceTtlMs,
                cacheScope = "public"
            };
        }

        private static object BuildResourceTemplatesListResponse()
        {
            return new
            {
                resultType = "complete",
                resourceTemplates = new[]
                {
                    new
                    {
                        uriTemplate = "genexus://objects/{name}/part/{part}",
                        name = "GeneXus Object Part",
                        description = "Read a specific part of a GeneXus object such as Source, Rules, Events, Variables, Structure, or Layout."
                    },
                    new
                    {
                        uriTemplate = "genexus://objects/{name}/variables",
                        name = "GeneXus Object Variables",
                        description = "Read the variable declarations for a GeneXus object."
                    },
                    new
                    {
                        uriTemplate = "genexus://objects/{name}/navigation",
                        name = "GeneXus Navigation",
                        description = "Read the navigation analysis for a GeneXus object."
                    },
                    new
                    {
                        uriTemplate = "genexus://objects/{name}/hierarchy",
                        name = "GeneXus Hierarchy",
                        description = "Read the dependency hierarchy for a GeneXus object."
                    },
                    new
                    {
                        uriTemplate = "genexus://objects/{name}/data-context",
                        name = "GeneXus Data Context",
                        description = "Read attributes, variables, and inferred data context for a GeneXus object."
                    },
                    new
                    {
                        uriTemplate = "genexus://objects/{name}/ui-context",
                        name = "GeneXus UI Context",
                        description = "Read UI structure and controls for a GeneXus object."
                    },
                    new
                    {
                        uriTemplate = "genexus://objects/{name}/conversion-context",
                        name = "GeneXus Conversion Context",
                        description = "Read consolidated conversion context for a GeneXus object."
                    },
                    new
                    {
                        uriTemplate = "genexus://objects/{name}/pattern-metadata",
                        name = "GeneXus Pattern Metadata",
                        description = "Read pattern metadata detected for a GeneXus object."
                    },
                    new
                    {
                        uriTemplate = "genexus://objects/{name}/summary",
                        name = "GeneXus Object Summary",
                        description = "Read an LLM-oriented summary for a GeneXus object."
                    },
                    new
                    {
                        uriTemplate = "genexus://objects/{name}/indexes",
                        name = "GeneXus Visual Indexes",
                        description = "Read visual indexes for a Transaction or Table."
                    },
                    new
                    {
                        uriTemplate = "genexus://objects/{name}/logic-structure",
                        name = "GeneXus Logic Structure",
                        description = "Read the logical structure for a Transaction or Table."
                    },
                    new
                    {
                        uriTemplate = "genexus://attributes/{name}",
                        name = "GeneXus Attribute Metadata",
                        description = "Read metadata for a specific GeneXus attribute."
                    },
                    new
                    {
                        uriTemplate = "genexus://kb/tool-help/{name}",
                        name = "GeneXus Tool Help",
                        description = "Long-form help for a single MCP tool: prefixes, modes, examples, defaults."
                    },
                    new
                    {
                        uriTemplate = "genexus://kb/skills/nexa/references/{name}",
                        name = "Nexa Skill Reference",
                        description = "Read one official Nexa Markdown reference for GeneXus object modeling, properties, commands, or workflows."
                    }
                },
                ttlMs = PublicResourceTtlMs,
                cacheScope = "public"
            };
        }

        private static object[] BuildPromptCatalog()
        {
            return _promptDefinitions.Values
                .Select(prompt => new
                {
                    name = prompt.Name,
                    description = prompt.Description,
                    arguments = prompt.Arguments.Select(argument => new
                    {
                        name = argument.Name,
                        description = argument.Description,
                        required = argument.Required,
                        allowedValues = argument.AllowedValues.Length > 0 ? argument.AllowedValues : null
                    }).ToArray()
                })
                .Cast<object>()
                .ToArray();
        }

        private static object BuildPromptResponse(JObject request)
        {
            var paramsObj = request["params"] as JObject;
            string promptName = paramsObj?["name"]?.ToString() ?? "";
            var args = paramsObj?["arguments"] as JObject ?? new JObject();
            if (!_promptDefinitions.TryGetValue(promptName, out var prompt))
            {
                return new McpRouterError(
                    -32602,
                    $"Prompt '{promptName}' is not defined by this server.",
                    new JObject { ["prompt"] = promptName });
            }

            string? validationError = ValidatePromptArguments(prompt, args);
            if (!string.IsNullOrWhiteSpace(validationError))
            {
                return new McpRouterError(
                    -32602,
                    validationError,
                    new JObject { ["prompt"] = prompt.Name });
            }

            return new
            {
                resultType = "complete",
                description = prompt.Description,
                messages = new[]
                {
                    CreatePromptMessage(prompt.BuildMessage(args))
                }
            };
        }

        private static object CreatePromptMessage(string text)
        {
            return new
            {
                role = "user",
                content = new
                {
                    type = "text",
                    text
                }
            };
        }

        private static string BuildExplainObjectPrompt(string name, string part)
        {
            return
                $"Explain the GeneXus object '{name}'. " +
                $"Start from resource 'genexus://objects/{name}/part/{part}', then use 'genexus://objects/{name}/variables', " +
                $"'genexus://objects/{name}/navigation', and 'genexus://objects/{name}/summary'. " +
                "Summarize purpose, data flow, external dependencies, and risky assumptions. " +
                "If important context is missing, say exactly which additional resource should be read next.";
        }

        private static string BuildConvertObjectPrompt(string name, string targetLanguage)
        {
            return
                $"Prepare the GeneXus object '{name}' for conversion to {targetLanguage}. " +
                $"Read 'genexus://objects/{name}/conversion-context', 'genexus://objects/{name}/variables', " +
                $"'genexus://objects/{name}/navigation', and 'genexus://objects/{name}/summary' first. " +
                "Produce: semantic summary, target architecture assumptions, unsupported features, manual review items, and a translation plan. " +
                "Do not invent framework behavior that is not grounded in the retrieved context.";
        }

        private static string BuildReviewTransactionPrompt(string name)
        {
            return
                $"Review the Transaction '{name}'. " +
                $"Read 'genexus://objects/{name}/part/Structure', 'genexus://objects/{name}/part/Rules', " +
                $"'genexus://objects/{name}/data-context', and 'genexus://objects/{name}/summary'. " +
                "Focus on data integrity, inferred business rules, side effects, and migration risks. " +
                "Report findings first, then open questions, then recommended changes.";
        }

        private static string BuildRefactorProcedurePrompt(string name)
        {
            return
                $"Refactor the Procedure '{name}' without changing behavior. " +
                $"Read 'genexus://objects/{name}/part/Source', 'genexus://objects/{name}/variables', " +
                $"'genexus://objects/{name}/navigation', and 'genexus://objects/{name}/summary'. " +
                "Identify duplicated logic, implicit dependencies, and extraction opportunities. " +
                "Return a stepwise refactor plan before proposing code changes.";
        }

        private static string BuildGenerateTestsPrompt(string name)
        {
            return
                $"Generate a test plan for the GeneXus object '{name}'. " +
                $"Ground the analysis in 'genexus://objects/{name}/summary', 'genexus://objects/{name}/variables', " +
                $"'genexus://objects/{name}/navigation', and the primary source part under 'genexus://objects/{name}/part/Source'. " +
                "List normal cases, edge cases, integration dependencies, and regression risks. " +
                "Prefer deterministic assertions over vague behavioral checks.";
        }

        private static string BuildTraceDependenciesPrompt(string name)
        {
            return
                $"Trace dependencies for the GeneXus object '{name}'. " +
                $"Use 'genexus://objects/{name}/hierarchy', 'genexus://objects/{name}/navigation', " +
                $"'genexus://objects/{name}/summary', and if needed 'genexus_query' with 'usedby:{name}'. " +
                "Separate direct dependencies, indirect dependencies, and likely impact zones. " +
                "Call out where the trace is inferred versus explicitly grounded in retrieved data.";
        }

        private static string BuildAgentShipChangePrompt(string goal, string objectName, string part)
        {
            string normalizedPart = string.IsNullOrWhiteSpace(part) ? "Source" : part;
            string objectSpecificGuidance = string.IsNullOrWhiteSpace(objectName)
                ? "Start with `genexus_query` and the KB-level resources to identify the smallest object set involved before editing anything. "
                : $"Treat '{objectName}' as the primary object. Read 'genexus://objects/{objectName}/summary', 'genexus://objects/{objectName}/part/{normalizedPart}', 'genexus://objects/{objectName}/variables', and 'genexus://objects/{objectName}/hierarchy' before proposing edits. ";

            return
                $"Execute a controlled GeneXus change with the goal '{goal}'. " +
                "Start by reading 'genexus://kb/agent-playbook'. " +
                objectSpecificGuidance +
                "Use MCP discovery instead of hardcoded assumptions, keep the blast radius explicit, and prefer the smallest reversible change set. " +
                "If editing is required, re-read the exact target before mutation, persist the change, then verify with a re-read plus the appropriate lifecycle command (`validate`, `build`, or `test`). " +
                "Finish with a Git-ready change summary listing modified objects, verification evidence, and open risks.";
        }

        private static string BuildVisualChangePrompt(string name, string changeGoal, string preferredSurface)
        {
            string normalizedSurface = string.IsNullOrWhiteSpace(preferredSurface) ? "PatternInstance" : preferredSurface;
            return
                $"Plan and validate a GeneXus visual metadata change for '{name}' with the goal '{changeGoal}'. " +
                "Start by reading 'genexus://kb/agent-playbook'. " +
                $"Inspect 'genexus://objects/{name}/ui-context', 'genexus://objects/{name}/pattern-metadata', and 'genexus://objects/{name}/part/{normalizedSurface}' first. " +
                "Determine the authoritative surface before editing: base layout, raw WebForm metadata, or pattern-owned metadata. " +
                "If assets are involved, inspect them with `genexus_io` action=asset_find or asset_read before changing any binary file. " +
                "After the write, re-read the exact same surface and report whether persistence is confirmed or still blocked. " +
                "To show the user the result on a WebPanel, capture before and after with the same call, `genexus_browser` action=preview mode=run capture=[\"screenshot\"] inlineImage=true emulate=desktop1280: " +
                "capture before, edit with `genexus_edit`, build with `genexus_lifecycle` action=build, capture again, then present both images. " +
                "If the screenshot is refused as too large or the app does not run, say so instead of retrying blindly.";
        }

        private static string BuildLegacyAssessmentPrompt(string kb)
        {
            string kbHint = string.IsNullOrWhiteSpace(kb) ? string.Empty : $"Pass kb='{kb}' to every call. ";
            return
                "Produce a read-only migration assessment of a legacy GeneXus Knowledge Base (GeneXus 8/9 via COM, GeneXus 15 and Evolution 1-2 via reflection). " +
                "Do not edit, build, import or export anything. " + kbHint +
                "1. Call `genexus_whoami` and `genexus_kb` action=list to confirm which KB is open and which driver and major it reports. " +
                "2. Inventory: call `genexus_query` with a typeFilter for each object type (Transaction, Procedure, WebPanel, ...) and `genexus_list_objects` with limit and cursor to page; record the count per type. " +
                "3. Readability: call `genexus_read` part=Source on a few objects of each type. Record every UNSUPPORTED_IN_GENEXUS_VERSION result (driver, capability) instead of retrying it. " +
                "4. Report counts by type, the object types and parts this driver cannot read, and what must be reviewed by hand (everything not read, plus external dependencies and patterns you could not see). " +
                "Label each statement observed or not observable with this driver, and do not estimate effort for objects you could not read.";
        }

        private static string BuildBootstrapLlmPrompt(string goal)
        {
            string goalHint = string.IsNullOrWhiteSpace(goal)
                ? "If the user goal is unknown, ask one concise clarifying question before editing."
                : $"User goal: '{goal}'. Prioritize next calls for this goal.";

            return
                "Bootstrap this GeneXus MCP session in protocol-first mode. " +
                "Start with discovery (`tools/list`, `resources/list`, `prompts/list`). " +
                "Read `genexus://kb/llm-playbook` and summarize: when to use AXI CLI vs MCP, pagination/field-shaping defaults, and timeout follow-up via `genexus_lifecycle(op:<operationId>)`. " +
                $"{goalHint} " +
                "Then propose the next 3 deterministic calls with explicit arguments.";
        }

        private static IReadOnlyDictionary<string, PromptDefinition> BuildPromptDefinitions()
        {
            var prompts = new[]
            {
                new PromptDefinition(
                    "gx_bootstrap_llm",
                    "Bootstrap an LLM session with protocol-first CLI+MCP usage guidance.",
                    args => BuildBootstrapLlmPrompt(args["goal"]?.ToString() ?? string.Empty),
                    new PromptArgumentDefinition("goal", "Optional current user objective to prioritize the next MCP calls.", false)),
                new PromptDefinition(
                    "gx_explain_object",
                    "Explain a GeneXus object using source, variables, navigation, and summary context.",
                    args => BuildExplainObjectPrompt(
                        args["name"]?.ToString() ?? string.Empty,
                        args["part"]?.ToString() ?? "Source"),
                    new PromptArgumentDefinition("name", "GeneXus object name.", true),
                    new PromptArgumentDefinition("part", "Primary part to emphasize during the explanation.", false, _objectParts)),
                new PromptDefinition(
                    "gx_convert_object",
                    "Prepare a GeneXus object for conversion to another language using conversion context and target-specific guidance.",
                    args => BuildConvertObjectPrompt(
                        args["name"]?.ToString() ?? string.Empty,
                        args["targetLanguage"]?.ToString() ?? "CSharp"),
                    new PromptArgumentDefinition("name", "GeneXus object name.", true),
                    new PromptArgumentDefinition("targetLanguage", "Target language for conversion.", true, _targetLanguages)),
                new PromptDefinition(
                    "gx_review_transaction",
                    "Review a Transaction object with focus on structure, rules, and generated impact.",
                    args => BuildReviewTransactionPrompt(args["name"]?.ToString() ?? string.Empty),
                    new PromptArgumentDefinition("name", "Transaction object name.", true)),
                new PromptDefinition(
                    "gx_refactor_procedure",
                    "Refactor a Procedure with attention to readability, side effects, and migration safety.",
                    args => BuildRefactorProcedurePrompt(args["name"]?.ToString() ?? string.Empty),
                    new PromptArgumentDefinition("name", "Procedure object name.", true)),
                new PromptDefinition(
                    "gx_generate_tests",
                    "Generate a test plan from source, variables, navigation, and business context.",
                    args => BuildGenerateTestsPrompt(args["name"]?.ToString() ?? string.Empty),
                    new PromptArgumentDefinition("name", "GeneXus object name.", true)),
                new PromptDefinition(
                    "gx_trace_dependencies",
                    "Trace upstream and downstream dependencies for a GeneXus object.",
                    args => BuildTraceDependenciesPrompt(args["name"]?.ToString() ?? string.Empty),
                    new PromptArgumentDefinition("name", "GeneXus object name.", true)),
                new PromptDefinition(
                    "gx_agent_ship_change",
                    "Guide an agent through a controlled GeneXus change with MCP discovery, verification, and Git-ready reporting.",
                    args => BuildAgentShipChangePrompt(
                        args["goal"]?.ToString() ?? string.Empty,
                        args["objectName"]?.ToString() ?? string.Empty,
                        args["part"]?.ToString() ?? "Source"),
                    new PromptArgumentDefinition("goal", "User-visible outcome or change objective.", true),
                    new PromptArgumentDefinition("objectName", "Primary GeneXus object when the scope is already known.", false),
                    new PromptArgumentDefinition("part", "Primary part to inspect first when an object is known.", false, _objectParts)),
                new PromptDefinition(
                    "gx_agent_visual_change",
                    "Guide an agent through a visual metadata change while resolving the authoritative GeneXus surface first.",
                    args => BuildVisualChangePrompt(
                        args["name"]?.ToString() ?? string.Empty,
                        args["changeGoal"]?.ToString() ?? string.Empty,
                        args["preferredSurface"]?.ToString() ?? "PatternInstance"),
                    new PromptArgumentDefinition("name", "GeneXus object name.", true),
                    new PromptArgumentDefinition("changeGoal", "Requested UI or metadata change.", true),
                    new PromptArgumentDefinition("preferredSurface", "Best initial guess for the authoritative editable surface.", false, _visualSurfaces)),
                new PromptDefinition(
                    "gx_legacy_kb_assessment",
                    "Guide an agent through a read-only migration assessment of a legacy GeneXus KB: inventory, driver limits, manual review list.",
                    args => BuildLegacyAssessmentPrompt(args["kb"]?.ToString() ?? string.Empty),
                    new PromptArgumentDefinition("kb", "KB alias when more than one KB is open.", false))
            };

            return prompts.ToDictionary(prompt => prompt.Name, StringComparer.Ordinal);
        }

        private static string? ValidatePromptArguments(PromptDefinition prompt, JObject args)
        {
            foreach (var argument in prompt.Arguments)
            {
                string value = args[argument.Name]?.ToString() ?? string.Empty;
                if (argument.Required && string.IsNullOrWhiteSpace(value))
                {
                    return $"Missing required argument '{argument.Name}' for prompt '{prompt.Name}'.";
                }

                if (!string.IsNullOrWhiteSpace(value) &&
                    argument.AllowedValues.Length > 0 &&
                    !argument.AllowedValues.Contains(value, StringComparer.OrdinalIgnoreCase))
                {
                    return $"Invalid value '{value}' for argument '{argument.Name}' in prompt '{prompt.Name}'. Allowed values: {string.Join(", ", argument.AllowedValues)}.";
                }
            }

            return null;
        }

        private static bool TryGetPromptArgumentDefinition(string promptName, string argumentName, out PromptArgumentDefinition argument)
        {
            argument = null!;
            if (!_promptDefinitions.TryGetValue(promptName, out var prompt))
            {
                return false;
            }

            var found = prompt.Arguments.FirstOrDefault(candidate =>
                string.Equals(candidate.Name, argumentName, StringComparison.OrdinalIgnoreCase));

            if (found == null)
            {
                return false;
            }

            argument = found;
            return true;
        }

        /// <summary>
        /// The MCP <c>resources/read</c> completion envelope for one Markdown
        /// document, with the public lifetime.
        ///
        /// It was written out in full seven times, differing only in the document
        /// and the lifetime. <c>ttlMs</c>, <c>cacheScope</c> and <c>mimeType</c> are
        /// the contract a client reads, so seven copies are seven chances for one
        /// resource to disagree with another about how long it may be cached.
        ///
        /// Note the <c>uri</c> argument, not the request: <c>UnscopeResourceUri</c>
        /// preserves the caller's casing, and three of the seven call sites pass a
        /// canonical lowercase literal while the other four pass the request. That
        /// inconsistency predates this helper and is left exactly as it was -
        /// normalising it would change what four resources echo back.
        /// </summary>
        private static object ResourceCompletion(string uri, string text) =>
            ResourceCompletion(uri, text, PublicResourceTtlMs, "public");

        private static object ResourceCompletion(string uri, string text, int ttlMs, string cacheScope) =>
            new
            {
                resultType = "complete",
                ttlMs,
                cacheScope,
                contents = new[]
                {
                    new
                    {
                        uri,
                        mimeType = "text/markdown",
                        text
                    }
                }
            };

        private static object NexaResourceCompletion(string uri, string text, NexaSkillSnapshot nexa)
        {
            var result = JObject.FromObject(ResourceCompletion(uri, text, PublicResourceTtlMs, nexa.CacheScope));
            result["_meta"] = JObject.FromObject(nexa.BuildMetadata());
            return result;
        }

        private static object? BuildSkillResourceResponse(JObject request, McpSkillsProtocol? skills)
        {
            if (!IsModernRequest(request)) return null;
            string? uri = ((request["params"] as JObject)?["uri"] as JValue)?.Value as string;
            if (uri == null || !McpSkillsProtocol.IsSkillUri(uri)) return null;

            var protocol = skills ?? McpSkillsProtocol.Current;
            if (!protocol.TryRead(uri, out var text))
                return new McpRouterError(-32602, "Unknown skill resource URI.");

            var nexa = protocol.GetNexaSource(uri);
            return nexa == null ? ResourceCompletion(uri, text) : NexaResourceCompletion(uri, text, nexa);
        }

        private static object? BuildStaticResourceResponse(JObject request, McpSkillsProtocol? skills)
        {
            string requestedUri = request["params"]?["uri"]?.ToString() ?? string.Empty;
            string uri = UnscopeResourceUri(requestedUri, out _);

            if (string.Equals(uri, "genexus://kb/health", StringComparison.OrdinalIgnoreCase))
            {
                return ResourceCompletion("genexus://kb/health", BuildHealthReport(), LiveResourceTtlMs, "private");
            }

            if (string.Equals(uri, "genexus://kb/agent-playbook", StringComparison.OrdinalIgnoreCase))
            {
                return ResourceCompletion("genexus://kb/agent-playbook", BuildAgentPlaybook());
            }

            if (string.Equals(uri, "genexus://kb/llm-playbook", StringComparison.OrdinalIgnoreCase))
            {
                return ResourceCompletion("genexus://kb/llm-playbook", BuildLlmCliMcpPlaybook());
            }

            // Curated and official GeneXus development skills. The Nexa entry
            // also exposes its individual Markdown references below.
            const string skillPrefix = "genexus://kb/skills/";
            if (uri.StartsWith(skillPrefix, StringComparison.OrdinalIgnoreCase))
            {
                return BuildLegacySkillResponse(uri, uri[skillPrefix.Length..], skills);
            }

            // Friction 2026-05-22 #62: gotcha doc resource. Codes emitted on
            // warnings carry docUrl=genexus://kb/tool-help/gotchas/<code>; the
            // agent fetches the long-form here. Falls back to a generic stub
            // when the code is unknown so callers always get a 200.
            const string gotchaPrefix = "genexus://kb/tool-help/gotchas/";
            if (uri.StartsWith(gotchaPrefix, StringComparison.OrdinalIgnoreCase))
            {
                string code = uri.Substring(gotchaPrefix.Length);
                return ResourceCompletion(uri, ToolHelpCatalog.GetGotchaHelp(code));
            }

            const string toolHelpPrefix = "genexus://kb/tool-help/";
            if (uri.StartsWith(toolHelpPrefix, StringComparison.OrdinalIgnoreCase))
            {
                string toolName = uri.Substring(toolHelpPrefix.Length);
                string? text = ToolHelpCatalog.Get(toolName);
                if (text == null) return null;

                return ResourceCompletion(uri, text);
            }

            return null;
        }

        private static object? BuildLegacySkillResponse(string uri, string key, McpSkillsProtocol? skills)
        {
            const string nexaPrefix = "nexa/";
            if (string.Equals(key, "nexa", StringComparison.OrdinalIgnoreCase) ||
                key.StartsWith(nexaPrefix, StringComparison.OrdinalIgnoreCase))
            {
                var nexa = (skills ?? McpSkillsProtocol.Current).Nexa;
                string path = key.Length == "nexa".Length ? NexaSkillSnapshot.RootPath : key[nexaPrefix.Length..].Replace('\\', '/');
                string? body = nexa.ReadLegacy(path);
                return body == null ? null : NexaResourceCompletion(uri, body, nexa);
            }

            var entry = SkillCatalog.FindByKey(key);
            return entry == null ? null : ResourceCompletion(uri, entry.Body);
        }

        private static string BuildHealthReport()
        {
            var sb = new System.Text.StringBuilder();
            sb.AppendLine("# Gateway Health Report");
            sb.AppendLine();
            sb.AppendLine("## Latency");

            var pool = Program.GetWorkerPool();
            var aliases = pool?.GetKnownAliases() ?? System.Array.Empty<string>();

            sb.AppendLine("| KB | spawnMs samples | spawnMs p50 | spawnMs p95 | spawnMs lastMs | sdkInitMs lastMs |");
            sb.AppendLine("|---|---|---|---|---|---|");

            if (aliases.Count == 0)
            {
                sb.AppendLine("| _(no KBs tracked)_ | — | — | — | — | — |");
            }
            else
            {
                foreach (var alias in aliases)
                {
                    var (count, p50, p95) = Program.OperationTracker.GetSpawnStats(alias);
                    var worker = pool?.TryGetWorker(alias);
                    var lastSpawn = worker?.SpawnMs?.ToString() ?? "n/a";
                    var lastSdkInit = worker?.SdkInitMs?.ToString() ?? "n/a";
                    sb.AppendLine($"| {alias} | {count} | {p50:0.#} | {p95:0.#} | {lastSpawn} | {lastSdkInit} |");
                }
            }

            return sb.ToString();
        }

        private static string BuildAgentPlaybook()
        {
            return
                "# GeneXus Agent Playbook\n\n" +
                "Use this server in an agent-native way:\n" +
                "1. Start with MCP discovery (`tools/list`, `resources/list`, `resources/templates/list`, `prompts/list`).\n" +
                "2. Prefer resources for read-only grounding and use tool calls only for mutations or deeper analysis.\n" +
                "3. Keep GeneXus artifacts reviewable and Git-friendly: small diffs, explicit blast radius, and post-write verification.\n" +
                "4. For code or metadata changes, re-read before editing, write once, then confirm persistence with a second read.\n" +
                "5. Close the loop with the relevant lifecycle action (`validate`, `build`, `test`, or `index`) instead of stopping at a successful write.\n" +
                "6. When the authoritative surface is unclear, inspect summary, hierarchy, ui-context, pattern metadata, and visual parts before mutating anything.\n" +
                "7. Treat assets and visual metadata as first-class artifacts: inspect metadata first, then opt into heavy content only when necessary.\n\n" +
                "Current server strengths:\n" +
                "- MCP-first gateway and discovery\n" +
                "- Source, metadata, pattern, and asset operations\n" +
                "- Prompt and completion support\n\n" +
                "Current caution points:\n" +
                "- Some visual metadata flows still require practical persistence confirmation.\n" +
                "- Extension lint warnings are legacy debt; runtime validation is stronger than stylistic cleanliness today.\n" +
                "- Prompt flows are grounded, but the agent must still choose the smallest safe change set.";
        }

        private static string BuildLlmCliMcpPlaybook()
        {
            return
                "# LLM CLI+MCP Playbook\n\n" +
                "Use this server with protocol-first rules:\n" +
                "1. Use AXI CLI for bootstrap and environment checks (`home`, `status`, `doctor --mcp-smoke`, `tools list`, `config show`).\n" +
                "2. Use MCP tools for KB operations (`genexus_query`, `genexus_list_objects`, `genexus_read`, `genexus_edit`, `genexus_lifecycle`).\n" +
                "3. For list/read operations, always set `limit`/`offset`; prefer narrow, paginated requests.\n" +
                "4. For `genexus_query` and `genexus_list_objects`, use `fields` or `axiCompact=true` to reduce tokens.\n" +
                "5. Parse MCP tool payload from `result.content[0].text` as JSON.\n" +
                "6. `schemaVersion=mcp-axi/2` is emitted once at `initialize` (`_meta.schemaVersion`), not per response. Expect additive metadata on responses: collection helpers (`returned`, `total`, `empty`, `hasMore`, `nextOffset`) when inferable, and `meta.{truncated,fields,totalByType}` when relevant.\n" +
                "7. If `result.isError=true` and `operationId` is present, treat as running operation and poll `genexus_lifecycle(action='status'|'result', target='op:<operationId>')`.\n" +
                "8. For safe mutation flows, use patch `dryRun` first, then apply and re-read for persistence confirmation.\n\n" +
                "9. Before GeneXus modeling, property, or Object Text workflow changes, read `genexus://kb/skills/nexa` and then the specific reference from `genexus://kb/skills/nexa/references/{name}`.\n\n" +
                "Recommended bootstrap sequence:\n" +
                "- `tools/list`\n" +
                "- `resources/list`\n" +
                "- `prompts/list`\n" +
                "- `resources/read` for `genexus://kb/llm-playbook`\n" +
                "- For modeling tasks, `resources/read` for `genexus://kb/skills/nexa` and the relevant reference URI";
        }

        public static object? ConvertResourceCall(JObject request)
        {
            string uri = UnscopeResourceUri(request["params"]?["uri"]?.ToString() ?? "", out _);
            if (string.IsNullOrEmpty(uri)) return null;

            if (uri == "genexus://kb/index-status") return new { module = "KB", action = "GetIndexStatus" };
            if (uri == "genexus://kb/health") return new { module = "Health", action = "GetReport" };
            if (uri == "genexus://kb/capabilities") return new { module = "SdkProbe", action = "Capabilities", target = "_self" };
            if (uri == "genexus://objects") return new { module = "Search", action = "Query", target = "", limit = 200 };
            if (uri == "genexus://attributes") return new { module = "Search", action = "Query", target = "type:Attribute", limit = 200 };

            if (TryReadObjectResource(uri, out var objectResource))
                return objectResource;

            if (uri.StartsWith("genexus://attributes/", StringComparison.OrdinalIgnoreCase))
            {
                string name = uri.Replace("genexus://attributes/", "");
                return new { module = "Read", action = "GetAttribute", target = name };
            }

            return null;
        }

        internal static bool TryGetScopedResourceKb(JObject request, out string? kbAlias)
        {
            string uri = request["params"]?["uri"]?.ToString() ?? string.Empty;
            UnscopeResourceUri(uri, out kbAlias);
            return !string.IsNullOrWhiteSpace(kbAlias);
        }

        internal static string UnscopeResourceUri(string uri, out string? kbAlias)
        {
            kbAlias = null;
            string trimmed = (uri ?? string.Empty).Trim();
            const string prefix = "genexus://kb/";
            if (!trimmed.StartsWith(prefix, StringComparison.OrdinalIgnoreCase)) return trimmed;

            string remainder = trimmed.Substring(prefix.Length);
            int separator = remainder.IndexOf('/');
            if (separator <= 0 || separator == remainder.Length - 1) return trimmed;

            string candidateAlias = remainder.Substring(0, separator);
            string scopedResource = remainder.Substring(separator + 1);
            int rootSeparator = scopedResource.IndexOf('/');
            string root = rootSeparator < 0 ? scopedResource : scopedResource.Substring(0, rootSeparator);
            // `genexus://kb/skills/...` and the other existing KB resources are
            // already unscoped legacy URIs. Only recognize the roots emitted by
            // BuildScopedResourceUri so a skill named `foo` cannot be mistaken for
            // a KB alias.
            if (!string.Equals(root, "objects", StringComparison.OrdinalIgnoreCase)
                && !string.Equals(root, "attributes", StringComparison.OrdinalIgnoreCase)
                && !string.Equals(root, "kb", StringComparison.OrdinalIgnoreCase))
                return trimmed;

            try { kbAlias = Uri.UnescapeDataString(candidateAlias); }
            catch { kbAlias = candidateAlias; }
            return "genexus://" + scopedResource;
        }

        private static bool TryReadObjectResource(string uri, out object? resourceCall)
        {
            resourceCall = null;
            const string objectPrefix = "genexus://objects/";
            if (!uri.StartsWith(objectPrefix, StringComparison.OrdinalIgnoreCase)) return false;

            string relativePath = uri.Substring(objectPrefix.Length).Trim('/');
            if (string.IsNullOrWhiteSpace(relativePath)) return false;

            string[] segments = relativePath.Split('/', StringSplitOptions.RemoveEmptyEntries);
            if (segments.Length == 0) return false;

            string name = segments[0];
            if (string.IsNullOrWhiteSpace(name)) return false;

            if (segments.Length == 1)
            {
                resourceCall = new { module = "Read", action = "ExtractSource", target = name, part = "Source" };
                return true;
            }

            string resourceKind = segments[1];
            switch (resourceKind.ToLowerInvariant())
            {
                case "part":
                    string part = segments.Length >= 3 ? segments[2] : "Source";
                    resourceCall = new { module = "Read", action = "ExtractSource", target = name, part };
                    return true;
                case "source":
                    resourceCall = new { module = "Read", action = "ExtractSource", target = name, part = "Source" };
                    return true;
                case "variables":
                    resourceCall = new { module = "Read", action = "GetVariables", target = name };
                    return true;
                case "navigation":
                    resourceCall = new { module = "Analyze", action = "GetNavigation", target = name };
                    return true;
                case "hierarchy":
                    resourceCall = new { module = "Analyze", action = "GetHierarchy", target = name };
                    return true;
                case "data-context":
                    resourceCall = new { module = "Analyze", action = "GetDataContext", target = name };
                    return true;
                case "ui-context":
                    resourceCall = new { module = "UI", action = "GetUIContext", target = name };
                    return true;
                case "conversion-context":
                    resourceCall = new { module = "Analyze", action = "GetConversionContext", target = name };
                    return true;
                case "pattern-metadata":
                    resourceCall = new { module = "Analyze", action = "GetPatternMetadata", target = name };
                    return true;
                case "summary":
                    resourceCall = new { module = "Analyze", action = "Summarize", target = name };
                    return true;
                case "indexes":
                    resourceCall = new { module = "Structure", action = "GetVisualIndexes", target = name };
                    return true;
                case "logic-structure":
                    resourceCall = new { module = "Structure", action = "GetLogicStructure", target = name };
                    return true;
                default:
                    return false;
            }
        }

        public static object? ConvertToolCall(JObject request)
        {
            string? method = request["method"]?.ToString();
            if (method != "tools/call") return null;

            var paramsObj = request["params"] as JObject;
            string? toolName = paramsObj?["name"]?.ToString();
            var args = paramsObj?["arguments"] as JObject;

            if (string.IsNullOrEmpty(toolName)) return null;

            // Soft-alias rewrite for consolidated tools. Legacy callers (Cursor, Codex, older
            // Claude sessions) still work transparently; the new umbrella tool is the only one
            // advertised in tools/list. Set GXMCP_LEGACY_TOOL_ALIASES=0 to opt out early.
            if (Environment.GetEnvironmentVariable("GXMCP_LEGACY_TOOL_ALIASES") != "0")
            {
                if (TryRewriteLegacyTool(toolName!, args, out var rewrittenName, out var rewrittenArgs))
                {
                    toolName = rewrittenName;
                    args = rewrittenArgs;
                }
            }

            if (RemovedToolsRegistry.Map.ContainsKey(toolName)) return null;

            // PERFORMANCE (G-C1): O(1) direct router lookup instead of iterating all routers
            if (_routerByTool.TryGetValue(toolName, out var matchedRouter))
            {
                var converted = matchedRouter.ConvertToolCall(toolName, args);
                if (converted != null) return converted;
            }
            else
            {
                foreach (var router in _routers)
                {
                    var converted = router.ConvertToolCall(toolName, args);
                    if (converted != null) return converted;
                }
            }

            // Direct declarative tool dispatch seam (Candidate 1 deepening)
            // Forwards canonical tools declared in tool_definitions.json directly to Worker CommandHandlerRegistry.
            bool isDeclared = _declaredToolNames != null
                ? _declaredToolNames.Contains(toolName)
                : (_toolDefinitions != null && _toolDefinitions.Any(t => string.Equals(t["name"]?.ToString(), toolName, StringComparison.OrdinalIgnoreCase)));
            if (isDeclared)
            {
                return new
                {
                    tool = toolName,
                    method = toolName,
                    action = args?["action"]?.ToString() ?? args?["mode"]?.ToString() ?? args?["step"]?.ToString(),
                    target = args?["target"]?.ToString() ?? args?["name"]?.ToString() ?? args?["object"]?.ToString() ?? args?["kb"]?.ToString(),
                    payload = args?["payload"]?.ToString() ?? args?["content"]?.ToString() ?? args?["source"]?.ToString() ?? args?["code"]?.ToString(),
                    @params = args ?? new JObject()
                };
            }

            return null;
        }

        // Maps a legacy tool name to its umbrella replacement, injecting/overwriting the
        // `action` (and `mode` where needed) field. Returns false for unknown names so the
        // normal router dispatch runs unchanged.
        internal static bool TryRewriteLegacyTool(
            string toolName,
            JObject? args,
            out string newToolName,
            out JObject newArgs)
        {
            switch (toolName)
            {
                // Umbrella: genexus_browser (smoke|a11y|wcag|capture|cross|preview).
                case "genexus_smoke_test":
                    newArgs = CloneArgs(args);
                    newArgs["action"] = "smoke";
                    newToolName = "genexus_browser";
                    return true;
                case "genexus_a11y_audit":
                    newArgs = CloneArgs(args);
                    newArgs["action"] = "a11y";
                    newToolName = "genexus_browser";
                    return true;
                case "genexus_wcag_check":
                    newArgs = CloneArgs(args);
                    newArgs["action"] = "wcag";
                    newToolName = "genexus_browser";
                    return true;
                case "genexus_browser_capture":
                    newArgs = CloneArgs(args);
                    newArgs["action"] = "capture";
                    newToolName = "genexus_browser";
                    return true;
                case "genexus_cross_browser":
                    newArgs = CloneArgs(args);
                    newArgs["action"] = "cross";
                    newToolName = "genexus_browser";
                    return true;
                case "genexus_preview":
                {
                    newArgs = CloneArgs(args);
                    // Preview's old sub-action (render|run) becomes the umbrella's `mode`.
                    var sub = newArgs["action"]?.ToString();
                    newArgs["mode"] = string.Equals(sub, "run", StringComparison.OrdinalIgnoreCase) ? "run" : "render";
                    newArgs["action"] = "preview";
                    newToolName = "genexus_browser";
                    return true;
                }

                // Umbrella: genexus_db (drift_*|optimize_*|sql_*|sample_data|types_*|translations_import).
                case "genexus_db_drift":
                {
                    newArgs = CloneArgs(args);
                    var sub = newArgs["action"]?.ToString();
                    newArgs["action"] = string.Equals(sub, "report", StringComparison.OrdinalIgnoreCase) ? "drift_report" : "drift_check";
                    newToolName = "genexus_db";
                    return true;
                }
                case "genexus_db_optimize":
                {
                    newArgs = CloneArgs(args);
                    var sub = newArgs["action"]?.ToString()?.ToLowerInvariant();
                    newArgs["action"] = sub switch
                    {
                        "suggest_indexes" => "optimize_suggest",
                        "report" => "optimize_report",
                        _ => "optimize_analyze"
                    };
                    newToolName = "genexus_db";
                    return true;
                }
                case "genexus_sql":
                {
                    newArgs = CloneArgs(args);
                    var sub = newArgs["action"]?.ToString()?.ToLowerInvariant();
                    newArgs["action"] = sub == "navigation" ? "sql_navigation" : "sql_ddl";
                    newToolName = "genexus_db";
                    return true;
                }
                case "genexus_generate_sample_data":
                {
                    newArgs = CloneArgs(args);
                    if (newArgs["trn"] != null && newArgs["target"] == null)
                        newArgs["target"] = newArgs["trn"];
                    newArgs["action"] = "sample_data";
                    newToolName = "genexus_db";
                    return true;
                }
                case "genexus_types":
                {
                    newArgs = CloneArgs(args);
                    var sub = newArgs["action"]?.ToString()?.ToLowerInvariant();
                    newArgs["action"] = sub switch
                    {
                        "describe" => "types_describe",
                        "validate_value" => "types_validate",
                        _ => "types_list"
                    };
                    newToolName = "genexus_db";
                    return true;
                }
                case "genexus_translations":
                    newArgs = CloneArgs(args);
                    newArgs["action"] = "translations_import";
                    newToolName = "genexus_db";
                    return true;

                // Umbrella: genexus_versioning (history_*|undo|time_travel|blame|diff|diff_generated).
                case "genexus_history":
                {
                    newArgs = CloneArgs(args);
                    var sub = newArgs["action"]?.ToString()?.ToLowerInvariant();
                    newArgs["action"] = sub switch
                    {
                        "get_source" => "history_get",
                        "save" => "history_save",
                        "restore" => "history_restore",
                        _ => "history_list"
                    };
                    newToolName = "genexus_versioning";
                    return true;
                }
                case "genexus_undo":
                    newArgs = CloneArgs(args);
                    newArgs["action"] = "undo";
                    newToolName = "genexus_versioning";
                    return true;
                case "genexus_time_travel":
                    newArgs = CloneArgs(args);
                    newArgs["action"] = "time_travel";
                    newToolName = "genexus_versioning";
                    return true;
                case "genexus_blame":
                    newArgs = CloneArgs(args);
                    newArgs["action"] = "blame";
                    newToolName = "genexus_versioning";
                    return true;
                case "genexus_diff":
                    newArgs = CloneArgs(args);
                    newArgs["action"] = "diff";
                    newToolName = "genexus_versioning";
                    return true;
                case "genexus_diff_generated":
                    newArgs = CloneArgs(args);
                    newArgs["action"] = "diff_generated";
                    newToolName = "genexus_versioning";
                    return true;

                // Umbrella: genexus_io (asset_*|export_part|import_part|export_unified|screenshot_publish|ocr).
                case "genexus_asset":
                {
                    newArgs = CloneArgs(args);
                    var sub = newArgs["action"]?.ToString()?.ToLowerInvariant();
                    newArgs["action"] = sub switch
                    {
                        "read" => "asset_read",
                        "write" => "asset_write",
                        _ => "asset_find"
                    };
                    newToolName = "genexus_io";
                    return true;
                }
                case "genexus_export_object":
                    newArgs = CloneArgs(args);
                    newArgs["action"] = "export_part";
                    newToolName = "genexus_io";
                    return true;
                case "genexus_import_object":
                    newArgs = CloneArgs(args);
                    newArgs["action"] = "import_part";
                    newToolName = "genexus_io";
                    return true;
                case "genexus_export_unified":
                    newArgs = CloneArgs(args);
                    newArgs["action"] = "export_unified";
                    newToolName = "genexus_io";
                    return true;
                case "genexus_screenshot_publish":
                    newArgs = CloneArgs(args);
                    newArgs["action"] = "screenshot_publish";
                    newToolName = "genexus_io";
                    return true;
                case "genexus_ocr_screenshot":
                    newArgs = CloneArgs(args);
                    newArgs["action"] = "ocr";
                    newToolName = "genexus_io";
                    return true;

                // Umbrella: genexus_variable (add|delete|modify).
                case "genexus_add_variable":
                    newArgs = CloneArgs(args);
                    newArgs["action"] = "add";
                    newToolName = "genexus_variable";
                    return true;
                case "genexus_delete_variable":
                    newArgs = CloneArgs(args);
                    newArgs["action"] = "delete";
                    newToolName = "genexus_variable";
                    return true;
                case "genexus_modify_variable":
                    newArgs = CloneArgs(args);
                    newArgs["action"] = "modify";
                    newToolName = "genexus_variable";
                    return true;

                // Umbrella: genexus_telemetry (executions|watch_event|friction_*|learning_report|logs|profile_*).
                case "genexus_execution_history":
                    newArgs = CloneArgs(args);
                    newArgs["action"] = "executions";
                    newToolName = "genexus_telemetry";
                    return true;
                case "genexus_watch_event":
                    newArgs = CloneArgs(args);
                    newArgs["action"] = "watch_event";
                    newToolName = "genexus_telemetry";
                    return true;
                case "genexus_friction_log":
                {
                    newArgs = CloneArgs(args);
                    var sub = newArgs["action"]?.ToString()?.ToLowerInvariant();
                    newArgs["action"] = sub == "tail" ? "friction_tail" : "friction_append";
                    newToolName = "genexus_telemetry";
                    return true;
                }
                case "genexus_learning":
                    newArgs = CloneArgs(args);
                    newArgs["action"] = "learning_report";
                    newToolName = "genexus_telemetry";
                    return true;
                case "genexus_logs":
                    newArgs = CloneArgs(args);
                    newArgs["action"] = "logs";
                    newToolName = "genexus_telemetry";
                    return true;
                case "genexus_profile":
                {
                    newArgs = CloneArgs(args);
                    var sub = newArgs["action"]?.ToString()?.ToLowerInvariant();
                    newArgs["action"] = sub switch
                    {
                        "hotspots" => "profile_hotspots",
                        "correlate" => "profile_correlate",
                        _ => "profile_analyze"
                    };
                    newToolName = "genexus_telemetry";
                    return true;
                }

                // Umbrella: genexus_create (object|popup|sd_panel_*|save_as|scaffold|translate|sample|template).
                case "genexus_create_object":
                    newArgs = CloneArgs(args);
                    newArgs["action"] = "object";
                    newToolName = "genexus_create";
                    return true;
                case "genexus_create_popup":
                    newArgs = CloneArgs(args);
                    newArgs["action"] = "popup";
                    newToolName = "genexus_create";
                    return true;
                case "genexus_sd_panel":
                {
                    newArgs = CloneArgs(args);
                    var sub = newArgs["action"]?.ToString()?.ToLowerInvariant();
                    newArgs["action"] = sub switch
                    {
                        "create" => "sd_panel_create",
                        "edit" => "sd_panel_edit",
                        _ => "sd_panel_inspect"
                    };
                    newToolName = "genexus_create";
                    return true;
                }
                case "genexus_save_as":
                    newArgs = CloneArgs(args);
                    newArgs["action"] = "save_as";
                    newToolName = "genexus_create";
                    return true;
                case "genexus_forge":
                {
                    newArgs = CloneArgs(args);
                    var sub = newArgs["action"]?.ToString()?.ToLowerInvariant();
                    newArgs["action"] = sub switch
                    {
                        "translate" => "translate",
                        "sample" => "sample",
                        _ => "scaffold"
                    };
                    newToolName = "genexus_create";
                    return true;
                }
                case "genexus_apply_template":
                    newArgs = CloneArgs(args);
                    newArgs["action"] = "template";
                    newToolName = "genexus_create";
                    return true;
            }

            newToolName = toolName;
            newArgs = args!;
            return false;
        }

        private static JObject CloneArgs(JObject? args) =>
            args is null ? new JObject() : (JObject)args.DeepClone();

        internal static void StripNulls(JObject obj)
        {
            JToken? current = obj.First;
            while (current != null)
            {
                JToken? next = current.Next;
                if (current is JProperty prop)
                {
                    var value = prop.Value;
                    if (value is null || value.Type == JTokenType.Null)
                    {
                        prop.Remove();
                    }
                    else if (value is JObject child)
                    {
                        StripNulls(child);
                    }
                    else if (value is JArray arr)
                    {
                        for (int i = 0; i < arr.Count; i++)
                        {
                            if (arr[i] is JObject o) StripNulls(o);
                        }
                    }
                }
                current = next;
            }
        }

        /// <summary>
        /// Attaches a <c>_meta.background_jobs</c> snapshot to <paramref name="toolResult"/> when the session has
        /// running or unseen-completed jobs in <paramref name="registry"/>. Marks completed jobs as seen so they
        /// surface exactly once. No-ops when the snapshot is empty.
        /// </summary>
        internal static void PiggybackJobs(JObject toolResult, string sessionId, BackgroundJobRegistry registry)
        {
            var snapshot = registry.SnapshotForSession(sessionId);
            if (snapshot.Count == 0) return; // early-out: no job to inject → zero parse/serialize cost

            // PERF note: the JObject.Parse below cannot be avoided by reusing the caller's
            // PendingWorkerRequest.ParsedResponse — that holds the RPC envelope whose `result`
            // IS toolInnerResult (already reused upstream). The inner content[0].text payload
            // only exists serialized here (built inside BuildToolResultContent), so one
            // parse + serialize when a job actually exists is the structural minimum.

            var jobsArr = new JArray(snapshot.Select(j => new JObject
            {
                ["id"] = j.Id,
                ["status"] = j.Status,
                ["summary"] = j.Summary,
                ["completed_at"] = j.CompletedAt?.ToString("o"),
                ["estimated_seconds"] = j.EstimatedSeconds,
                ["queuePosition"] = j.QueuePosition > 0 ? (JToken)j.QueuePosition : JValue.CreateNull(),
                ["queuedMs"] = j.QueuedMs,
                ["operationId"] = j.Id
            }));

            // The LLM reads content[0].text (a serialized JSON string), not the wrapper JObject.
            var content = toolResult["content"] as JArray;
            var first = content?[0] as JObject;
            var textToken = first?["text"];
            if (first != null && textToken != null)
            {
                JObject? inner;
                try { inner = JObject.Parse(textToken.ToString()); }
                catch { return; /* non-JSON text payload — leave alone */ }
                var meta = (JObject?)inner["_meta"] ?? new JObject();
                meta["background_jobs"] = jobsArr;
                inner["_meta"] = meta;
                first["text"] = inner.ToString(Newtonsoft.Json.Formatting.None);
            }
            else
            {
                // Error envelopes have no content array — attach _meta to the result root so jobs still surface.
                var meta = (JObject?)toolResult["_meta"] ?? new JObject();
                meta["background_jobs"] = jobsArr;
                toolResult["_meta"] = meta;
            }
            registry.MarkSeen(sessionId, snapshot.Select(j => j.Id));
        }

        /// <summary>
        /// Default token limit reported in <c>_meta.tokens</c>. Configurable; default 25000.
        /// </summary>
        internal const int MetaTokenLimit = 25000;

        /// <summary>
        /// Tracks tool-result envelopes whose <c>_meta.tokens</c> handling was already
        /// completed in-memory (e.g. inside <see cref="Program.BuildToolResultContent"/>),
        /// so <see cref="InjectMetaTokens"/> can skip re-parsing <c>content[0].text</c>.
        /// </summary>
        private static readonly System.Runtime.CompilerServices.ConditionalWeakTable<JObject, object?> _metaTokensHandled =
            new System.Runtime.CompilerServices.ConditionalWeakTable<JObject, object?>();

        private static readonly object _metaTokensHandledSentinel = new object();

        [ThreadStatic]
        private static CountingCharWriter? t_countingCharWriter;

        private sealed class CountingCharWriter : System.IO.TextWriter
        {
            public override System.Text.Encoding Encoding => System.Text.Encoding.UTF8;
            public int Count;

            public void Reset() => Count = 0;

            public override void Write(char value) => Count++;

            public override void Write(string? value)
            {
                if (!string.IsNullOrEmpty(value)) Count += value.Length;
            }

            public override void Write(char[] buffer, int index, int count)
            {
                if (buffer != null && count > 0) Count += count;
            }

            public override void Write(ReadOnlySpan<char> buffer)
            {
                Count += buffer.Length;
            }
        }

        internal static void MarkMetaTokensHandled(JObject toolResult)
        {
            if (toolResult != null)
            {
                _metaTokensHandled.AddOrUpdate(toolResult, _metaTokensHandledSentinel);
            }
        }

        internal static bool IsMetaTokensHandled(JObject toolResult)
            => toolResult != null && _metaTokensHandled.TryGetValue(toolResult, out _);

        internal static int MeasureSerializedCharCount(JToken token)
        {
            if (token == null) return 0;
            var writer = t_countingCharWriter ??= new CountingCharWriter();
            writer.Reset();
            using (var jw = new Newtonsoft.Json.JsonTextWriter(writer)
            {
                Formatting = Newtonsoft.Json.Formatting.None,
                CloseOutput = false
            })
            {
                token.WriteTo(jw);
                jw.Flush();
            }
            return writer.Count;
        }

        internal static bool TryAttachMetaTokensInPlace(JObject inner, int preInjectedCharLength)
        {
            if (inner == null) return false;
            var meta = (JObject?)inner["_meta"] ?? new JObject();
            if (meta["tokens"] != null) return false;

            // Estimate the emitted size from the pre-injection length plus a constant
            // for the injected block, instead of a throwaway full serialize.
            bool hadMeta = inner["_meta"] != null;
            int blockOverhead = (hadMeta ? 0 : "\"_meta\":{}".Length + 1)
                                + ",\"tokens\":{\"used\":1234567,\"limit\":".Length
                                + MetaTokenLimit.ToString().Length
                                + "}".Length;
            int used = Math.Max(1, (int)Math.Round((preInjectedCharLength + blockOverhead) / 4.0));
            var tokenBlock = new JObject
            {
                ["used"] = used,
                ["limit"] = MetaTokenLimit
            };
            if (used > MetaTokenLimit / 2)
            {
                tokenBlock["hint"] = used > MetaTokenLimit
                    ? "Response exceeds token limit. Use fields/axiCompact=true, narrower filters, or pagination to reduce size."
                    : "Response is over 50% of the token limit. Consider fields/axiCompact=true or pagination for follow-up calls.";
            }
            meta["tokens"] = tokenBlock;
            inner["_meta"] = meta;
            return true;
        }

        /// <summary>
        /// Injects <c>_meta.tokens</c> into the inner JSON payload carried by
        /// <c>toolResult.content[0].text</c>.  Tokens are estimated as
        /// <c>Math.Round(charCount / 4)</c>.  When <c>_meta.tokens</c> already exists it is
        /// merged rather than replaced.  A non-null <c>hint</c> is added when usage exceeds
        /// 50% of <see cref="MetaTokenLimit"/>.
        /// </summary>
        internal static void InjectMetaTokens(JObject toolResult)
        {
            // Terse mode: the _meta.tokens used/limit block is UX sugar for LLM
            // self-pagination; terse deployments opt out of paying ~60-90 bytes
            // per response for it.
            if (toolResult == null || Program.TerseResponsesEnabled() || IsMetaTokensHandled(toolResult)) return;

            try
            {
                var content = toolResult["content"] as JArray;
                var first = content?[0] as JObject;
                var textToken = first?["text"];
                if (first == null || textToken == null) return;

                string textStr = textToken.ToString();

                JObject? inner;
                try { inner = JObject.Parse(textStr); }
                catch { return; /* non-JSON text payload — leave alone */ }

                if (TryAttachMetaTokensInPlace(inner, textStr.Length))
                {
                    first["text"] = inner.ToString(Newtonsoft.Json.Formatting.None);
                }
                MarkMetaTokensHandled(toolResult);
            }
            catch { /* token injection must never break the response */ }
        }

        /// <summary>
        /// Resolves a background-job ID from lifecycle tool arguments.
        /// Tries <c>job_id</c>, then <c>jobId</c>, then <c>target</c> (the lifecycle tool's
        /// conventional parameter), returning the first non-empty value found.
        /// </summary>
        internal static string? ResolveJobId(JObject? args)
        {
            var v = args?["job_id"]?.ToString();
            if (!string.IsNullOrWhiteSpace(v)) return StripOpPrefix(v);
            v = args?["jobId"]?.ToString();
            if (!string.IsNullOrWhiteSpace(v)) return StripOpPrefix(v);
            v = args?["target"]?.ToString();
            if (!string.IsNullOrWhiteSpace(v)) return StripOpPrefix(v);
            return null;
        }

        // v2.6.2 (Item B follow-up): callers pass `target=op:<jobId>` to lifecycle cancel,
        // but JobRegistry keys are the raw GUID. Without stripping here, Cancel falls
        // through to the OperationTracker path and returns NotFound even when the job
        // is registered.
        private static string? StripOpPrefix(string? s)
        {
            if (s == null) return null;
            return s.StartsWith("op:", StringComparison.OrdinalIgnoreCase) ? s.Substring(3) : s;
        }

        /// <summary>
        /// Returns a terse error envelope containing only <c>message</c>, <c>code</c>, and <c>hint</c>.
        /// Stack traces and full SDK diagnostics are dropped by default. Pass <paramref name="verbose"/> = true
        /// (via the <c>verbose_errors</c> tool argument) to get the full original envelope.
        /// </summary>
        // v2.8.0 canonical error envelope nests code/message/hint/nextSteps under an
        // `error` sub-object: { status:"error", error:{ code, message, hint, ... }, ... }.
        // Legacy/flat envelopes put them at the top level. Resolve a field from the
        // canonical sub-object first, then fall back to the top level so both shapes
        // trim correctly. Without this, `error["message"]` is null for a canonical
        // envelope and the old `?? error["error"]?.ToString()` fallback serialized the
        // entire sub-object — whose first line is "{" — producing the {"message":"{"}
        // false error that masked every validation diagnostic (issue #24).
        private static JToken? ResolveErrorField(JObject? error, string key)
        {
            if (error == null) return null;
            if (error["error"] is JObject inner && inner[key] != null) return inner[key];
            return error[key];
        }

        private static string ResolveErrorMessage(JObject? error)
        {
            string? msg = ResolveErrorField(error, "message")?.ToString();
            // Last-resort legacy shape: `error` is a bare string, not a sub-object.
            if (string.IsNullOrEmpty(msg) && error?["error"] is { Type: JTokenType.String } legacyError)
                msg = legacyError.ToString();
            return string.IsNullOrEmpty(msg) ? "Unknown error" : msg;
        }

        // The SDK lists the reasons of a refusal as "\r\n* reason" lines under a header ending
        // in ':' (KBObjectManager.NotifyDeleteErrors: "Object(s) could not be deleted:").
        // Keeping only the header leaves the caller without the reason, so the bullets that
        // directly follow such a header stay, on the same line. Anything else is still dropped.
        internal static string TerseErrorMessage(string msg)
        {
            var lines = msg.Split('\n');
            string head = lines[0].Trim();
            if (!head.EndsWith(":", StringComparison.Ordinal)) return head;
            var reasons = new List<string>();
            for (int i = 1; i < lines.Length; i++)
            {
                string line = lines[i].Trim();
                if (!line.StartsWith("* ", StringComparison.Ordinal)) break;
                reasons.Add(line.Substring(2).Trim());
            }
            return reasons.Count == 0 ? head : head + " " + string.Join("; ", reasons);
        }

        private const int MaxTerseValidationDiagnostics = 20;

        internal static JObject TrimErrorEnvelope(JObject error, bool verbose)
        {
            if (verbose) return error; // pass-through
            var trimmed = new JObject();
            // first line of message only (plus the SDK's reason bullets, see TerseErrorMessage)
            var msg = ResolveErrorMessage(error);
            trimmed["message"] = TerseErrorMessage(msg);
            var code = ResolveErrorField(error, "code");
            if (code != null) trimmed["code"] = code;
            var hint = ResolveErrorField(error, "hint");
            if (hint != null) trimmed["hint"] = hint;
            // v2.6.9: preserve a small allowlist of routing/diagnosis fields that
            // an LLM needs to self-correct on the next call. Without them the
            // agent sees "WorkWithPlus cannot be applied to a Procedure." and has
            // to guess what IS valid; `validParentTypes` answers that in one hop.
            // `status` is preserved when it carries a non-Error semantic
            // (NotImplemented, NotApplicable, etc.) so the LLM can branch on it.
            string[] routingKeys = { "parentType", "validParentTypes", "patternKey", "target", "type" };
            foreach (var k in routingKeys)
            {
                if (error[k] != null) trimmed[k] = error[k];
            }
            // Friction 2026-05-25 item #5 — verification/validation failure
            // diagnostics. When the SDK rejects a write because the persisted
            // XML doesn't match the requested (Pattern write verification
            // failed, Visual write failed with sanitisation, etc.), the agent
            // needs the actual diff to fix the next call. The terse default
            // dropped `details` + `verifyDiff` so the agent saw only "Pattern
            // write verification failed" with no clue what was rejected.
            // Allowlist these when present — they're small structured objects.
            string[] diagnosticKeys = {
                "details", "exceptionType", "failureTrace", "verifyDiff", "suggestion", "persistedSnippet", "requestedSnippet",
                "availableParts", "part", "objectName", "objectType",
                // Patch persistence receipt: these fields must survive terse error
                // projection so WriteNotPersisted still tells the caller what the SDK
                // saved, what the forced re-read proved, and whether rollback landed.
                "saved", "verified", "persisted", "persistedState", "persistedVerified", "requestedHash", "durable", "requiredAtUtc",
                "retryable", "reconciliationRequired", "verifiedByReadback", "implicitLifecycleOperations",
                // Cancellation stops the client's wait, not the SDK write. The cache needs this
                // explicit marker to preserve its durable fence; the caller needs the operation to inspect.
                "mutationOutcomeUnknown", "operationId", "commitState", "rereadConfirmed",
                "persistedHash", "normalizedRequestedHash", "normalizedPersistedHash",
                "persistedMatchCount", "oldContentPresent", "verification", "rollback",
                "rolledBack", "versionToken", "persistedVerifyError", "mismatchKind", "replacementPresent",
                // issue #542: Structure writer rollback evidence (which members the SDK
                // refused, whether a revert was attempted, and why it could not be verified).
                "unappliedMembers", "rollbackAttempted", "rollbackError",
                // genexus_properties set: which written properties the rollback put back (names only), and whether the
                // batch's transaction committed; its persisted value is listed with the patch receipt fields above.
                "committed", "persistenceStateKnown", "propertiesRestored", "propertiesNotRestored",
                "reReadConfirmed", "commentOnly", "commentStyle", "before", "after",
                "matchedCount", "implicitOperations", "diagnosticContext",
                // Patch safety evidence: retain the distinction between a save attempt
                // and verified persistence, plus the fresh-read failure envelope. These
                // fields are part of the fail-closed patch contract, not debug-only detail.
                "saveAttempted", "verificationUnavailable", "postSaveVerification",
                "readCode", "readCompleted", "readError", "sdkSaveCompleted", "persistedStateKnown",
                "implicitLifecycleActions", "mutation", "partialPersistenceDetected",
                "requireObjectSave", "objectSaved", "partPersisted", "saveContract", "metadataStampPersisted",
                "requiredPins", "effectivePins", "profileRevision", "profileRevisionSource", "phase", "persistabilityVerified",
                // Isolation refusal: every independent blocker with its remediation, beside the pin evidence above.
                "blocker", "reason", "reasonCode", "blockers",
                "isolation", "writeAttempted", "verificationCompleted", "persistenceUncertain",
                "transactionRolledBack", "rollbackVerified", "otherPartsIntact", "otherObjectMetadataIntact",
                // Isolated Events save failure diagnostics: where the save stopped and the
                // sanitized SDK cause. Without them a failed save reads as a bare "Erro".
                "savePhase", "verificationPhase", "innerMessages", "innerExceptionTypes", "sdkMessages",
                "sourceValidationErrors", "originalError", "sdkMessagesTruncated", "sdkMessagesError",
                "verificationFailure", "saveFailureMessage",
                // Other objects that differ between the save's inventories: the ones it cannot clear
                // (unexpectedChangedObjects/Details), the ones the pre-commit inventory showed before a
                // rollback undid them (preCommitUnexpectedChangedObjects/Details), the ones another process
                // wrote outside the save window (concurrentChanges), the window itself and the verdict on
                // the target alone. Without them the caller knows that something else changed, not what.
                "unexpectedChangedObjects", "unexpectedChangedObjectDetails", "unexpectedChangedObjectDetailsTruncated",
                "preCommitUnexpectedChangedObjects", "preCommitUnexpectedChangedObjectDetails",
                "preCommitUnexpectedChangedObjectDetailsTruncated",
                "concurrentChanges", "concurrentChangeCount", "concurrentChangesTruncated",
                "saveWindow", "writeVerifiedForTarget", "retrySafe",
                // The window the pre-commit check used, what another process changed outside it, and the fresh read of the
                // target before commit with its Kind: a refused or committed save explains why it went the way it did.
                "preCommitSaveWindow", "preCommitConcurrentChanges", "preCommitConcurrentChangeCount",
                "preCommitConcurrentChangesTruncated", "freshStampAtPreCommit", "freshStampAtPreCommitKind", "freshStampError",
                // Patch NoMatch diagnostics are nested in the worker's canonical
                // error envelope; keep them at the response level named by the
                // synthesized inspect_near_match hint.
                "nearMatches", "nearMatchHint", "nearMatchHintDetail", "eolDiff", "literalEscapeSequences", "literalEscapeHint",
                // Source-write preflight (TextPayloadGuard, #1114): preserve 1-based line
                // locations and detected sequences/typographic glyphs through terse trimming.
                "line", "lines", "field", "literalSequences", "typographicCharacters",
                "firstLiteralIndex", "hasActualLineBreaks",
                "did_you_mean", "noNearMatchHint",
                // Save+specify (SpecificationFailed): the itemized spc/gen diagnostics and
                // the stale-environment-copy warning are the whole point of the error.
                "diagnostics", "warnings", "staleEnvironmentCopy", "timedOut", "taskId",
                // object_atomic pre-flight: the hint tells the caller to read fieldErrors.
                "fieldErrors",
                // Results per item of a variable batch that failed (VariableBatchValidationFailed,
                // VariableNotPersisted), with the counts: which item to fix.
                "outcomes", "counts",
                // Optimistic-concurrency retry contract: a refused token is only useful if the
                // caller can see the token that is current.
                "currentVersion", "expectedVersion",
                // genexus_structure get_item_property / set_item_property: the version a write started from, why the saved
                // member did not match the request, the values an enumeration accepts and the spellings close to a mistyped
                // property. Without them a refusal only says "InvalidPropertyValue" or "SdtItemPropertyNotPersisted".
                "beforeVersion", "mismatchDetail", "allowedValues", "suggestions",
                // What the KB holds after a rollback that could not be confirmed, against what it held before the request.
                "storedChanges", "storedChangesTotal", "otherPartsChanged",
                // genexus_wwp add_layout: the stage a failure stopped at and the verification checks it failed.
                // Small on purpose; the full verification receipts stay in verbose_errors.
                "nativeOperation", "failureStage", "failedChecks",
                // genexus_wwp regenerate_derived: which objects were stale or missing a token, the
                // paste-ready token map, and the evidence of the unit's rollback.
                "staleObjects", "expectedVersions", "missing",
                // Folder/Module placement (genexus_properties move, genexus_create object_atomic): where the
                // destination resolved or stopped, the parent the SDK actually left, the persist path it
                // answered to, what changed, and the compensation that proves nothing was left behind.
                "placement", "expectedParent", "actualParent", "strategy", "strategyDetail",
                "changedParts", "notComparedParts", "propertyDifferences", "compensation",
                // genexus_delete_object refusal and dryRun: wouldDelete=false says the object was not deleted, and
                // foundModule is the module of the object found for a Module.Name target that another module refused.
                "wouldDelete", "foundModule",
                // Style writes (ThemeStyleUnresolvedReferences) and XPZ import (TransferImportDeclined): the gx-image() references that
                // name no Image object. Without them the caller knows the SDK refused the source, not what to create or import first.
                "unresolvedImageReferences",
                // Budget cut of an error envelope: the marker says lists and text were shortened, so the caller knows they are
                // partial. isTruncated stays out: the normalizer turns it into meta.truncated and a help line.
                "gatewayTruncationHint"
            };
            foreach (var k in diagnosticKeys)
            {
                var value = ResolveErrorField(error, k);
                if (value != null) trimmed[k] = value;
            }
            // Issue #260: pattern resolution errors name what the caller must pick next
            // (the instances of an ambiguous parent, the installed patterns, the patterns
            // an object has). Without them the error only says "name the instance".
            string[] patternChoiceKeys = { "candidates", "detectedPatterns", "availablePatterns", "existingPatterns" };
            foreach (var k in patternChoiceKeys)
            {
                var value = ResolveErrorField(error, k);
                if (value != null) trimmed[k] = value;
            }
            if (ConcurrencyErrorNormalizer.IsTableCode(code?.ToString())
                && ResolveErrorField(error, "dispatchState") != null)
            {
                // RFC #854 (Requirement 12.2, 12.6): a shared-mode Concurrency_Error_Table error, such as the broker's
                // Busy_Envelope or a normalized Worker write conflict. Its hint names the next action, so the wait, the
                // delivery state, the lock holder and expiry, the KB identity and the queue state must survive the terse
                // shape. Isolated_Mode errors carry no dispatchState and keep their existing terse shape.
                foreach (string key in new[] { "retryAfterMs", "dispatchState", "lockHolder", "lockExpiresAt",
                    "kbIdentityKey", "kbPath",
                    "runningOperation", "runningElapsedMs", "queuePosition", "queueDepth", "sessionQueueCap" })
                {
                    JToken? value = ResolveErrorField(error, key);
                    if (value != null) trimmed[key] = value;
                }
            }
            if (code?.ToString().StartsWith("Module", StringComparison.Ordinal) == true)
            {
                // Module failures attach a typed receipt at the envelope root,
                // while retry policy belongs to the canonical inner error.
                foreach (string key in new[] { "module", "version", "dryRun", "inventory", "plan",
                    "attemptedModules", "dependencies", "recoveryActions", "noMutation",
                    "stateChangedSincePlan", "outsidePlanChangeDetected", "sdkCache", "warnings", "stage", "verificationScope", "retryable", "reconciliationRequired",
                    "persisted", "persistedStateKnown", "verifiedByReadback", "implicitLifecycleOperations" })
                {
                    JToken? value = ResolveErrorField(error, key);
                    if (value != null) trimmed[key] = value;
                }
                if (ResolveErrorField(error, "diagnostic") is JObject diagnostic)
                {
                    var safeDiagnostic = new JObject();
                    foreach (string key in new[] { "exceptionType", "parameter", "callSites" })
                        if (diagnostic[key] != null) safeDiagnostic[key] = diagnostic[key];
                    trimmed["diagnostic"] = safeDiagnostic;
                }
            }
            if (code?.ToString().Contains("Combo", StringComparison.Ordinal) == true)
            {
                // genexus_wwp set_combo_properties refusals and failures: the typed receipt the
                // caller corrects the next call with (which key the SDK would discard and the
                // nearest supported one, what the control must be configured as, which names
                // are valid) and the persistence/rollback evidence of a failed write.
                foreach (string key in new[] { "property", "properties", "unknown", "supported", "unresolved", "current",
                    "requires", "visibleIf", "sdkName", "discardedOnSave", "requested", "matches", "available", "element",
                    "detail", "partialPersistence", "patternReReadConfirmed", "webFormProjectionConfirmed", "snapshot",
                    "rollbackPerformed", "versionTokenBefore", "lifecycleExecuted" })
                {
                    JToken? value = ResolveErrorField(error, key);
                    if (value != null) trimmed[key] = value;
                }
            }
            if (code?.ToString().StartsWith("WwpRegenerate", StringComparison.Ordinal) == true)
            {
                // genexus_wwp regenerate_derived failures: what the engine reported, which objects fell
                // outside the requested scope, the contract that still disagrees, and whether the whole
                // unit was restored and proved by a fresh re-read.
                foreach (string key in new[] { "engine", "outOfScope", "diff", "contractConsistency", "snapshot",
                    "rollback", "rollbackPerformed", "rollbackVerified", "partialPersistence", "persisted",
                    "patternSha256Before", "patternSha256After", "lifecycleExecuted" })
                {
                    JToken? value = ResolveErrorField(error, key);
                    if (value != null) trimmed[key] = value;
                }
            }
            if (code?.ToString().StartsWith("WwpTemplate", StringComparison.Ordinal) == true)
            {
                // genexus_properties WorkWithPlus template refusal: each check the type or the XML failed, so the caller
                // corrects the template and sends it again.
                JToken? violations = ResolveErrorField(error, "violations");
                if (violations != null) trimmed["violations"] = violations;
            }
            if (string.Equals(code?.ToString(), "WebFormValidationFailed", StringComparison.Ordinal))
            {
                // Issue #830: the SDK validator's own list of what it rejected (code, text, source, positions) is the
                // whole point of this refusal, and its hint tells the caller to fix "the listed controls/attributes".
                // The list is capped here, with its total; the verbose envelope keeps it whole.
                foreach (string key in new[] { "validationAvailable", "validationError" })
                {
                    JToken? value = ResolveErrorField(error, key);
                    if (value != null) trimmed[key] = value;
                }
                if (ResolveErrorField(error, "validationDiagnostics") is JArray validationDiagnostics)
                {
                    trimmed["validationDiagnostics"] = new JArray(validationDiagnostics.Take(MaxTerseValidationDiagnostics));
                    if (validationDiagnostics.Count > MaxTerseValidationDiagnostics)
                    {
                        trimmed["validationDiagnosticsTotal"] = validationDiagnostics.Count;
                        trimmed["validationDiagnosticsTruncated"] = true;
                    }
                }
            }
            if ((code?.ToString() ?? string.Empty).StartsWith("TransferImport", StringComparison.Ordinal))
            {
                // genexus_transfer action=import refusals (TransferImportFidelityFailed, TransferImportDeclined, TransferImportFailed,
                // TransferImportVerificationUnavailable): whether the SDK said anything at all, what it said and, for a fidelity
                // failure, which object's WebForm differed and how the repair and the rollback ended. Without them the caller knows
                // that the import failed but not on which object, so it cannot tell a problem of the package from one of the SDK.
                // The lists and the long texts are capped here, with their totals; verbose_errors keeps them whole.
                foreach (string key in new[] { "imported", "fidelityVerified", "diagnosticsAvailable", "diagnosticsTruncated" })
                {
                    JToken? value = ResolveErrorField(error, key);
                    if (value != null) trimmed[key] = value;
                }
                if (ResolveErrorField(error, "sdkDiagnostics") is JArray sdkDiagnostics)
                    BoundImportDiagnostics(trimmed, sdkDiagnostics);
                if (ResolveErrorField(error, "fidelity") is JObject importFidelity)
                    trimmed["fidelity"] = BoundImportFidelity(importFidelity);
            }
            string receiptCode = code?.ToString() ?? string.Empty;
            if ((receiptCode.StartsWith("Pattern", StringComparison.Ordinal)
                    || receiptCode.StartsWith("WwpLayout", StringComparison.Ordinal)
                    || receiptCode.StartsWith("WwpProjection", StringComparison.Ordinal))
                && (ResolveErrorField(error, "commitCompleted") != null || ResolveErrorField(error, "persistenceState") != null))
            {
                // PatternInstance write receipt: whether the commit happened, what an independent re-read
                // observed, and the parent projection and restoration evidence the caller inspects before
                // retrying. Gated on the receipt itself so unrelated errors keep their terse shape.
                // Patch, visual-write, WebForm and TransactionRecords errors report persistenceState too; the
                // Pattern* codes of the pattern writers and the WwpLayout*/WwpProjection* codes of add_layout
                // keep their snapshot path and hashes out of the terse shape.
                foreach (string key in new[] { "persistenceState", "commitCompleted", "snapshot", "stateRestoredExactly",
                    "rollbackPerformed", "beforeHash", "projection", "restorationVerification",
                    "hostHashBefore", "parentHashBefore", "transactionFinalizationError", "verificationError",
                    "flushError", "readCacheInvalidationError", "applyOnSaveReenabled" })
                {
                    JToken? value = ResolveErrorField(error, key);
                    if (value != null) trimmed[key] = value;
                }
                // The WorkWithPlus flow records the cause of a part save it swallowed as one sanitized line;
                // the generic writer keeps the raw exception text in an object, which stays verbose-only.
                if (ResolveErrorField(error, "sdkSaveError") is { Type: JTokenType.String } sdkSaveError)
                    trimmed["sdkSaveError"] = sdkSaveError;
            }
            // genexus_wwp add_grid_variable refusal (WwpProjectionNotConfirmed): the WebForm the write was verified against, so
            // the caller sees the grids and columns the form actually holds (#638). The lists are capped in the terse envelope,
            // with their totals; the verbose envelope keeps them whole.
            if (receiptCode.StartsWith("WwpProjection", StringComparison.Ordinal)
                && ResolveErrorField(error, "webFormProjection") is JObject webFormProjection)
                trimmed["webFormProjection"] = BoundWebFormProjection(webFormProjection);
            if (code?.ToString().StartsWith("ControlConditionCarriers", StringComparison.Ordinal) == true)
            {
                // Issue #711: a refused WebForm write that would leave a control's Conditions
                // different in its two property bags. The caller fixes the next call from the
                // per-control values and the bag the IDE reads.
                foreach (string key in new[] { "divergences", "canonicalCarrier", "savePathExercised", "dryRun" })
                {
                    JToken? value = ResolveErrorField(error, key);
                    if (value != null) trimmed[key] = value;
                }
            }
            string? status = error["status"]?.ToString();
            if (!string.IsNullOrEmpty(status) &&
                !string.Equals(status, "Error", StringComparison.OrdinalIgnoreCase))
            {
                trimmed["status"] = status;
            }
            // Friction 2026-05-22 #63: surface a structured "what to do next"
            // hint on every error envelope. Pre-existing suggested_next_step
            // (e.g. from the worker's write_not_persisted path) is preserved;
            // otherwise we synthesize one from the error code / message text.
            JToken? existing = error["suggested_next_step"] ?? AttachSuggestedNextStep(error);
            if (existing != null) trimmed["suggested_next_step"] = existing;
            return trimmed;
        }

        // The lists of a WebForm projection (grids and columns) keep this many entries in the terse envelope.
        private const int WebFormProjectionListLimit = 50;

        // A copy of the projection whose long lists keep their first entries, with the length they had as <name>Total.
        private static JObject BoundWebFormProjection(JObject projection)
        {
            var bounded = new JObject();
            foreach (var property in projection.Properties())
            {
                if (property.Value is JArray items && items.Count > WebFormProjectionListLimit)
                {
                    bounded[property.Name] = new JArray(items.Take(WebFormProjectionListLimit).Select(item => item.DeepClone()));
                    bounded[property.Name + "Total"] = items.Count;
                }
                else bounded[property.Name] = property.Value.DeepClone();
            }
            return bounded;
        }

        // The terse envelope of a failed XPZ import keeps this many SDK messages and object mismatches, and this many characters
        // of each text.
        private const int MaxTerseImportDiagnostics = 20;
        private const int MaxTerseImportMismatches = 10;
        private const int MaxTerseImportText = 500;

        private static string BoundImportText(string text)
        {
            if (text.Length <= MaxTerseImportText) return text;
            int cut = MaxTerseImportText;
            if (char.IsHighSurrogate(text[cut - 1])) cut--; // never split a surrogate pair
            return text.Substring(0, cut) + "... (" + (text.Length - cut) + " more characters; verbose_errors keeps them)";
        }

        private static JToken BoundImportValue(JToken value) =>
            value.Type == JTokenType.String ? new JValue(BoundImportText(value.ToString())) : value.DeepClone();

        // The messages the terse envelope keeps when the SDK said more than the cap: errors first, then warnings, then the rest,
        // each group in the order the SDK emitted it, and the kept ones back in their original order. The cause of a refusal is
        // often an error that follows many information lines (the exception of a failed import is the last record), which a plain
        // "first N" would drop.
        private static IEnumerable<JToken> PickImportDiagnostics(JArray diagnostics)
        {
            if (diagnostics.Count <= MaxTerseImportDiagnostics) return diagnostics;
            return diagnostics
                .Select((item, index) => (item, index))
                .OrderBy(entry => ImportDiagnosticRank(entry.item))
                .ThenBy(entry => entry.index)
                .Take(MaxTerseImportDiagnostics)
                .OrderBy(entry => entry.index)
                .Select(entry => entry.item)
                .ToList();
        }

        private static int ImportDiagnosticRank(JToken item)
        {
            string? severity = (item as JObject)?["severity"]?.ToString();
            if (severity != null && severity.StartsWith("Error", StringComparison.OrdinalIgnoreCase)) return 0;
            if (severity != null && severity.StartsWith("Warn", StringComparison.OrdinalIgnoreCase)) return 1;
            return 2;
        }

        // sdkDiagnostics is always present in the terse envelope, empty too: an empty list is the answer "the SDK supplied no
        // diagnostic", which the caller needs in order to stop looking for one.
        private static void BoundImportDiagnostics(JObject trimmed, JArray diagnostics)
        {
            var kept = new JArray();
            foreach (JToken item in PickImportDiagnostics(diagnostics))
            {
                if (item is JObject message)
                {
                    var bounded = new JObject();
                    foreach (JProperty property in message.Properties())
                        bounded[property.Name] = BoundImportValue(property.Value);
                    kept.Add(bounded);
                }
                else kept.Add(BoundImportValue(item));
            }
            trimmed["sdkDiagnostics"] = kept;
            if (diagnostics.Count > MaxTerseImportDiagnostics)
            {
                trimmed["sdkDiagnosticsTotal"] = diagnostics.Count;
                trimmed["sdkDiagnosticsTruncated"] = true;
            }
        }

        // A copy of the fidelity block of a failed import for the terse envelope: the counters whole, the mismatches capped with
        // their total, each mismatch with its diffs capped and the answer of its repair reduced to a code and a message.
        internal static JObject BoundImportFidelity(JObject fidelity)
        {
            var bounded = new JObject();
            foreach (JProperty property in fidelity.Properties())
            {
                if (property.Name == "mismatches" && property.Value is JArray mismatches)
                {
                    var kept = new JArray();
                    foreach (JToken mismatch in mismatches.Take(MaxTerseImportMismatches))
                        kept.Add(mismatch is JObject entry ? BoundImportMismatch(entry) : mismatch.DeepClone());
                    bounded["mismatches"] = kept;
                    if (mismatches.Count > MaxTerseImportMismatches)
                    {
                        bounded["mismatchesTotal"] = mismatches.Count;
                        bounded["mismatchesTruncated"] = true;
                    }
                }
                else bounded[property.Name] = property.Value.DeepClone();
            }
            return bounded;
        }

        private static JObject BoundImportMismatch(JObject mismatch)
        {
            var bounded = new JObject();
            foreach (JProperty property in mismatch.Properties())
            {
                if (property.Name == "repairResponse")
                {
                    // The whole answer of the repair write stays in verbose_errors; why it failed is its code and its message.
                    if (property.Value is JObject repair)
                    {
                        string? repairStatus = repair["status"]?.ToString();
                        if (!string.IsNullOrEmpty(repairStatus)) bounded["repairStatus"] = repairStatus;
                        string? repairCode = ResolveErrorField(repair, "code")?.ToString();
                        if (!string.IsNullOrEmpty(repairCode)) bounded["repairCode"] = repairCode;
                        string repairMessage = ResolveErrorMessage(repair);
                        if (!string.Equals(repairMessage, "Unknown error", StringComparison.Ordinal))
                            bounded["repairMessage"] = BoundImportText(TerseErrorMessage(repairMessage));
                    }
                    continue;
                }
                bounded[property.Name] = BoundImportValue(property.Value);
            }
            return bounded;
        }

        /// <summary>
        /// Friction 2026-05-22 #63: turn an error envelope into a structured
        /// "next-step" hint. Pure function — code/message pattern matching, no
        /// I/O. Returns null when the error doesn't match any registered
        /// recovery shape (TrimErrorEnvelope then falls back to message+hint).
        /// </summary>
        public static JObject? AttachSuggestedNextStep(JObject? error)
        {
            if (error == null) return null;
            string? code =ResolveErrorField(error, "code")?.ToString() ?? error["status"]?.ToString();
            string msg = ResolveErrorMessage(error);
            if (string.Equals(msg, "Unknown error", StringComparison.Ordinal)) msg = "";

            // Patch NoMatch — point at fuzzy/eolDiff (already in payload as
            // nearMatches/eolDiff/did_you_mean); next-step tells the agent how
            // to consume them.
            if (string.Equals(code, "patch_no_match", StringComparison.OrdinalIgnoreCase)
                || string.Equals(code, "NoMatch", StringComparison.OrdinalIgnoreCase)
                || (msg.IndexOf("Context not found", StringComparison.OrdinalIgnoreCase) >= 0)
                || (msg.IndexOf("Ambiguous patch", StringComparison.OrdinalIgnoreCase) >= 0))
            {
                return new JObject
                {
                    ["action"] = "inspect_near_match",
                    ["hint"] = "Patch context did not match. Inspect response.nearMatches / response.eolDiff / response.did_you_mean for the closest source window. Re-issue with the exact tabs/EOLs/whitespace of one of those, or pass replaceAll=true if you intended every occurrence."
                };
            }

            // Visual write failure — point at LayoutGotchaScanner / inspect.
            if (string.Equals(code, "visual_write_failed", StringComparison.OrdinalIgnoreCase)
                || (msg.IndexOf("Invalid visual XML", StringComparison.OrdinalIgnoreCase) >= 0)
                || (msg.IndexOf("Visual part not found", StringComparison.OrdinalIgnoreCase) >= 0))
            {
                return new JObject
                {
                    ["action"] = "run_layout_gotcha_scanner",
                    ["hint"] = "Visual part write failed. Use genexus_inspect include=structure to fetch the live layout, then check response.layoutGotchas for the structural rule that the SDK rejects (gxButton custom events in html-form, ControlType misspellings, missing AttID/DataField, etc.). Fix the offending element and retry."
                };
            }

            // KB_AMBIGUOUS / KB_CONTEXT_REQUIRED — point at the kb parameter or session selection.
            if (string.Equals(code, "KB_AMBIGUOUS", StringComparison.OrdinalIgnoreCase)
                || string.Equals(code, "KB_CONTEXT_REQUIRED", StringComparison.OrdinalIgnoreCase)
                || (msg.IndexOf("KB_AMBIGUOUS", StringComparison.OrdinalIgnoreCase) >= 0)
                || (msg.IndexOf("KB_CONTEXT_REQUIRED", StringComparison.OrdinalIgnoreCase) >= 0)
                || (msg.IndexOf("multiple KBs", StringComparison.OrdinalIgnoreCase) >= 0)
                || (msg.IndexOf("Multiple Knowledge Bases", StringComparison.OrdinalIgnoreCase) >= 0))
            {
                return new JObject
                {
                    ["action"] = "specify_kb",
                    ["hint"] = "Explicit KB context is required for this session. For a session-wide selection, run genexus_kb action=select alias=<alias> (or action=set_default alias=<alias>). For a one-off call, pass kb=<alias>. Use genexus_whoami or genexus_kb action=list to inspect available aliases."
                };
            }

            // spc0150 build failure — point at the extract_to_procedure recipe.
            if (string.Equals(code, "LintSpc0150ForEachAttributeWrite", StringComparison.OrdinalIgnoreCase)
                || (msg.IndexOf("spc0150", StringComparison.OrdinalIgnoreCase) >= 0)
                || (msg.IndexOf("Attribute cannot be assigned in this context", StringComparison.OrdinalIgnoreCase) >= 0))
            {
                return new JObject
                {
                    ["action"] = "recipe_extract_to_procedure",
                    ["hint"] = "spc0150 fires when a WebPanel Events block writes a transaction attribute inside For each. Call genexus_recipe { name: 'extract_to_procedure' } to get the step-by-step playbook for moving the attribute-write into a Procedure.",
                    ["recipe"] = "extract_to_procedure"
                };
            }

            // PartNotFound — point at genexus_read omitting part (to get full object or availableParts)
            if (string.Equals(code, "PartNotFound", StringComparison.OrdinalIgnoreCase)
                || (msg.IndexOf("Part not found", StringComparison.OrdinalIgnoreCase) >= 0)
                || (msg.IndexOf("part does not exist", StringComparison.OrdinalIgnoreCase) >= 0))
            {
                return new JObject
                {
                    ["action"] = "read_full_object",
                    ["tool"] = "genexus_read",
                    ["hint"] = "The requested part does not exist on this object type. Call genexus_read omitting 'part' (or part='all') to fetch all valid parts for this object in 1 call."
                };
            }

            // ObjectNotFound — point at genexus_query to find candidate names
            if (string.Equals(code, "ObjectNotFound", StringComparison.OrdinalIgnoreCase)
                || (msg.IndexOf("Object not found", StringComparison.OrdinalIgnoreCase) >= 0))
            {
                return new JObject
                {
                    ["action"] = "search_objects",
                    ["tool"] = "genexus_query",
                    ["hint"] = "Object not found with this exact name. Call genexus_query to search for similar names or partial matches."
                };
            }

            return null;
        }

        // Friction 2026-05-22: long builds (5-13min for popup compile) at the 90s cap
        // forced ~12 polls per build, each consuming a turn. 600s lets a single
        // long-poll cover the slowest realistic build.
        public const int MaxLongPollSeconds = 600;

        // Bug 2026-05-22: blocking the stdio response for >~60s with no traffic
        // makes Claude Code's MCP client treat the request as dead and close
        // the transport ("MCP error -32000: Connection closed"). When the
        // caller did NOT include a progressToken we have no way to keep the
        // client alive, so cap the effective wait below the observed client
        // timeout and let the caller re-poll. With a progressToken we emit
        // notifications/progress on HeartbeatIntervalSeconds and can safely
        // respect the full MaxLongPollSeconds.
        public const int SafeLongPollSecondsWithoutProgress = 50;

        // A genexus_properties set can take 50 to 54 s on one real host. With a progressToken the client receives notifications/progress,
        // so a property set may wait this long for the answer. Without a token the window above still caps the wait: the client closes
        // the transport after about 60 s of silence.
        public const int PropertySetWaitSecondsWithProgress = 90;
        public const int HeartbeatIntervalSeconds = 15;

        /// <summary>
        /// Awaits <paramref name="completion"/> while keeping a synchronous MCP request alive:
        /// when the client supplied a usable <paramref name="progressToken"/> and a
        /// <paramref name="heartbeat"/> writer, emits an MCP <c>notifications/progress</c> payload
        /// every <paramref name="heartbeatIntervalSeconds"/> until the work completes or
        /// <paramref name="timeoutMs"/> elapses. This is the spec-native keepalive for long-running
        /// synchronous tool calls (e.g. a first <c>apply_pattern</c>) so the client doesn't fire its
        /// own request timeout (<c>-32001</c>) on work that is still progressing on the server.
        /// Returns <c>true</c> when <paramref name="completion"/> finished, <c>false</c> on timeout.
        /// A heartbeat write that throws is swallowed — liveness signalling must never abort the call.
        /// </summary>
        internal static async Task<bool> AwaitWithHeartbeat(
            Task completion,
            int timeoutMs,
            JToken? progressToken,
            Func<JObject, Task>? heartbeat,
            string toolName,
            int heartbeatIntervalSeconds = HeartbeatIntervalSeconds,
            CancellationToken cancellationToken = default)
        {
            bool canHeartbeat = heartbeat != null
                && progressToken != null
                && progressToken.Type != Newtonsoft.Json.Linq.JTokenType.Null
                && heartbeatIntervalSeconds > 0;

            if (!canHeartbeat)
            {
                var done = await Task.WhenAny(completion, Task.Delay(timeoutMs, cancellationToken));
                return done == completion;
            }

            var deadlineTask = Task.Delay(timeoutMs, cancellationToken);
            int elapsedSec = 0;
            while (true)
            {
                var beatTask = Task.Delay(TimeSpan.FromSeconds(heartbeatIntervalSeconds), cancellationToken);
                var winner = await Task.WhenAny(completion, deadlineTask, beatTask);
                if (winner == completion) return true;
                if (winner == deadlineTask) return false;

                elapsedSec += heartbeatIntervalSeconds;
                var note = new JObject
                {
                    ["jsonrpc"] = "2.0",
                    ["method"] = "notifications/progress",
                    ["params"] = new JObject
                    {
                        ["progressToken"] = progressToken!.DeepClone(),
                        ["progress"] = elapsedSec,
                        ["message"] = $"{toolName} still running ({elapsedSec}s elapsed)…"
                    }
                };
                try { await heartbeat!(note); } catch { /* liveness signalling is best-effort */ }
            }
        }

        /// <summary>
        /// Long-polls <paramref name="registry"/> for <paramref name="jobId"/> until it reaches a terminal
        /// state or <paramref name="waitSeconds"/> elapses (clamped 0–<see cref="MaxLongPollSeconds"/>).
        /// Returns a status envelope.
        /// <list type="bullet">
        ///   <item><c>wait_seconds=0</c> (or omitted) → immediate single poll, no blocking.</item>
        ///   <item>Unknown job → envelope with <c>error="unknown_job_id"</c>.</item>
        ///   <item>Terminal job → returns immediately regardless of <paramref name="waitSeconds"/>.</item>
        ///   <item>When <paramref name="progressToken"/> is supplied and <paramref name="heartbeat"/> is non-null,
        ///         emits an MCP <c>notifications/progress</c> JSON-RPC payload every <see cref="HeartbeatIntervalSeconds"/>
        ///         so the client doesn't time out the in-flight request.</item>
        ///   <item>When no <paramref name="progressToken"/> is available the effective wait is capped at
        ///         <see cref="SafeLongPollSecondsWithoutProgress"/> regardless of the requested
        ///         <paramref name="waitSeconds"/> — callers re-poll to cover longer waits.</item>
        ///   <item>When <paramref name="cancellationToken"/> is signalled, returns a typed
        ///         request-cancelled envelope instead of waiting until the poll deadline.</item>
        /// </list>
        /// <paramref name="clock"/> drives the deadline and heartbeat schedule (the system clock
        /// when omitted), so a test can prove the safe-wait cap without waiting it out.
        /// </summary>
        internal static async Task<JObject> LongPollJob(
            BackgroundJobRegistry registry,
            string jobId,
            int waitSeconds,
            JToken? progressToken = null,
            Func<JObject, Task>? heartbeat = null,
            CancellationToken cancellationToken = default,
            string until = "terminal",
            TimeProvider? clock = null)
        {
            clock ??= TimeProvider.System;
            // Clamp wait_seconds to [0, MaxLongPollSeconds]
            int requestedWaitSeconds = Math.Min(Math.Max(waitSeconds, 0), MaxLongPollSeconds);

            // A JToken with Type=Null is not C# null but carries no useful progressToken
            // value (client sent `_meta.progressToken: null`). Treat it as absent so the
            // safe-wait cap fires and we don't emit progress notifications with a null token.
            bool hasUsefulProgressToken = progressToken != null && progressToken.Type != Newtonsoft.Json.Linq.JTokenType.Null;
            bool canHeartbeat = hasUsefulProgressToken && heartbeat != null;
            int effectiveWaitSeconds = canHeartbeat
                ? requestedWaitSeconds
                : Math.Min(requestedWaitSeconds, SafeLongPollSecondsWithoutProgress);
            bool capApplied = effectiveWaitSeconds < requestedWaitSeconds;
            string waitUntil = string.Equals(until, "terminal", StringComparison.OrdinalIgnoreCase)
                ? "terminal" : "change";
            bool waitForTerminal = waitUntil == "terminal";

            var startedAt = clock.GetUtcNow().UtcDateTime;
            var deadline = startedAt.AddSeconds(effectiveWaitSeconds);
            var nextHeartbeatAt = startedAt.AddSeconds(HeartbeatIntervalSeconds);
            JobEntry? job;
            string baselineStatus = string.Empty;
            string baselineUpdated = string.Empty;

            do
            {
                if (cancellationToken.IsCancellationRequested)
                {
                    return BuildRequestCancelledEnvelope(jobId);
                }

                job = registry.Get(jobId);
                if (job == null || effectiveWaitSeconds == 0)
                    break;

                string currentStatus = job.Status ?? string.Empty;
                string currentUpdated = job.LastUpdatedAt?.ToUniversalTime().ToString("o") ?? string.Empty;
                if (baselineStatus.Length == 0)
                {
                    baselineStatus = currentStatus;
                    baselineUpdated = currentUpdated;
                }
                bool nowTerminal = !string.Equals(currentStatus, "running", StringComparison.OrdinalIgnoreCase)
                    && !string.Equals(currentStatus, "queued", StringComparison.OrdinalIgnoreCase);
                bool changed = !string.Equals(currentStatus, baselineStatus, StringComparison.Ordinal)
                    || !string.Equals(currentUpdated, baselineUpdated, StringComparison.Ordinal);
                if (nowTerminal || (changed && !waitForTerminal))
                    break;

                if (canHeartbeat && clock.GetUtcNow().UtcDateTime >= nextHeartbeatAt)
                {
                    int elapsed = (int)(clock.GetUtcNow().UtcDateTime - startedAt).TotalSeconds;
                    var note = new JObject
                    {
                        ["jsonrpc"] = "2.0",
                        ["method"] = "notifications/progress",
                        ["params"] = new JObject
                        {
                            ["progressToken"] = progressToken!.DeepClone(),
                            ["progress"] = elapsed,
                            ["total"] = effectiveWaitSeconds,
                            ["message"] = $"job {jobId} still running ({elapsed}s elapsed, status={job.Status})"
                        }
                    };
                    try { await heartbeat!(note).ConfigureAwait(false); }
                    catch { /* heartbeat failure must not abort the poll */ }
                    nextHeartbeatAt = clock.GetUtcNow().UtcDateTime.AddSeconds(HeartbeatIntervalSeconds);
                }

                try
                {
                    await Task.Delay(250, cancellationToken).ConfigureAwait(false);
                }
                catch (OperationCanceledException)
                {
                    return BuildRequestCancelledEnvelope(jobId);
                }
            }
            while (clock.GetUtcNow().UtcDateTime < deadline);

            if (job == null)
            {
                return new JObject
                {
                    ["error"] = "unknown_job_id",
                    ["job_id"] = jobId
                };
            }

            var envelope = new JObject
            {
                ["job_id"] = job.Id,
                ["operationId"] = job.Id,
                ["status"] = job.Status,
                ["summary"] = job.Summary,
                ["completed_at"] = job.CompletedAt?.ToString("o"),
                ["estimated_seconds"] = job.EstimatedSeconds,
                ["result"] = job.Result,
                ["waitUntil"] = waitUntil,
                ["waitSatisfied"] = !string.Equals(job.Status, "running", StringComparison.OrdinalIgnoreCase)
                    && !string.Equals(job.Status, "queued", StringComparison.OrdinalIgnoreCase)
            };
            var queueMetadata = registry.GetLifecycleQueueMetadata(job.Id);
            foreach (var property in queueMetadata.Properties())
            {
                if (property.Name == "status" || property.Name == "operationId") continue;
                envelope[property.Name] = property.Value?.DeepClone();
            }

            // Surface the safe-wait cap so callers know to re-poll: we returned early
            // (relative to their requested wait_seconds) because no progressToken was
            // available to keep their connection alive past SafeLongPollSecondsWithoutProgress.
            if (capApplied && (string.Equals(job.Status, "running", StringComparison.OrdinalIgnoreCase)
                || string.Equals(job.Status, "queued", StringComparison.OrdinalIgnoreCase)))
            {
                envelope["capped"] = true;
                envelope["cappedAtSeconds"] = SafeLongPollSecondsWithoutProgress;
            }

            return envelope;
        }

        private static JObject BuildRequestCancelledEnvelope(string jobId)
        {
            return new JObject
            {
                ["error"] = new JObject
                {
                    ["code"] = -32800,
                    ["message"] = "Request cancelled by client"
                },
                ["cancelled"] = true,
                ["job_id"] = jobId
            };
        }

        // v2.6.4 (#18): lifecycle action=result for op:<id> reads the stored
        // JobEntry result. Extracted from Program.cs so it can be unit-tested
        // and so the result-envelope shape stays in lockstep with status long-poll.
        // isError is set when the job terminated in failed/cancelled — callers
        // that branch on isError get a clear pass/fail signal.
        internal static (JObject envelope, bool isError) BuildJobResultEnvelope(JobEntry job)
        {
            if (job == null)
                throw new ArgumentNullException(nameof(job));

            if (string.Equals(job.Status, "running", StringComparison.OrdinalIgnoreCase)
                || string.Equals(job.Status, "queued", StringComparison.OrdinalIgnoreCase))
            {
                bool queued = string.Equals(job.Status, "queued", StringComparison.OrdinalIgnoreCase);
                long queuedMs = job.QueuedMs;
                if (queued && job.QueuedAtUtc.HasValue)
                    queuedMs = Math.Max(0L, (long)(DateTime.UtcNow - job.QueuedAtUtc.Value).TotalMilliseconds);
                var pending = new JObject
                {
                    ["status"] = queued ? "Queued" : "Pending",
                    ["operationId"] = job.Id,
                    ["message"] = queued
                        ? "Operation is queued on the Worker FIFO. Poll genexus_lifecycle action=status target=op:" + job.Id + " or wait_until_done=true."
                        : "Operation still running. Poll genexus_lifecycle action=status target=op:" + job.Id + " (with wait_seconds>0 to long-poll), then call result once it terminates.",
                    ["startedAt"] = job.StartedAt.ToString("o"),
                    ["estimated_seconds"] = job.EstimatedSeconds,
                    ["queuePosition"] = queued && job.QueuePosition > 0 ? (JToken)job.QueuePosition : JValue.CreateNull(),
                    ["queuedMs"] = queuedMs
                };
                return (pending, isError: false);
            }

            var terminal = new JObject
            {
                ["status"] = job.Status,
                ["operationId"] = job.Id,
                ["jobId"] = job.Id,
                ["kind"] = job.Kind,
                ["summary"] = job.Summary,
                ["startedAt"] = job.StartedAt.ToString("o"),
                ["completedAt"] = job.CompletedAt?.ToString("o")
            };
            if (!string.IsNullOrWhiteSpace(job.WorkerTaskId)) terminal["workerTaskId"] = job.WorkerTaskId;
            // Issue #656: a stored payload that names another Worker task is not this
            // job's output. Refuse it rather than hand a caller the wrong job's errors.
            if (job.Result is JObject stored
                && job.Kind?.StartsWith("lifecycle/", StringComparison.OrdinalIgnoreCase) == true
                && !string.IsNullOrWhiteSpace(job.WorkerTaskId)
                && !ResultBelongsToWorkerTask(stored, job.Id, job.WorkerTaskId))
            {
                terminal["status"] = "Error";
                terminal["code"] = "ResultJobMismatch";
                terminal["message"] = "The stored result names a different Worker task than the one this job ran, so it was not returned.";
                terminal["hint"] = "Poll genexus_lifecycle action=status for this job, or re-run the operation.";
                return (terminal, isError: true);
            }
            if (job.Result != null) terminal["result"] = job.Result;
            if (job.Result is JObject storedResult) AttachErrorTruncation(terminal, storedResult);
            bool isErr = string.Equals(job.Status, "failed", StringComparison.OrdinalIgnoreCase)
                      || string.Equals(job.Status, "cancelled", StringComparison.OrdinalIgnoreCase)
                      // issue #79: a watchdog-stalled job is terminal AND an error — the
                      // SDK never answered, so the agent needs the recovery steps, not a
                      // neutral status.
                      || string.Equals(job.Status, "stalled", StringComparison.OrdinalIgnoreCase);
            // Friction 2026-05-22 item 10: when the inner BuildTaskStatus reports
            // 0 errors / 0 warnings / ExitCode=0 (or partial_success=true), respect
            // that over the registry's status flag. Race-safe: if the registry
            // stamped success=false but the build truly was a 0/0/0, the agent
            // would otherwise see an <e>error{}> envelope around "Build succeeded".
            // cancelled/stalled are excluded: their terminal meaning is authoritative and
            // must not be reclassified by the build-outcome heuristic (a stalled job's
            // envelope has no build fields, which the classifier would read as 0/0/0).
            if (isErr && job.Result is JObject inner
                && !string.Equals(job.Status, "cancelled", StringComparison.OrdinalIgnoreCase)
                && !string.Equals(job.Status, "stalled", StringComparison.OrdinalIgnoreCase))
            {
                var outcome = LifecycleResponseShaper.ClassifyBuildOutcome(inner);
                if (outcome == LifecycleResponseShaper.BuildOutcome.Success)
                    isErr = false;
                else if (outcome == LifecycleResponseShaper.BuildOutcome.PartialSuccess)
                {
                    isErr = false;
                    terminal["partial_success"] = true;
                    terminal["envelope"] = "warning";
                }
            }
            return (terminal, isErr);
        }

        /// <summary>
        /// True unless <paramref name="payload"/> stamps a task identity that is neither this
        /// Gateway job nor the Worker task it ran. The Worker stamps <c>TaskId</c> and
        /// <c>operationId</c> on every build result; a payload without either is not judged.
        /// </summary>
        internal static bool ResultBelongsToWorkerTask(JObject? payload, string? jobId, string? workerTaskId)
        {
            if (payload == null) return true;
            foreach (string field in new[] { "TaskId", "taskId", "operationId", "workerTaskId" })
            {
                string? stamped = payload[field]?.Type == JTokenType.String ? payload[field]!.ToString() : null;
                if (string.IsNullOrWhiteSpace(stamped)) continue;
                if (string.Equals(stamped, workerTaskId, StringComparison.OrdinalIgnoreCase)
                    || string.Equals(stamped, jobId, StringComparison.OrdinalIgnoreCase))
                    continue;
                return false;
            }
            return true;
        }

        /// <summary>
        /// States how much of the error list a result carries. The Worker keeps only the first
        /// entries of a long error list while its error count covers all of them, so without
        /// this a caller sees "80 errors" beside 50 entries and cannot tell why (#656).
        /// The omitted entries are only in <c>fullLogPath</c>; there is no further page.
        /// </summary>
        internal static void AttachErrorTruncation(JObject envelope, JObject result)
        {
            int? total = result["ErrorCount"]?.Value<int?>() ?? result["errorCount"]?.Value<int?>();
            JArray? shown = result["Errors"] as JArray ?? result["errors"] as JArray;
            if (total == null || shown == null) return;

            int omitted = Math.Max(0, total.Value - shown.Count);
            envelope["totalErrors"] = total.Value;
            envelope["shownErrors"] = shown.Count;
            envelope["omittedErrors"] = omitted;
            envelope["truncated"] = omitted > 0;
            string? fullLog = (result["FullLogPath"] ?? result["fullLogPath"])?.ToString();
            if (omitted > 0 && !string.IsNullOrWhiteSpace(fullLog)) envelope["fullLogPath"] = fullLog;
        }

        /// <summary>
        /// Issue #27 item 1: classify a worker Build/Status payload for job reconciliation.
        /// Returns <c>null</c> when the job should stay "running" (worker still building, or a
        /// transient/unparseable status), or a terminal resolution otherwise. Pure and
        /// side-effect-free so the reconcile decision is unit-testable without a live worker.
        ///
        /// <paramref name="workerStatus"/> is the unwrapped BuildTaskStatus JSON (status/Status,
        /// errorCount/ErrorCount, warningCount/WarningCount, message/Message). A worker "Error"
        /// whose message mentions "not found" is treated as tracking-lost (worker recycled and
        /// dropped its in-memory task map), not a build error.
        /// </summary>
        internal static (bool success, string summary, JObject result)? ClassifyWorkerBuildStatus(JObject? workerStatus)
        {
            if (workerStatus == null) return null;
            if (workerStatus["error"] != null) return null; // transient poll error

            string? s = workerStatus["status"]?.ToString() ?? workerStatus["Status"]?.ToString();
            if (string.IsNullOrEmpty(s)) return null;

            bool isError = string.Equals(s, "Error", StringComparison.OrdinalIgnoreCase);
            string? msg = workerStatus["message"]?.ToString() ?? workerStatus["Message"]?.ToString();
            bool trackingLost = isError && msg != null
                                && msg.IndexOf("not found", StringComparison.OrdinalIgnoreCase) >= 0;
            if (trackingLost)
            {
                return (false,
                    "Build tracking lost — the worker was recycled before this job resolved, so its outcome can't be confirmed. Re-run the build to verify.",
                    new JObject { ["status"] = "TrackingLost" });
            }

            bool terminal = string.Equals(s, "Succeeded", StringComparison.OrdinalIgnoreCase)
                         || string.Equals(s, "Failed", StringComparison.OrdinalIgnoreCase)
                         || string.Equals(s, "Error", StringComparison.OrdinalIgnoreCase)
                         || string.Equals(s, "Cancelled", StringComparison.OrdinalIgnoreCase)
                         || string.Equals(s, "ReorgRequired", StringComparison.OrdinalIgnoreCase);
            if (!terminal) return null; // still Running — genuinely in progress

            var outcome = LifecycleResponseShaper.ClassifyBuildOutcome(workerStatus);
            bool success = outcome == LifecycleResponseShaper.BuildOutcome.Success
                        || outcome == LifecycleResponseShaper.BuildOutcome.PartialSuccess;
            int errs = workerStatus["errorCount"]?.ToObject<int?>() ?? workerStatus["ErrorCount"]?.ToObject<int?>() ?? 0;
            int warns = workerStatus["warningCount"]?.ToObject<int?>() ?? workerStatus["WarningCount"]?.ToObject<int?>() ?? 0;
            string? failureOrigin = workerStatus["failureOrigin"]?.ToString() ?? workerStatus["FailureOrigin"]?.ToString();
            bool isWatchdog = string.Equals(failureOrigin, "watchdog_with_errors", StringComparison.OrdinalIgnoreCase)
                           || string.Equals(failureOrigin, "watchdog", StringComparison.OrdinalIgnoreCase);
            string summary = string.Equals(s, "ReorgRequired", StringComparison.OrdinalIgnoreCase)
                ? "Build All stopped because the KB requires reorganization; run action=reorg explicitly and retry."
                : outcome == LifecycleResponseShaper.BuildOutcome.Error
                ? (isWatchdog ? $"Build {s} (watchdog): {errs} errors, {warns} warnings" : $"Build {s}: {errs} errors, {warns} warnings")
                : success
                ? $"Build succeeded: {warns} warnings, {errs} errors"
                : $"Build {s}: {errs} errors, {warns} warnings";
            return (success, summary, workerStatus);
        }
    }
}
