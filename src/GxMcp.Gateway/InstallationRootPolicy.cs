using System;
using System.Collections.Generic;
using System.IO;

namespace GxMcp.Gateway
{
    /// <summary>
    /// Enforces that GeneXus installation paths passed via MCP overrides or worker launch
    /// requests are local (non-UNC) directories explicitly declared in config.json
    /// (<c>GeneXus.InstallationPath</c> or <c>Environment.KBs[].InstallationPath</c>).
    /// </summary>
    internal static class InstallationRootPolicy
    {
        internal static bool IsUncPath(string? path)
        {
            if (string.IsNullOrWhiteSpace(path)) return false;
            string trimmed = path.Trim();
            if (trimmed.StartsWith(@"\\", StringComparison.Ordinal)
                || trimmed.StartsWith("//", StringComparison.Ordinal))
            {
                return true;
            }

            if (Uri.TryCreate(trimmed, UriKind.Absolute, out Uri? uri) && uri.IsUnc)
            {
                return true;
            }

            return false;
        }

        internal static string NormalizePath(string path)
        {
            string trimmed = path.Trim();
            string full = Path.GetFullPath(trimmed);
            string? root = Path.GetPathRoot(full);
            if (!string.IsNullOrEmpty(root) && full.Length > root.Length)
            {
                full = full.TrimEnd('\\', '/');
            }
            return full;
        }

        internal static HashSet<string> CollectConfiguredRoots(Configuration? config)
        {
            var roots = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            if (config == null) return roots;

            TryAddConfiguredRoot(roots, config.GeneXus?.InstallationPath);

            if (config.Environment?.KBs != null)
            {
                foreach (KbEntry entry in config.Environment.KBs)
                {
                    TryAddConfiguredRoot(roots, entry?.InstallationPath);
                }
            }

            return roots;
        }

        /// <summary>
        /// Validates a caller-supplied <c>installationPath</c> override for <c>genexus_kb</c> open.
        /// Rejects UNC paths, unconfigured roots, and non-existent directories with an
        /// <see cref="ArgumentException"/>. Returns the canonicalized local path.
        /// </summary>
        internal static string ValidateOverride(string installationPath, Configuration? config)
        {
            if (IsUncPath(installationPath))
            {
                throw new ArgumentException(
                    $"KB installationPath must be a local path; UNC paths are not allowed: {installationPath}");
            }

            string canonical;
            try
            {
                canonical = NormalizePath(installationPath);
            }
            catch (Exception ex) when (ex is ArgumentException || ex is NotSupportedException || ex is PathTooLongException)
            {
                throw new ArgumentException($"KB installationPath is not a valid local path: {installationPath}", ex);
            }

            if (IsUncPath(canonical))
            {
                throw new ArgumentException(
                    $"KB installationPath must be a local path; UNC paths are not allowed: {installationPath}");
            }

            HashSet<string> configuredRoots = CollectConfiguredRoots(config);
            if (!configuredRoots.Contains(canonical))
            {
                throw new ArgumentException(
                    $"KB installationPath '{canonical}' is not an operator-configured GeneXus installation root. "
                    + "Declare it in config.json under GeneXus.InstallationPath or Environment.KBs[].InstallationPath.");
            }

            if (!Directory.Exists(canonical))
            {
                throw new ArgumentException($"KB installationPath does not exist: {installationPath}");
            }

            return canonical;
        }

        /// <summary>
        /// Duplicates the non-UNC and configured-root allowlist check at the worker/shared-host
        /// launch boundary. Returns the canonicalized path when valid, or null when
        /// <paramref name="installationPath"/> is null/whitespace.
        /// </summary>
        internal static string? ValidateForWorkerLaunch(string? installationPath, Configuration? config)
        {
            if (string.IsNullOrWhiteSpace(installationPath)) return null;

            if (IsUncPath(installationPath))
            {
                throw new InvalidOperationException(
                    $"GXMCP_SDK_PATH_UNTRUSTED path={installationPath} reason=unc-not-allowed");
            }

            string canonical;
            try
            {
                canonical = NormalizePath(installationPath);
            }
            catch (Exception ex) when (ex is ArgumentException || ex is NotSupportedException || ex is PathTooLongException)
            {
                throw new InvalidOperationException(
                    $"GXMCP_SDK_PATH_UNTRUSTED path={installationPath} reason=invalid-path", ex);
            }

            if (IsUncPath(canonical))
            {
                throw new InvalidOperationException(
                    $"GXMCP_SDK_PATH_UNTRUSTED path={installationPath} reason=unc-not-allowed");
            }

            HashSet<string> configuredRoots = CollectConfiguredRoots(config);
            if (!configuredRoots.Contains(canonical))
            {
                throw new InvalidOperationException(
                    $"GXMCP_SDK_PATH_UNTRUSTED path={canonical} reason=unconfigured-root. "
                    + "Declare this GeneXus installation root in config.json under GeneXus.InstallationPath or Environment.KBs[].InstallationPath.");
            }

            return canonical;
        }

        private static void TryAddConfiguredRoot(HashSet<string> roots, string? candidate)
        {
            if (string.IsNullOrWhiteSpace(candidate) || IsUncPath(candidate)) return;
            try
            {
                string canonical = NormalizePath(candidate);
                if (!IsUncPath(canonical))
                {
                    roots.Add(canonical);
                }
            }
            catch
            {
                // Ignore malformed configured entries so valid roots still apply.
            }
        }
    }
}
