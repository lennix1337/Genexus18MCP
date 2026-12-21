using System;
using System.IO;
using System.Reflection;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using System.Threading;
using System.Collections.Generic;
using System.Linq;
using GxMcp.Common.SharedHost;

namespace GxMcp.Gateway
{
    public class Configuration
    {
        // Configuration schema version is intentionally distinct from the MCP
        // response _meta.schemaVersion (mcp-axi/2).
        [JsonProperty("ConfigSchemaVersion")]
        public int? ConfigSchemaVersion { get; set; }

        [JsonProperty("GatewayMode")]
        public string? GatewayMode { get; set; }

        [JsonProperty("GeneXus")]
        public GeneXusConfig? GeneXus { get; set; }

        [JsonProperty("Server")]
        public ServerConfig? Server { get; set; }

        [JsonProperty("Logging")]
        public LoggingConfig? Logging { get; set; }

        [JsonProperty("Environment")]
        public EnvironmentConfig? Environment { get; set; }

        [JsonProperty("Engine")]
        public EngineConfig? Engine { get; set; }

        /// <summary>
        /// Effective Server.SharedHost settings (file, environment and defaults), resolved by
        /// <see cref="SharedHostSettingsResolver"/>. ParseConfig sets it for every document it
        /// returns and rejects the document when the result is invalid, so after a successful
        /// load it is always valid. Never serialized: it is derived state, not a config member.
        /// </summary>
        [JsonIgnore]
        internal SharedHostSettingsResult EffectiveSharedHost { get; set; } =
            SharedHostSettingsResolver.Resolve(null, strictDocument: false, string.Empty, _ => null);

        public static string? CurrentConfigPath { get; private set; }
        public static string ResolvedFrom { get; internal set; } = "launcher";

        internal static void SetCurrentConfigPathForTest(string? path)
        {
            CurrentConfigPath = path;
        }
        private static FileSystemWatcher? _watcher;
        // Debounce state for the config hot-reload, same pattern as tool_definitions.json
        // (McpRouter): editors fire multiple Changed events per save, so coalesce them into
        // one reload ~300ms after the last event. The lock serialises parse+dispatch so
        // handlers never run in parallel or duplicated.
        private static readonly object _reloadLock = new object();
        private static System.Threading.Timer? _reloadDebounceTimer;
        private static Configuration? _lastValidConfiguration;
        public static Configuration? LastValidConfiguration => _lastValidConfiguration;
        public static event Action<Configuration>? OnConfigurationChanged;

        // Gateway environment-variable matrix. Structural values belong in a strict
        // config file; only GX_CONFIG_PATH selects that file. Legacy transport and
        // presentation overrides remain available to non-strict documents. Secrets
        // and diagnostics are process concerns and are never copied into Configuration.
        //
        // Legacy overrides (strict permits only an exact match with the file): GX_MCP_PORT,
        // GX_MCP_STDIO. Structural (strict rejects): GXMCP_SHARED_GATEWAY,
        // GX_MCP_SHARED_GATEWAY, GXMCP_PROFILE,
        // GXMCP_NO_STRUCTURED_CONTENT, GXMCP_EMIT_STRUCTURED_CONTENT, GXMCP_TERSE,
        // GXMCP_ENGINE_BACKEND, GXMCP_ENGINE_FALLBACK, GXMCP_ENGINE_EXE,
        // GXMCP_ENGINE_TIMEOUT_SECONDS (the strict document's Engine section is the
        // only authority for the experimental engine backend).
        // Server.SharedHost settings (allowed with strict and legacy documents, validated by
        // SharedHostSettingsResolver; strict rejects a value that differs from the file):
        // GXMCP_SHARED_QUEUE_WAIT_MS, GXMCP_SHARED_QUEUE_DEPTH, GXMCP_SHARED_SESSION_QUEUE_CAP,
        // GXMCP_SHARED_MAX_WORKERS, GXMCP_SHARED_MEMORY_FLOOR_MB,
        // GXMCP_SHARED_COLD_START_CONCURRENCY, GXMCP_SHARED_ATTACH_READY_TIMEOUT_S.
        // Bootstrap selector (allowed): GX_CONFIG_PATH.
        // Secret (allowed): GXMCP_HTTP_TOKEN, GXMCP_AI_COMPLETE_KEY, GXMCP_GAM_PASS.
        // Diagnostic/operational (allowed): GXMCP_VERBOSE_LOGS, GXMCP_LOG_DIR, GXMCP_STATE_DIR,
        // GENEXUS_MCP_NO_UPDATE_CHECK, GENEXUS_MCP_NO_SELF_UPDATE,
        // GENEXUS_MCP_REAPPLY_TIMEOUT_MS, GXMCP_ASYNC_JOB_WATCHDOG_S,
        // GXMCP_LEGACY_TOOL_ALIASES, MCP_PERF_PROFILE, GXMCP_SERVER_VERSION,
        // GXMCP_ALLOW_CONCURRENT_BUILDS, GXMCP_BUILD_NOPROGRESS_SEC,
        // GXMCP_INPROCESS_BUILD_FASTPATH, GXMCP_REAP_ORPHAN_MSBUILD,
        // GXMCP_SEMANTIC_CACHE_MAX, GXMCP_KB_HISTORY, GXMCP_KB_HISTORY_DIR, PATH, PATHEXT, LOCALAPPDATA, and the
        // remaining worker/tool-specific variables forwarded or read outside config.

        public static Configuration Load()
        {
            if (CurrentConfigPath == null)
            {
                string? explicitConfigPath = global::System.Environment.GetEnvironmentVariable("GX_CONFIG_PATH");
                if (!string.IsNullOrWhiteSpace(explicitConfigPath))
                {
                    string fullPath = Path.GetFullPath(explicitConfigPath);
                    if (File.Exists(fullPath))
                    {
                        CurrentConfigPath = fullPath;
                        ResolvedFrom = "env";
                    }
                    else
                    {
                        throw new FileNotFoundException($"GX_CONFIG_PATH points to non-existent config file: {fullPath}", fullPath);
                    }
                }

                if (CurrentConfigPath == null)
                {
                    // Reliable path discovery: look for config.json starting from .exe up to root
                    string? currentDir = Path.GetDirectoryName(Assembly.GetExecutingAssembly().Location);

                    while (currentDir != null)
                    {
                        string check = Path.Combine(currentDir, "config.json");
                        if (File.Exists(check)) { CurrentConfigPath = check; ResolvedFrom = "launcher"; break; }
                        currentDir = Path.GetDirectoryName(currentDir);
                    }

                    if (CurrentConfigPath == null)
                    {
                        if (File.Exists("config.json"))
                        {
                            CurrentConfigPath = Path.GetFullPath("config.json");
                            ResolvedFrom = "cwd";
                        }
                        else
                        {
                            string userProfileDir = global::System.Environment.GetFolderPath(global::System.Environment.SpecialFolder.UserProfile);
                            string userConfig = Path.Combine(userProfileDir, ".genexus-mcp", "config.json");
                            if (File.Exists(userConfig))
                            {
                                CurrentConfigPath = userConfig;
                                ResolvedFrom = "neutral";
                            }
                            else
                            {
                                throw new FileNotFoundException($"Could not find config.json in any parent directory or user profile (explicit GX_CONFIG_PATH '{explicitConfigPath}' was missing).");
                            }
                        }
                    }
                }
            }

            Program.Log($"[Gateway] Loading config from: {CurrentConfigPath}");
            var config = ParseConfig(CurrentConfigPath);
            Volatile.Write(ref _lastValidConfiguration, config);

            SetupWatcher(CurrentConfigPath);

            return config;
        }

        private static Configuration ParseConfig(string path)
        {
            // Retry logic for file locks
            for (int i = 0; i < 3; i++)
            {
                try
                {
                    string json = File.ReadAllText(path);
                    var document = JObject.Parse(json);
                    bool strictDocument = document.Property("ConfigSchemaVersion") != null
                        || document.Property("GatewayMode") != null;
                    if (strictDocument)
                        ValidateStrictDocument(document, path);
                    // Resolved from the raw JSON before deserialization so a rejected value is
                    // reported with its name, value and range (not as a generic deserialization
                    // error) and the document is refused before any Worker or Worker_Host starts.
                    SharedHostSettingsResult sharedHost = ResolveSharedHostSettings(document, strictDocument, path);
                    // Tolerant parse (E6): a single invalid scalar (e.g. "HttpPort": "abc")
                    // must not take the whole gateway down. Log the offending member and
                    // keep every member that did deserialize.
                    Exception? strictDeserializationError = null;
                    var settings = new JsonSerializerSettings
                    {
                        Error = (sender, args) =>
                        {
                            if (strictDocument)
                            {
                                strictDeserializationError ??= new InvalidDataException($"Invalid value at '{args.ErrorContext.Path}' in strict config '{path}': {args.ErrorContext.Error.Message}", args.ErrorContext.Error);
                                args.ErrorContext.Handled = true;
                                return;
                            }
                            Program.Log($"[Gateway] WARNING: invalid config.json value at '{args.ErrorContext.Path}' ({args.ErrorContext.Error.Message}) — ignoring it and keeping the rest.");
                            args.ErrorContext.Handled = true;
                        }
                    };
                    if (strictDocument)
                        settings.MissingMemberHandling = MissingMemberHandling.Error;
                    var config = JsonConvert.DeserializeObject<Configuration>(json, settings);
                    if (strictDeserializationError != null)
                        throw strictDeserializationError;
                    if (config == null)
                    {
                        Program.Log("[Gateway] WARNING: config.json could not be deserialized into any usable state — using defaults.");
                        var fallback = new Configuration { EffectiveSharedHost = sharedHost };
                        LogSharedHostSettingsNotInEffect(fallback);
                        return fallback;
                    }
                    config.EffectiveSharedHost = sharedHost;

                    if (config.Environment != null)
                    {
                        config.Environment.RawDefaultKb = config.Environment.DefaultKb;
                        bool isLegacy = string.Equals(config.Environment.ResolutionPolicy, "legacy", StringComparison.OrdinalIgnoreCase);
                        if (isLegacy && string.IsNullOrWhiteSpace(config.Environment.DefaultKb))
                        {
                            if (!string.IsNullOrWhiteSpace(config.Environment.ActiveKb))
                            {
                                config.Environment.DefaultKb = config.Environment.ActiveKb;
                            }
                            else if (config.Environment.KBs != null && config.Environment.KBs.Count == 1)
                            {
                                config.Environment.DefaultKb = config.Environment.KBs[0].Alias;
                            }
                        }
                    }

                    if (string.IsNullOrEmpty(config.Environment?.KBPath))
                        Program.Log("[Gateway] WARNING: Environment.KBPath is missing in config.json!");
                    else 
                        Program.Log($"[Gateway] KB Path configured: {config.Environment.KBPath}");

                    string? portOverride = global::System.Environment.GetEnvironmentVariable("GX_MCP_PORT");
                    if (strictDocument)
                        RejectStrictStructuralEnvironment();
                    if (strictDocument && !string.IsNullOrWhiteSpace(portOverride))
                    {
                        if (!int.TryParse(portOverride, out int strictPortOverride))
                            throw new InvalidDataException("GX_MCP_PORT must be an integer when a strict configuration is used.");
                        if (strictPortOverride != config.Server!.HttpPort)
                            throw new InvalidDataException($"GX_MCP_PORT conflicts with strict Server.HttpPort ({config.Server.HttpPort}).");
                    }
                    else if (int.TryParse(portOverride, out int httpPortOverride) && httpPortOverride > 0)
                    {
                        config.Server ??= new ServerConfig();
                        config.Server.HttpPort = httpPortOverride;
                        Program.Log($"[Gateway] HTTP port overridden by GX_MCP_PORT={httpPortOverride}");
                    }

                    string? stdioOverride = global::System.Environment.GetEnvironmentVariable("GX_MCP_STDIO");
                    if (strictDocument && !string.IsNullOrWhiteSpace(stdioOverride))
                    {
                        if (!bool.TryParse(stdioOverride, out bool strictStdioOverride))
                            throw new InvalidDataException("GX_MCP_STDIO must be true or false when a strict configuration is used.");
                        if (strictStdioOverride != config.Server!.McpStdio)
                            throw new InvalidDataException($"GX_MCP_STDIO conflicts with strict Server.McpStdio ({config.Server.McpStdio}).");
                    }
                    else if (bool.TryParse(stdioOverride, out bool mcpStdioOverride))
                    {
                        config.Server ??= new ServerConfig();
                        config.Server.McpStdio = mcpStdioOverride;
                        Program.Log($"[Gateway] MCP stdio overridden by GX_MCP_STDIO={mcpStdioOverride}");
                    }

                    // Legacy migration: Environment.KBPath without KBs[] synthesises one entry.
                    // issue #28 item 6: only migrate when KBPath points at a REAL KB. The
                    // shipped fallback config carries a placeholder KBPath (C:\KBs\YourKB —
                    // an empty scaffold with no .gxw / KnowledgeBase.Connection). Migrating
                    // that synthesised a phantom `yourkb` DefaultKb that auto-opened alongside
                    // the user's real KB, producing "Multiple KBs open (yourkb,…); 'kb'
                    // required" on every call. Skipping the placeholder means the only open KB
                    // is the one the user actually opened, so no `kb` arg is needed.
                    if (config.Environment != null &&
                        (config.Environment.KBs == null || config.Environment.KBs.Count == 0) &&
                        !string.IsNullOrWhiteSpace(config.Environment.KBPath))
                    {
                        string legacyPath = config.Environment.KBPath!;
                        if (!LooksLikeKb(legacyPath))
                        {
                            Program.Log($"[Gateway] Legacy KBPath '{legacyPath}' is not a valid KB (missing / no .gxw / KnowledgeBase.Connection) — skipping auto-migration so no placeholder KB is opened. Open your KB with genexus_kb action=open path=<kbPath>, or declare it in config.Environment.KBs[].");
                        }
                        else
                        {
                            string alias = Path.GetFileName(legacyPath.TrimEnd('\\', '/')).ToLowerInvariant();
                            if (string.IsNullOrEmpty(alias)) alias = "default";
                            config.Environment.KBs = new List<KbEntry>
                            {
                                new KbEntry { Alias = alias, Path = legacyPath }
                            };
                            bool isLegacy = string.Equals(config.Environment.ResolutionPolicy, "legacy", StringComparison.OrdinalIgnoreCase);
                            if (isLegacy && string.IsNullOrWhiteSpace(config.Environment.DefaultKb))
                            {
                                config.Environment.DefaultKb = alias;
                            }
                            Program.Log($"[Gateway] Legacy KBPath migrated to KBs[{alias}], DefaultKb={config.Environment.DefaultKb}");
                        }
                    }

                    LogSharedHostSettingsNotInEffect(config);
                    return config;
                }
                catch (IOException)
                {
                    Thread.Sleep(100);
                }
            }
            throw new Exception("Could not read config.json after multiple attempts.");
        }

        private static void ValidateStrictDocument(JObject document, string path)
        {
            const int currentVersion = 2;
            var allowedRoot = new HashSet<string>(StringComparer.Ordinal)
            {
                "ConfigSchemaVersion", "GatewayMode", "GeneXus", "Server", "Logging", "Environment", "Engine"
            };
            RejectUnknown(document, allowedRoot, "root", path);

            if (document["ConfigSchemaVersion"]?.Type != JTokenType.Integer
                || document.Value<int?>("ConfigSchemaVersion") != currentVersion)
                throw new InvalidDataException($"Unsupported or missing ConfigSchemaVersion in strict config '{path}'. Expected {currentVersion}.");

            string? mode = document.Value<string>("GatewayMode")?.Trim().ToLowerInvariant();
            if (mode != "stdio-isolated" && mode != "http-shared")
                throw new InvalidDataException("Strict config GatewayMode must be 'stdio-isolated' or 'http-shared'.");

            var geneXus = document["GeneXus"] as JObject
                ?? throw new InvalidDataException("Strict config requires a GeneXus object.");
            RejectUnknown(geneXus, new HashSet<string>(new[] { "InstallationPath", "WorkerExecutable" }, StringComparer.Ordinal), "GeneXus", path);
            RequireString(geneXus, "InstallationPath", "GeneXus");
            RequireString(geneXus, "WorkerExecutable", "GeneXus");

            var server = document["Server"] as JObject
                ?? throw new InvalidDataException("Strict config requires a Server object.");
            RejectUnknown(server, new HashSet<string>(new[]
            {
                "HttpPort", "McpStdio", "BindAddress", "AllowedOrigins", "SessionIdleTimeoutMinutes",
                "WorkerIdleTimeoutMinutes", "WedgedCommandTimeoutMinutes", "WorkerHeapRecycleMB",
                "ArtifactOutputDirectory", "IdempotencyTtlMinutes", "IdempotencyCacheSize", "BuildSyncThresholdSeconds", "MaxOpenKbs",
                "ToolProfile", "EmitStructuredContent", "TerseResponses", "WorkerSharingMode", "SourceStoreMaxMB", "SourceStoreBackfill",
                "RequireExplicitKbForWrites", "OpenOnlyConfiguredKbs",
                "SharedHost"
            }, StringComparer.Ordinal), "Server", path);
            ValidateStrictSharedHostSection(server["SharedHost"], path);
            if (server["HttpPort"]?.Type != JTokenType.Integer || server["McpStdio"]?.Type != JTokenType.Boolean)
                throw new InvalidDataException("Strict config requires typed Server.HttpPort and Server.McpStdio.");
            ValidateOptionalStrictBools(server, "Server", "RequireExplicitKbForWrites", "OpenOnlyConfiguredKbs");
            int port = server.Value<int>("HttpPort");
            bool stdio = server.Value<bool>("McpStdio");
            if (mode == "stdio-isolated" && (port != 0 || !stdio))
                throw new InvalidDataException("stdio-isolated requires HttpPort=0 and McpStdio=true.");
            if (mode == "http-shared" && (port <= 0 || stdio))
                throw new InvalidDataException("http-shared requires HttpPort>0 and McpStdio=false.");

            string sharingMode = server.Value<string>("WorkerSharingMode")?.Trim().ToLowerInvariant() ?? "isolated";
            if (sharingMode != "isolated" && sharingMode != "shared-host")
                throw new InvalidDataException("Strict config Server.WorkerSharingMode must be 'isolated' or 'shared-host'.");
            if (sharingMode == "shared-host" && mode != "stdio-isolated")
                throw new InvalidDataException("Strict config Server.WorkerSharingMode='shared-host' requires GatewayMode='stdio-isolated'.");
            string sourceStoreBackfill = server.Value<string>("SourceStoreBackfill")?.Trim().ToLowerInvariant() ?? "auto";
            if (sourceStoreBackfill != "auto" && sourceStoreBackfill != "off")
                throw new InvalidDataException("Strict config Server.SourceStoreBackfill must be 'auto' or 'off'.");

            if (document["Logging"] is JObject logging)
                RejectUnknown(logging, new HashSet<string>(new[] { "Level", "Path" }, StringComparer.Ordinal), "Logging", path);

            var environment = document["Environment"] as JObject
                ?? throw new InvalidDataException("Strict config requires an Environment object.");
            RejectUnknown(environment, new HashSet<string>(new[] { "ResolutionPolicy", "KBPath", "DefaultKb", "ActiveKb", "KBs", "DataStoreAliases" }, StringComparer.Ordinal), "Environment", path);
            string? policy = environment.Value<string>("ResolutionPolicy")?.Trim().ToLowerInvariant();
            if (policy != "strict" && policy != "legacy")
                throw new InvalidDataException("Strict config ResolutionPolicy must be 'strict' or 'legacy'.");
            ValidateStrictKbCatalog(environment["KBs"], path);
            ValidateStrictDataStoreAliases(environment["DataStoreAliases"], "Environment.DataStoreAliases", path);

            ValidateStrictEngineSection(document["Engine"], path);
        }

        /// <summary>
        /// The optional Engine section is a behavioral switch: strict documents
        /// must declare it in the file because the matching environment overrides
        /// are rejected (see RejectStrictStructuralEnvironment).
        /// </summary>
        private static void ValidateStrictEngineSection(JToken? token, string path)
        {
            if (token == null || token.Type == JTokenType.Null) return;
            var engine = token as JObject
                ?? throw new InvalidDataException("Strict config Engine must be an object.");

            RejectUnknown(engine, new HashSet<string>(new[] { "Backend", "Fallback", "Executable", "TimeoutSeconds" }, StringComparer.Ordinal), "Engine", path);

            string backend = engine.Value<string>("Backend")?.Trim().ToLowerInvariant() ?? EngineBackendSettings.GxEngineBackend;
            if (backend != "auto" && backend != "sdk" && backend != "gxengine")
                throw new InvalidDataException("Strict config Engine.Backend must be 'auto', 'sdk' or 'gxengine'.");

            string fallback = engine.Value<string>("Fallback")?.Trim().ToLowerInvariant() ?? "sdk";
            if (fallback != "sdk" && fallback != "error")
                throw new InvalidDataException("Strict config Engine.Fallback must be 'sdk' or 'error'.");

            JToken? executable = engine["Executable"];
            if (executable != null && executable.Type != JTokenType.Null && executable.Type != JTokenType.String)
                throw new InvalidDataException("Strict config Engine.Executable must be a string when present.");
            JToken? timeoutSeconds = engine["TimeoutSeconds"];
            if (timeoutSeconds != null
                && (timeoutSeconds.Type != JTokenType.Integer || engine.Value<int>("TimeoutSeconds") <= 0))
                throw new InvalidDataException("Strict config Engine.TimeoutSeconds must be a positive integer when present.");
        }

        // Server.SharedHost members: the seven settings plus "$comment", a reserved array of
        // strings that documents them in config.shared-host.sample.json. The resolver reads only
        // the seven setting keys, so "$comment" never becomes a setting.
        private const string SharedHostCommentMember = "$comment";
        private static readonly string[] SharedHostSettingKeys =
        {
            SharedHostSettingsResolver.QueueWaitMsKey,
            SharedHostSettingsResolver.QueueDepthKey,
            SharedHostSettingsResolver.SessionQueueCapKey,
            SharedHostSettingsResolver.MaxWorkersKey,
            SharedHostSettingsResolver.MemoryFloorMbKey,
            SharedHostSettingsResolver.ColdStartConcurrencyKey,
            SharedHostSettingsResolver.AttachReadyTimeoutSecondsKey,
        };

        private static void ValidateStrictSharedHostSection(JToken? token, string path)
        {
            if (token == null || token.Type == JTokenType.Null) return;
            var section = token as JObject
                ?? throw new InvalidDataException($"Strict config {SharedHostSettingsResolver.SectionPath} must be an object in '{path}'.");

            RejectUnknown(section, new HashSet<string>(SharedHostSettingKeys.Append(SharedHostCommentMember), StringComparer.Ordinal),
                SharedHostSettingsResolver.SectionPath, path);

            JToken? comment = section[SharedHostCommentMember];
            if (comment != null && (!(comment is JArray lines) || lines.Any(line => line.Type != JTokenType.String)))
                throw new InvalidDataException($"Strict config {SharedHostSettingsResolver.SectionPath}.{SharedHostCommentMember} must be an array of strings in '{path}'.");
        }

        // Runs the shared resolver on the raw Server.SharedHost object for strict and legacy
        // documents alike. The GatewayMode it sees is the one Program derives after load
        // (GatewayMode ?? Server.TransportMode). Every resolver error is reported in one message.
        private static SharedHostSettingsResult ResolveSharedHostSettings(JObject document, bool strictDocument, string path)
        {
            var server = document["Server"] as JObject;
            JToken? token = server?["SharedHost"];
            JObject? section = null;
            if (token != null && token.Type != JTokenType.Null)
            {
                section = token as JObject
                    ?? throw new InvalidDataException($"{SharedHostSettingsResolver.SectionPath} must be a JSON object in config '{path}'.");
            }

            string gatewayMode = StringValue(document["GatewayMode"]) ?? StringValue(server?["TransportMode"]) ?? string.Empty;
            SharedHostSettingsResult result = SharedHostSettingsResolver.Resolve(
                section, strictDocument, gatewayMode, global::System.Environment.GetEnvironmentVariable);
            if (!result.IsValid)
                throw new InvalidDataException($"Invalid {SharedHostSettingsResolver.SectionPath} settings in config '{path}': {string.Join(" ", result.Errors)}");
            return result;
        }

        private static string? StringValue(JToken? token) =>
            token != null && token.Type == JTokenType.String ? token.Value<string>() : null;

        // Isolated_Mode keeps its behavior; an explicitly set New_Setting only earns one log entry
        // naming it (config key or environment variable) as not in effect. Defaults and the legacy
        // GXMCP_BUSY_WAIT_MS fallback are not New_Settings set by the user, so they are not named.
        private static void LogSharedHostSettingsNotInEffect(Configuration config)
        {
            string sharingMode = config.Server?.WorkerSharingMode ?? "isolated";
            if (string.Equals(sharingMode.Trim(), "shared-host", StringComparison.OrdinalIgnoreCase)) return;

            var named = new List<string>();
            foreach (string key in SharedHostSettingKeys)
            {
                if (!config.EffectiveSharedHost.Sources.TryGetValue(key, out string? source)) continue;
                if (source.StartsWith("config:", StringComparison.Ordinal)) named.Add(source.Substring("config:".Length));
                else if (source.StartsWith("env:", StringComparison.Ordinal)) named.Add(source.Substring("env:".Length));
            }
            if (named.Count == 0) return;

            Program.Log($"[Gateway] {string.Join(", ", named)} not in effect in Isolated_Mode (WorkerSharingMode={sharingMode.Trim()}); these settings apply only with WorkerSharingMode=shared-host.");
        }

        private static void ValidateStrictKbCatalog(JToken? token, string path)
        {
            if (token == null || token.Type == JTokenType.Null) return;
            if (token is JArray array)
            {
                foreach (var item in array)
                {
                    if (item is not JObject entry)
                        throw new InvalidDataException($"Strict config Environment.KBs entries must be objects in '{path}'.");
                    ValidateStrictKbEntry(entry, entry.Value<string>("Alias") ?? "<array-entry>", path);
                }
                return;
            }
            if (token is JObject map)
            {
                foreach (var property in map.Properties())
                {
                    if (property.Value.Type == JTokenType.String) continue;
                    if (property.Value is not JObject entry)
                        throw new InvalidDataException($"Strict config Environment.KBs['{property.Name}'] must be a path string or object in '{path}'.");
                    ValidateStrictKbEntry(entry, property.Name, path);
                }
                return;
            }
            throw new InvalidDataException($"Strict config Environment.KBs must be an array or object in '{path}'.");
        }

        private static void ValidateStrictKbEntry(JObject entry, string alias, string path)
        {
            RejectUnknown(entry, new HashSet<string>(new[] { "Alias", "Path", "Driver", "InstallationPath", "Major", "DataStoreAliases" }, StringComparer.Ordinal), $"Environment.KBs[{alias}]", path);
            RequireString(entry, "Path", $"Environment.KBs[{alias}]");
            ValidateStrictDataStoreAliases(entry["DataStoreAliases"], $"Environment.KBs[{alias}].DataStoreAliases", path);
            string? driver = entry.Value<string>("Driver")?.Trim();
            string? major = entry.Value<string>("Major")?.Trim();
            if (!string.IsNullOrWhiteSpace(driver)
                && driver != "native-sdk"
                && driver != "dotnet-reflection"
                && driver != "com-gxpublic")
            {
                throw new InvalidDataException($"Strict config Environment.KBs[{alias}].Driver is not a supported driver.");
            }
            if (!string.IsNullOrWhiteSpace(major) && !GeneXusVersionCatalog.IsSupportedOrLegacy(major))
                throw new InvalidDataException($"Strict config Environment.KBs[{alias}].Major is outside the compatibility catalog.");
            string? expectedDriver = GeneXusVersionCatalog.GetDriverProfile(major);
            if (!string.IsNullOrWhiteSpace(driver)
                && !string.IsNullOrWhiteSpace(expectedDriver)
                && !string.Equals(driver, expectedDriver, StringComparison.OrdinalIgnoreCase))
            {
                throw new InvalidDataException($"Strict config Environment.KBs[{alias}].Driver does not match major '{major}'.");
            }
            if (!string.IsNullOrWhiteSpace(driver)
                && !string.Equals(driver, "native-sdk", StringComparison.OrdinalIgnoreCase)
                && string.IsNullOrWhiteSpace(entry.Value<string>("InstallationPath")))
            {
                throw new InvalidDataException($"Strict config Environment.KBs[{alias}] requires InstallationPath for legacy driver '{driver}'.");
            }
        }

        private static void ValidateStrictDataStoreAliases(JToken? token, string label, string path)
        {
            if (token == null || token.Type == JTokenType.Null) return;
            if (!(token is JObject aliases))
                throw new InvalidDataException($"Strict config {label} must be an object in '{path}'.");
            var allowed = new HashSet<string>(new[]
            {
                "DataStore", "Family", "Provider", "ProviderAssemblyPath", "ProviderInvariantName", "Server", "Database", "Schema", "Port",
                "IntegratedSecurity", "UserIdEnvironmentVariable", "PasswordEnvironmentVariable",
                "ConnectionStringEnvironmentVariable"
            }, StringComparer.OrdinalIgnoreCase);
            foreach (var alias in aliases.Properties())
            {
                if (!(alias.Value is JObject definition))
                    throw new InvalidDataException($"Strict config {label}['{alias.Name}'] must be an object in '{path}'.");
                RejectUnknown(definition, allowed, $"{label}[{alias.Name}]", path);
                var integratedSecurity = definition["IntegratedSecurity"];
                if (integratedSecurity != null && integratedSecurity.Type != JTokenType.Boolean)
                    throw new InvalidDataException($"Strict config {label}['{alias.Name}'].IntegratedSecurity must be boolean.");
            }
        }

        private static void RejectStrictStructuralEnvironment()
        {
            // GX_MCP_PORT and GX_MCP_STDIO are the sole legacy overrides retained
            // for strict documents, and the caller below still rejects conflicts.
            string[] forbidden =
            {
                "GXMCP_SHARED_GATEWAY", "GX_MCP_SHARED_GATEWAY", "GXMCP_PROFILE",
                "GXMCP_NO_STRUCTURED_CONTENT", "GXMCP_EMIT_STRUCTURED_CONTENT", "GXMCP_TERSE",
                // The engine backend is a behavioral/execution switch; with a strict
                // document the Engine section in the file is authoritative.
                "GXMCP_ENGINE_BACKEND", "GXMCP_ENGINE_FALLBACK", "GXMCP_ENGINE_EXE", "GXMCP_ENGINE_TIMEOUT_SECONDS"
            };
            foreach (string name in forbidden)
            {
                if (!string.IsNullOrWhiteSpace(global::System.Environment.GetEnvironmentVariable(name)))
                    throw new InvalidDataException($"{name} is a structural environment override and is not permitted with a strict configuration.");
            }
        }

        private static void RejectUnknown(JObject value, HashSet<string> allowed, string scope, string path)
        {
            var unknown = value.Properties().FirstOrDefault(p => !allowed.Contains(p.Name));
            if (unknown != null)
                throw new InvalidDataException($"Unknown member '{scope}.{unknown.Name}' in strict config '{path}'.");
        }

        private static void RequireString(JObject value, string name, string scope)
        {
            if (value[name]?.Type != JTokenType.String || string.IsNullOrWhiteSpace(value.Value<string>(name)))
                throw new InvalidDataException($"Strict config requires non-empty {scope}.{name}.");
        }

        private static void ValidateOptionalStrictBools(JObject value, string scope, params string[] names)
        {
            foreach (string name in names)
            {
                var token = value[name];
                if (token != null && token.Type != JTokenType.Boolean)
                    throw new InvalidDataException($"Strict config {scope}.{name} must be boolean when present.");
            }
        }

        // issue #28 item 6: a path is real KB only if it exists and carries a .gxw
        // (or the legacy KnowledgeBase.Connection). Used to skip auto-migrating the
        // shipped placeholder KBPath into a phantom DefaultKb.
        internal static bool LooksLikeKb(string path)
        {
            try
            {
                if (string.IsNullOrWhiteSpace(path) || !Directory.Exists(path)) return false;
                var entries = Directory.EnumerateFileSystemEntries(path)
                    .Select(entry => Path.GetFileName(entry).ToLowerInvariant())
                    .ToHashSet(StringComparer.OrdinalIgnoreCase);
                foreach (var f in entries)
                {
                    if (f.EndsWith(".gxw") || f == "knowledgebase.connection") return true;
                }

                // GeneXus 8/9 classic KBs are DAT/model folders and may not
                // carry a modern .gxw or connection marker. Require at least
                // two independent classic markers so an arbitrary folder is
                // not accepted as a KB and handed to a Worker.
                string[] classicMarkers = { "data001", "gxspc001", "kbdata", "attribut.dat", "att.xpw", "objects.dat", "objects.idx" };
                return classicMarkers.Count(entries.Contains) >= 2;
            }
            catch { /* unreadable dir → treat as not-a-KB */ }
            return false;
        }

        // issue #38 defect #1: a path is openable as a KB when it is either the KB
        // folder (contains a .gxw or the legacy knowledgebase.connection) or a direct
        // .gxw/.gx file. Broader than LooksLikeKb (which only accepts a directory) so
        // callers that pass the .gxw file path directly aren't falsely rejected. This
        // is a cheap filesystem pre-check; the SDK remains the final authority on open.
        internal static bool IsPlausibleKbPath(string path)
        {
            try
            {
                if (string.IsNullOrWhiteSpace(path)) return false;
                if (File.Exists(path))
                {
                    var ext = Path.GetExtension(path).ToLowerInvariant();
                    return ext == ".gxw" || ext == ".gx";
                }
                return LooksLikeKb(path);
            }
            catch { return false; }
        }

        private static void SetupWatcher(string path)
        {
            if (_watcher != null) return;

            string dir = Path.GetDirectoryName(path)!;
            string file = Path.GetFileName(path);

            _watcher = new FileSystemWatcher(dir, file);
            _watcher.NotifyFilter = NotifyFilters.LastWrite;
            _watcher.Changed += (s, e) => {
                Program.Log($"[Gateway] Configuration file changed: {e.FullPath}");
                // Coalesce the editor's event burst into a single reload 300ms after the
                // last event (same debounce pattern as tool_definitions.json in McpRouter).
                // The timer callback takes _reloadLock so parse+dispatch are serialised:
                // handlers never run in parallel, and a half-written file never reaches them
                // (ParseConfig already retries briefly on IOException for the write lock).
                lock (_reloadLock)
                {
                    _reloadDebounceTimer?.Dispose();
                    _reloadDebounceTimer = new System.Threading.Timer(_ =>
                    {
                        try
                        {
                            Configuration newConfig;
                            lock (_reloadLock)
                            {
                                newConfig = ParseConfig(path);
                                Volatile.Write(ref _lastValidConfiguration, newConfig);
                                OnConfigurationChanged?.Invoke(newConfig);
                            }
                        }
                        catch (Exception ex)
                        {
                            Program.Log($"[Gateway] Failed to reload configuration: {ex.Message}");
                        }
                    }, null, 300, Timeout.Infinite);
                }
            };
            _watcher.EnableRaisingEvents = true;
        }
    }

    public class GeneXusConfig
    {
        public string? InstallationPath { get; set; }
        public string? WorkerExecutable { get; set; }
    }

    public class ServerConfig
    {
        public string TransportMode { get; set; } = "legacy";
        public string WorkerSharingMode { get; set; } = "isolated";
        public int HttpPort { get; set; } = 5000;
        public bool McpStdio { get; set; } = true;
        public bool SharedGateway { get; set; } = false;
        public string BindAddress { get; set; } = "127.0.0.1";
        public List<string> AllowedOrigins { get; set; } = new List<string>();
        public int SessionIdleTimeoutMinutes { get; set; } = 10;
        // Idle-reap window for a worker with no in-flight work. 30 minutes: an idle
        // worker holds ~130-160MB, so parking it past a normal focus break returns
        // that memory on shared/long-running machines. Trade-off, measured: the
        // worker's cold start is ~90s (95% of it the intrinsic, unshrinkable
        // GxServiceManager activation — see the worker's [COLD-START-BREAKDOWN] log
        // and docs; the warm index snapshot does NOT shorten it), so returning in
        // the 30-60min window re-pays ~90s once. Was 60 (raised from 5 for the same
        // reason); 30 splits the difference now that the warm snapshot makes the
        // index half of the restart cheap. Override per deployment as needed.
        // Set to 0 (or any value <= 0) to disable idle reaping entirely — the worker then
        // lives for the gateway's lifetime and is bounded only by MaxOpenKbs LRU eviction
        // and process exit on client disconnect.
        public int WorkerIdleTimeoutMinutes { get; set; } = 30;
        /// <summary>
        /// BUG-03: hard ceiling on how long a single in-flight command may sit
        /// unanswered before the worker is force-stopped as wedged. Deliberately
        /// generous — legitimate builds run for minutes — and clearly separate from
        /// the per-tool gateway operation timeout and the 45s "unresponsive" log
        /// warning in WorkerProcess. Only a command that has genuinely exceeded this
        /// ceiling triggers a reap; workers with no in-flight command are unaffected
        /// (idle reaping is governed solely by WorkerIdleTimeoutMinutes).
        /// </summary>
        public int WedgedCommandTimeoutMinutes { get; set; } = 15;
        // Proactive heap recycle: when an IDLE worker's working set exceeds this many MB, the
        // gateway recycles it (and eager-respawns a fresh warm one in the background) so a long
        // heavy session can't drift toward the x86 ~4GB ceiling / a fragmented, unstable heap.
        // Measured baseline is small (~130MB small KB, ~158MB for 38k objects), so 1500 only
        // trips after sustained heavy work — the same threshold as the whoami reload hint.
        // Only fires when the worker is idle (no in-flight/queued work), so it never interrupts
        // an active operation. Set to 0 to disable.
        public int WorkerHeapRecycleMB { get; set; } = 1500;
        /// <summary>
        /// Optional root for generated wiki and visualizer files. The Worker always adds a
        /// stable per-KB scope below this root. When omitted, artifacts go to the durable
        /// %LOCALAPPDATA%\\GxMcp\\Artifacts root instead of the installed Worker directory.
        /// </summary>
        public string? ArtifactOutputDirectory { get; set; }
        public int IdempotencyTtlMinutes { get; set; } = 15;
        public int IdempotencyCacheSize { get; set; } = 1000;
        /// <summary>
        /// Lifecycle build requests whose estimated_seconds is below this threshold are
        /// executed synchronously (fast-path) and return the build result directly.
        /// Requests at or above the threshold are dispatched asynchronously and return a
        /// job_id immediately. Default: 20 seconds.
        /// </summary>
        public int BuildSyncThresholdSeconds { get; set; } = 20;
        /// <summary>
        /// Maximum number of KBs that may be open simultaneously. Each KB runs in a
        /// dedicated Worker process. When exceeded, the oldest idle Worker is evicted
        /// (LRU); if all are busy, the request fails with KB_POOL_FULL.
        /// </summary>
        public int MaxOpenKbs { get; set; } = 3;
        /// <summary>
        /// Active tool profile to gate tool surface (all, core, adaptive, authoring, devops, ui, db).
        /// Can be overridden via GXMCP_PROFILE environment variable. Default: adaptive.
        /// </summary>
        public string ToolProfile { get; set; } = "adaptive";
        /// <summary>
        /// Emit the MCP-standard `structuredContent` field on tool results. It duplicates
        /// the entire JSON payload already serialized in `content[0].text`, roughly
        /// doubling every tool response's byte size (measured: +54-60% across tools).
        /// LLM clients read `content[0].text`; only structured-output consumers need this.
        /// Default: false (lean — the biggest single per-turn token/latency win available
        /// in the gateway). Tools that declare an outputSchema (genexus_lifecycle) always
        /// carry it, as the MCP spec requires. Set true, or GXMCP_EMIT_STRUCTURED_CONTENT=1,
        /// for clients that consume structuredContent; GXMCP_NO_STRUCTURED_CONTENT=1 forces it off.
        /// </summary>
        public bool EmitStructuredContent { get; set; } = false;
        /// <summary>
        /// Terse mode: strip the per-response UX sugar the LLM does not strictly need —
        /// `next_legal_actions`, `_meta.tokens` (the used/limit block), and SQL-dialect
        /// nudges — and keep only the payload itself plus error hints. Saves ~200-600
        /// bytes per response on top of EmitStructuredContent=false. Default: false
        /// (full UX). Can be forced via GXMCP_TERSE=1 without touching config files.
        /// </summary>
        public bool TerseResponses { get; set; } = false;
        /// <summary>
        /// Maximum storage size in MB for the compressed source-store on disk.
        /// Default: 512 MB.
        /// </summary>
        public int SourceStoreMaxMB { get; set; } = 512;
        /// <summary>Source-store background population: auto (default) or off.</summary>
        public string SourceStoreBackfill { get; set; } = "auto";
        /// <summary>
        /// Opt-in guard (Issue #1112): when true, any mutating tool call that omits an
        /// explicit `kb` argument is refused before dispatch with a structured error listing
        /// the configured KB aliases (`Environment.KBs`). Read-only calls keep the existing
        /// resolution policy. Default: false.
        /// </summary>
        public bool RequireExplicitKbForWrites { get; set; } = false;
        /// <summary>
        /// Opt-in guard (Issue #1112): when true, `genexus_kb action=open` (and ad-hoc path
        /// resolution) refuses filesystem paths and unconfigured aliases, accepting only
        /// aliases declared in `Environment.KBs`. Default: false.
        /// </summary>
        public bool OpenOnlyConfiguredKbs { get; set; } = false;
        /// <summary>
        /// Optional shared-host tuning (RFC #854). Null when the document has no
        /// Server.SharedHost object; never written back as null. Holds the file values only:
        /// the effective values are <see cref="Configuration.EffectiveSharedHost"/>.
        /// </summary>
        [JsonProperty("SharedHost", NullValueHandling = NullValueHandling.Ignore)]
        public SharedHostConfig? SharedHost { get; set; }
    }

    /// <summary>
    /// File values of Server.SharedHost, one per key; a property is null when the key is
    /// absent. Validation, environment overrides and defaults live in
    /// <see cref="SharedHostSettingsResolver"/>, which runs on the raw JSON before binding.
    /// Missing members are ignored so the reserved "$comment" member binds in strict documents;
    /// the strict allow-list in Configuration.ValidateStrictSharedHostSection rejects any other.
    /// </summary>
    [JsonObject(MissingMemberHandling = MissingMemberHandling.Ignore)]
    public class SharedHostConfig
    {
        [JsonProperty("QueueWaitMs", NullValueHandling = NullValueHandling.Ignore)]
        public int? QueueWaitMs { get; set; }

        [JsonProperty("QueueDepth", NullValueHandling = NullValueHandling.Ignore)]
        public int? QueueDepth { get; set; }

        [JsonProperty("SessionQueueCap", NullValueHandling = NullValueHandling.Ignore)]
        public int? SessionQueueCap { get; set; }

        [JsonProperty("MaxWorkers", NullValueHandling = NullValueHandling.Ignore)]
        public int? MaxWorkers { get; set; }

        [JsonProperty("MemoryFloorMB", NullValueHandling = NullValueHandling.Ignore)]
        public int? MemoryFloorMB { get; set; }

        [JsonProperty("ColdStartConcurrency", NullValueHandling = NullValueHandling.Ignore)]
        public int? ColdStartConcurrency { get; set; }

        [JsonProperty("AttachReadyTimeoutSeconds", NullValueHandling = NullValueHandling.Ignore)]
        public int? AttachReadyTimeoutSeconds { get; set; }
    }

    public class LoggingConfig
    {
        public string? Level { get; set; }
        public string? Path { get; set; }
    }

    /// <summary>
    /// gx-engine backend policy (docs/engine_backend.md). An absent section
    /// defaults to gxengine: admitted blocking builds and field-limited type-only
    /// queries use gx-engine; reads, edits and everything outside the admitted
    /// space use the SDK (or are refused under Fallback=error).
    /// Only capabilities with recorded parity evidence for their admitted space may
    /// be served by the engine; the capability gate lives in
    /// <see cref="EngineCapabilityRegistry"/>, and the read/edit deferral is a
    /// separate routing policy in <see cref="EngineRoutedOperations"/>.
    /// </summary>
    public class EngineConfig
    {
        /// <summary>"gxengine" (default: admitted builds and type-only queries; reads/edits deferred to the SDK), "auto" (admitted builds only), or "sdk" (engine off).</summary>
        [JsonProperty("Backend")]
        public string? Backend { get; set; }

        /// <summary>
        /// "sdk" (default) serves anything the engine does not cover with the
        /// SDK; "error" refuses it instead — for experiment runs that must prove
        /// the engine carried the whole call.
        /// </summary>
        [JsonProperty("Fallback")]
        public string? Fallback { get; set; }

        /// <summary>Optional explicit path to the gx-engine executable.</summary>
        [JsonProperty("Executable")]
        public string? Executable { get; set; }

        /// <summary>Wall-clock budget in seconds for one engine invocation.</summary>
        [JsonProperty("TimeoutSeconds")]
        public int? TimeoutSeconds { get; set; }
    }

    public class EnvironmentConfig
    {
        public string? KBPath { get; set; }
        public string? GX_SHADOW_PATH { get; set; }
        public string? DefaultKb { get; set; }
        public string? RawDefaultKb { get; set; }
        public string ResolutionPolicy { get; set; } = "strict";
        // Alias written by the Node CLI (cli/lib/config.js writeKbCatalog) —
        // ParseConfig promotes it to DefaultKb after deserialize if DefaultKb is empty.
        public string? ActiveKb { get; set; }
        [JsonConverter(typeof(KbCatalogConverter))]
        public List<KbEntry> KBs { get; set; } = new List<KbEntry>();
        /// <summary>
        /// Optional profile-wide aliases. Use a per-KB entry when more than one KB
        /// is configured so a connection cannot be selected ambiguously.
        /// </summary>
        public Dictionary<string, DataStoreAliasConfig>? DataStoreAliases { get; set; }
    }

    public class KbEntry
    {
        public string Alias { get; set; } = string.Empty;
        public string Path { get; set; } = string.Empty;
        public string? InstallationPath { get; set; }
        public string? Driver { get; set; }
        public string? Major { get; set; }
        /// <summary>
        /// Optional, non-secret connection aliases used by read-only database tools.
        /// Credentials belong in host environment variables named by the alias entry.
        /// </summary>
        public Dictionary<string, DataStoreAliasConfig>? DataStoreAliases { get; set; }
    }

    public class DataStoreAliasConfig
    {
        public string? DataStore { get; set; }
        public string? Family { get; set; }
        public string? Provider { get; set; }
        public string? ProviderAssemblyPath { get; set; }
        public string? ProviderInvariantName { get; set; }
        public string? Server { get; set; }
        public string? Database { get; set; }
        public string? Schema { get; set; }
        public string? Port { get; set; }
        public bool? IntegratedSecurity { get; set; }
        public string? UserIdEnvironmentVariable { get; set; }
        public string? PasswordEnvironmentVariable { get; set; }
        public string? ConnectionStringEnvironmentVariable { get; set; }
    }

    // Accepts both schemas the codebase writes for Environment.KBs:
    //   - List shape (Gateway-native):   [ { "Alias": "x", "Path": "..." }, ... ]
    //   - Dict shape (Node CLI writes):  { "x": "...", "y": "..." }
    // Without this, the CLI's multi-KB output crashes the Gateway on load.
    internal class KbCatalogConverter : JsonConverter<List<KbEntry>>
    {
        public override List<KbEntry> ReadJson(JsonReader reader, Type objectType, List<KbEntry>? existingValue, bool hasExistingValue, JsonSerializer serializer)
        {
            if (reader.TokenType == JsonToken.Null) return new List<KbEntry>();

            if (reader.TokenType == JsonToken.StartArray)
            {
                var list = new List<KbEntry>();
                serializer.Populate(reader, list);
                return list;
            }

            if (reader.TokenType == JsonToken.StartObject)
            {
                var obj = JObject.Load(reader);
                var list = new List<KbEntry>(obj.Count);
                foreach (var property in obj.Properties())
                {
                    if (property.Value.Type == JTokenType.String)
                    {
                        list.Add(new KbEntry { Alias = property.Name, Path = property.Value.ToString() });
                        continue;
                    }

                    var entry = property.Value.ToObject<KbEntry>(serializer) ?? new KbEntry();
                    if (string.IsNullOrWhiteSpace(entry.Alias)) entry.Alias = property.Name;
                    list.Add(entry);
                }
                return list;
            }

            throw new JsonSerializationException($"Environment.KBs must be an array or object, got {reader.TokenType}.");
        }

        public override void WriteJson(JsonWriter writer, List<KbEntry>? value, JsonSerializer serializer)
        {
            serializer.Serialize(writer, value);
        }
    }
}
