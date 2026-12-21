using System;
using System.Globalization;
using System.IO;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Reflection;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;

namespace GxMcp.Gateway
{
    // Checks GitHub for a newer release on first `initialize` and, if found,
    // emits an MCP `notifications/message` so the AI client (Claude Desktop /
    // Cursor / Antigravity) shows the update banner inside the chat instead
    // of on a terminal stderr the user can't see.
    //
    // Disable with GENEXUS_MCP_NO_UPDATE_CHECK=1. Result cached 24h in
    // %LOCALAPPDATA%\GenexusMCP\update-check.json (mirrors cli/lib/update-check.js).
    internal static class UpdateNotifier
    {
        private const string Repo = "lennix1337/Genexus18MCP";
        private static readonly TimeSpan CacheTtl = TimeSpan.FromHours(24);
        private static readonly TimeSpan FetchTimeout = TimeSpan.FromSeconds(3);

        private static int _triggered;

        // PERFORMANCE (perf round 5): whoami calls GetCachedStatusSync TWICE per
        // invocation, and ReadCache() reads update-check.json off disk every time.
        // The on-disk cache is only rewritten by background refresh runs (hours
        // apart), so an in-memory layer with a short TTL removes the per-whoami
        // disk reads entirely; staleness is bounded by the TTL.
        private static readonly object _statusSyncLock = new object();
        private static JObject? _statusSyncCache;
        private static DateTime _statusSyncAtUtc = DateTime.MinValue;
        private static readonly TimeSpan StatusSyncCacheTtl = TimeSpan.FromSeconds(10);

        /// <summary>
        /// Read-only snapshot of the last update check (cache only — does not trigger a fetch).
        /// Surfaced via <c>genexus_whoami.update</c> so the LLM can detect update availability
        /// as structured data, not just as a stderr notification the user might miss.
        /// </summary>
        public static JObject? GetCachedStatusSync()
        {
            try
            {
                lock (_statusSyncLock)
                {
                    if (_statusSyncCache != null
                        && (DateTime.UtcNow - _statusSyncAtUtc) < StatusSyncCacheTtl)
                    {
                        return (JObject)_statusSyncCache.DeepClone();
                    }
                }
                JObject? built = BuildCachedStatusSync();
                lock (_statusSyncLock)
                {
                    _statusSyncCache = built != null ? (JObject)built.DeepClone() : null;
                    _statusSyncAtUtc = DateTime.UtcNow;
                }
                return built;
            }
            catch (Exception ex)
            {
                Program.Log($"[UpdateCheck] GetCachedStatusSync: {ex.GetType().Name}: {ex.Message}");
                return null;
            }
        }

        private static JObject? BuildCachedStatusSync()
        {
            try
            {
                string? current = GetCurrentVersion();
                if (string.IsNullOrEmpty(current)) return null;

                var cached = ReadCache();
                if (cached == null || string.IsNullOrEmpty(cached.LatestVersion))
                {
                    // No prior check yet — return current version only, no update info.
                    return new JObject {
                        ["currentVersion"] = current,
                        ["latestVersion"] = null,
                        ["updateAvailable"] = false,
                        ["checkedAt"] = null,
                        ["note"] = "no update-check yet (runs on next initialize handshake)"
                    };
                }

                int cmp = CompareSemver(cached.LatestVersion!, current!);
                bool available = cmp > 0;
                // issue #31.6: the npm "latest" dist-tag can lag behind the installed build
                // (a release published to GitHub but not yet to npm, or a stale feed). Reporting
                // an older version as "latest" reads as a downgrade prompt. When the feed is
                // behind the installed version, report the installed version as latest and note
                // the lag instead of surfacing the confusing older number.
                bool feedBehind = cmp < 0;
                // D22: the fetch only ran once (at initialize), so on a long-lived gateway
                // this cache can be older than its own TTL — e.g. captured before the new
                // release was published to npm. Confidently reporting "feed is lagging / you
                // are up to date" off stale data is exactly the confusing false positive
                // reported. When stale, kick a background refresh and downgrade the note to
                // "stale, rechecking" instead of a confident verdict.
                bool stale = (DateTime.UtcNow - cached.CheckedAt) >= CacheTtl;
                if (stale) MaybeRefreshIfStale();
                var result = new JObject {
                    ["currentVersion"] = current,
                    ["latestVersion"] = feedBehind ? current : cached.LatestVersion,
                    ["updateAvailable"] = available,
                    ["checkedAt"] = cached.CheckedAt.ToString("o"),
                    ["stale"] = stale,
                    ["releaseUrl"] = feedBehind ? ReleaseUrlFor(current!) : cached.ReleaseUrl,
                    ["command"] = available ? "npx genexus-mcp@latest init" : null,
                    ["restartRequired"] = available
                };
                if (stale)
                    result["note"] = $"Update-check data is stale (last checked {cached.CheckedAt:o}, older than the {CacheTtl.TotalHours:0}h TTL); a fresh check has been queued. Last-known registry 'latest' was v{cached.LatestVersion}, installed is v{current}. Re-run whoami shortly for a current answer before deciding to update.";
                else if (feedBehind)
                    result["note"] = $"Installed build (v{current}) is newer than the registry's published 'latest' (v{cached.LatestVersion}); the update feed is lagging. You are up to date.";
                // Corporate self-update: surface a staged build waiting for restart so
                // the LLM can tell the user "restart to finish updating to vX".
                var staged = SelfUpdater.GetStagedStatusSync();
                if (staged != null) result["staged"] = staged;
                return result;
            }
            catch (Exception ex)
            {
                Program.Log($"[UpdateCheck] BuildCachedStatusSync: {ex.GetType().Name}: {ex.Message}");
                return null;
            }
        }

        public static void TriggerOnce()
        {
            if (Interlocked.CompareExchange(ref _triggered, 1, 0) != 0) return;
            if (Environment.GetEnvironmentVariable("GENEXUS_MCP_NO_UPDATE_CHECK") == "1") return;

            _ = Task.Run(RunAsync);
        }

        // D22: re-arm the registry fetch when the on-disk cache has aged past its TTL.
        // TriggerOnce fires only once per process (at initialize); without this a
        // long-lived gateway would keep answering whoami off a stale snapshot forever.
        // Guarded so at most one background refresh runs at a time; ResolveLatestVersionAsync
        // rewrites the cache, so the next whoami reads fresh data.
        private static int _refreshInFlight;
        internal static void MaybeRefreshIfStale()
        {
            if (Environment.GetEnvironmentVariable("GENEXUS_MCP_NO_UPDATE_CHECK") == "1") return;
            if (Interlocked.CompareExchange(ref _refreshInFlight, 1, 0) != 0) return;
            _ = Task.Run(async () =>
            {
                try { await ResolveLatestVersionAsync(); }
                catch (Exception ex) { Program.Log($"[UpdateCheck] MaybeRefreshIfStale: {ex.Message}"); }
                finally { Interlocked.Exchange(ref _refreshInFlight, 0); }
            });
        }

        private static async Task RunAsync()
        {
            try
            {
                string? current = GetCurrentVersion();
                if (string.IsNullOrEmpty(current)) return;

                var (latest, releaseUrl) = await ResolveLatestVersionAsync();
                if (string.IsNullOrEmpty(latest)) return;

                if (CompareSemver(latest!, current!) <= 0) return;

                // Corporate fixed-path installs can't auto-update via npx, so stage
                // the new build in the background; it applies on the next launch.
                // No-op (and silent) for npx-cache launches.
                if (SelfUpdater.IsManagedInstall())
                {
                    try { await SelfUpdater.MaybeStageAsync(latest!); }
                    catch (Exception ex) { Program.Log($"[UpdateCheck] staging error: {ex.Message}"); }
                }

                await EmitNotificationAsync(current!, latest!, releaseUrl);
            }
            catch (Exception ex)
            {
                Program.Log($"[UpdateCheck] {ex.GetType().Name}: {ex.Message}");
            }
        }

        private static string? GetCurrentVersion()
        {
            var asm = Assembly.GetExecutingAssembly();
            var info = asm.GetCustomAttribute<AssemblyInformationalVersionAttribute>();
            string? v = info?.InformationalVersion ?? asm.GetName().Version?.ToString();
            if (string.IsNullOrEmpty(v)) return null;
            int plus = v!.IndexOf('+');
            return plus > 0 ? v.Substring(0, plus) : v;
        }

        private static async Task<(string? version, string? url)> ResolveLatestVersionAsync()
        {
            var cached = ReadCache();
            if (cached != null && DateTime.UtcNow - cached.CheckedAt < CacheTtl)
            {
                return (cached.LatestVersion, cached.ReleaseUrl);
            }

            var fetched = await FetchLatestReleaseAsync();
            if (fetched.version != null)
            {
                WriteCache(new CacheEntry
                {
                    CheckedAt = DateTime.UtcNow,
                    LatestVersion = fetched.version,
                    ReleaseUrl = fetched.url
                });
            }
            return fetched;
        }

        // Authority is the npm registry (that's what `npm install -g <pkg>@latest`
        // resolves), so we never advertise a version npm can't install yet — the
        // GitHub-release-before-npm-publish window used to cause exactly that — and
        // we keep working on networks that allow npm but block api.github.com.
        // GitHub releases is a fallback only; the release URL is derived from the
        // version so no GitHub API call is needed on the happy path.
        private const string NpmPackage = "genexus-mcp";

        internal static string? ReleaseUrlFor(string? version)
        {
            if (!IsValidSemver(version)) return null;
            return $"https://github.com/{Repo}/releases/tag/v{StripV(version)}";
        }

        private static async Task<(string? version, string? url)> FetchLatestReleaseAsync()
        {
            using var http = new HttpClient { Timeout = FetchTimeout };
            http.DefaultRequestHeaders.UserAgent.ParseAdd("genexus-mcp-gateway");
            http.DefaultRequestHeaders.Accept.Add(new MediaTypeWithQualityHeaderValue("application/json"));

            // 1. npm registry dist-tags (lightweight; the source of truth for installs).
            try
            {
                var npmResp = await http.GetAsync($"https://registry.npmjs.org/-/package/{NpmPackage}/dist-tags");
                if (npmResp.IsSuccessStatusCode)
                {
                    var tags = JObject.Parse(await npmResp.Content.ReadAsStringAsync());
                    string npmTag = StripV((tags["latest"]?.ToString() ?? string.Empty).Trim());
                    if (IsValidSemver(npmTag)) return (npmTag, ReleaseUrlFor(npmTag));
                }
            }
            catch (Exception ex)
            {
                Program.Log($"[UpdateCheck] npm registry lookup failed: {ex.GetType().Name}: {ex.Message}");
            }

            // 2. GitHub releases fallback.
            try
            {
                using var gh = new HttpClient { Timeout = FetchTimeout };
                gh.DefaultRequestHeaders.UserAgent.ParseAdd("genexus-mcp-gateway");
                gh.DefaultRequestHeaders.Accept.Add(new MediaTypeWithQualityHeaderValue("application/vnd.github+json"));
                var resp = await gh.GetAsync($"https://api.github.com/repos/{Repo}/releases/latest");
                if (!resp.IsSuccessStatusCode) return (null, null);
                var json = JObject.Parse(await resp.Content.ReadAsStringAsync());
                string tag = StripV((json["tag_name"]?.ToString() ?? string.Empty).Trim());
                if (!IsValidSemver(tag)) return (null, null);
                string? url = json["html_url"]?.ToString() ?? ReleaseUrlFor(tag);
                return (tag, url);
            }
            catch (Exception ex)
            {
                Program.Log($"[UpdateCheck] GitHub fallback failed: {ex.GetType().Name}: {ex.Message}");
                return (null, null);
            }
        }

        private static async Task EmitNotificationAsync(string current, string latest, string? releaseUrl)
        {
            var lines = new System.Collections.Generic.List<string>
            {
                $"GeneXus MCP update available: v{current} → v{latest}",
                "Run: npm install -g genexus-mcp@latest"
            };
            if (!string.IsNullOrEmpty(releaseUrl)) lines.Add($"Release notes: {releaseUrl}");

            var notification = new
            {
                jsonrpc = "2.0",
                method = "notifications/message",
                @params = new
                {
                    level = "info",
                    logger = "update-check",
                    data = string.Join("\n", lines)
                }
            };

            string serialized = JsonConvert.SerializeObject(notification);
            await Program.TryWriteStdout(serialized);
            Program.Log($"[UpdateCheck] Notified client: v{current} -> v{latest}");
        }

        private static string GetCacheFile()
        {
            string baseDir = Environment.GetEnvironmentVariable("LOCALAPPDATA")
                ?? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), "AppData", "Local");
            return Path.Combine(baseDir, "GenexusMCP", "update-check.json");
        }

        private static CacheEntry? ReadCache() => ReadCacheFromFile(GetCacheFile());

        internal static CacheEntry? ReadCacheFromFile(string file)
        {
            try
            {
                if (!File.Exists(file)) return null;
                var entry = JsonConvert.DeserializeObject<CacheEntry>(File.ReadAllText(file));
                if (entry == null || !IsValidSemver(entry.LatestVersion)) return null;
                return entry;
            }
            catch { return null; }
        }

        private static void WriteCache(CacheEntry entry)
        {
            try
            {
                string file = GetCacheFile();
                Directory.CreateDirectory(Path.GetDirectoryName(file)!);
                string json = JsonConvert.SerializeObject(entry);
                // Atomic publish (same pattern as GatewayProcessLease.WriteLeaseFile):
                // write to a unique temp file on the same volume, then rename over the
                // target. A plain File.WriteAllText is NOT atomic — a concurrent reader
                // could see a half-written JSON. A rename is atomic on NTFS, so readers
                // always see either the old cache or the complete new one.
                string tmp = file + ".tmp." + Guid.NewGuid().ToString("N");
                try
                {
                    File.WriteAllText(tmp, json);
                    if (File.Exists(file))
                        File.Replace(tmp, file, null);
                    else
                        File.Move(tmp, file);
                }
                finally
                {
                    try { if (File.Exists(tmp)) File.Delete(tmp); } catch { }
                }
            }
            catch { }
        }

        // Strict SemVer 2.0 regex matching cli/lib/update-check.js:L70-L76.
        // Uses \A...\z and [0-9] to reject trailing newlines and non-ASCII digits.
        private static readonly Regex StrictSemverRegex = new Regex(
            @"\A(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-((?:0|[1-9A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9A-Za-z-][0-9A-Za-z-]*))*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?\z",
            RegexOptions.Compiled | RegexOptions.CultureInvariant);

        internal static string StripV(string? v)
        {
            if (string.IsNullOrEmpty(v)) return string.Empty;
            return v.StartsWith("v", StringComparison.OrdinalIgnoreCase) ? v.Substring(1) : v;
        }

        internal static bool IsValidSemver(string? v) => ParseSemver(v) != null;

        // Returns >0 if a > b, <0 if a < b, 0 if equal or unparseable.
        internal static int CompareSemver(string? a, string? b)
        {
            ParsedSemver? pa = ParseSemver(a);
            ParsedSemver? pb = ParseSemver(b);
            if (pa == null || pb == null) return 0;
            if (pa.Major != pb.Major) return pa.Major > pb.Major ? 1 : -1;
            if (pa.Minor != pb.Minor) return pa.Minor > pb.Minor ? 1 : -1;
            if (pa.Patch != pb.Patch) return pa.Patch > pb.Patch ? 1 : -1;

            if (pa.Prerelease.Length == 0 && pb.Prerelease.Length > 0) return 1;
            if (pa.Prerelease.Length > 0 && pb.Prerelease.Length == 0) return -1;

            int len = Math.Max(pa.Prerelease.Length, pb.Prerelease.Length);
            for (int i = 0; i < len; i++)
            {
                if (i >= pa.Prerelease.Length) return -1;
                if (i >= pb.Prerelease.Length) return 1;
                string left = pa.Prerelease[i];
                string right = pb.Prerelease[i];
                if (string.Equals(left, right, StringComparison.Ordinal)) continue;
                bool leftNum = IsAsciiDigits(left);
                bool rightNum = IsAsciiDigits(right);
                if (leftNum && rightNum)
                {
                    if (left.Length != right.Length) return left.Length > right.Length ? 1 : -1;
                    return string.CompareOrdinal(left, right) > 0 ? 1 : -1;
                }
                if (leftNum != rightNum) return leftNum ? -1 : 1;
                return string.CompareOrdinal(left, right) > 0 ? 1 : -1;
            }
            return 0;
        }

        private static bool IsAsciiDigits(string s)
        {
            if (string.IsNullOrEmpty(s)) return false;
            for (int i = 0; i < s.Length; i++)
            {
                char c = s[i];
                if (c < '0' || c > '9') return false;
            }
            return true;
        }

        private static ParsedSemver? ParseSemver(string? v)
        {
            if (string.IsNullOrEmpty(v)) return null;
            string s = StripV(v);
            Match m = StrictSemverRegex.Match(s);
            if (!m.Success) return null;

            if (!int.TryParse(m.Groups[1].Value, NumberStyles.None, CultureInfo.InvariantCulture, out int major)
                || !int.TryParse(m.Groups[2].Value, NumberStyles.None, CultureInfo.InvariantCulture, out int minor)
                || !int.TryParse(m.Groups[3].Value, NumberStyles.None, CultureInfo.InvariantCulture, out int patch))
            {
                return null;
            }

            string[] prerelease = m.Groups[4].Success
                ? m.Groups[4].Value.Split('.')
                : Array.Empty<string>();

            return new ParsedSemver(major, minor, patch, prerelease);
        }

        private sealed class ParsedSemver
        {
            public int Major { get; }
            public int Minor { get; }
            public int Patch { get; }
            public string[] Prerelease { get; }

            public ParsedSemver(int major, int minor, int patch, string[] prerelease)
            {
                Major = major;
                Minor = minor;
                Patch = patch;
                Prerelease = prerelease;
            }
        }

        internal class CacheEntry
        {
            [JsonProperty("checkedAt")] public DateTime CheckedAt { get; set; }
            [JsonProperty("latestVersion")] public string? LatestVersion { get; set; }
            [JsonProperty("releaseUrl")] public string? ReleaseUrl { get; set; }
        }
    }
}
