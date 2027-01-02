using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography.X509Certificates;
using GxMcp.Worker.Helpers;
using Newtonsoft.Json.Linq;

namespace GxMcp.Worker
{
    public sealed class SdkCompatibilityResult
    {
        public bool IsCompatible { get; private set; }
        public string Code { get; private set; }
        public string Diagnostic { get; private set; }

        internal SdkCompatibilityResult(bool compatible, string code, string diagnostic)
        {
            IsCompatible = compatible;
            Code = code;
            Diagnostic = diagnostic;
        }
    }

    public enum SdkSignatureStatus
    {
        Verified,
        Unsigned,
        Untrusted
    }

    public static class SdkCompatibilityValidator
    {
        private const uint TrustENoSignature = 0x800B0100;
        private static readonly Guid WintrustActionGenericVerifyV2 = new Guid("00AAC56B-CD44-11d0-8CC2-00C04FC295EE");
        private const uint WtdUiNone = 2;
        private const uint WtdRevokeNone = 0;
        private const uint WtdChoiceFile = 1;
        private const uint WtdStateActionVerify = 1;
        private const uint WtdStateActionClose = 2;
        private const uint WtdRevocationCheckNone = 0x00000080;
        private const uint WtdCacheOnlyUrlRetrieval = 0x00001000;

        public static bool IsUncPath(string path)
        {
            if (string.IsNullOrWhiteSpace(path)) return false;
            string trimmed = path.Trim();
            if (trimmed.StartsWith(@"\\", StringComparison.Ordinal)
                || trimmed.StartsWith("//", StringComparison.Ordinal))
            {
                return true;
            }
            if (Uri.TryCreate(trimmed, UriKind.Absolute, out Uri uri) && uri.IsUnc)
            {
                return true;
            }
            return false;
        }

        public static bool IsTrustedGeneXusPublisher(string subject)
        {
            if (string.IsNullOrWhiteSpace(subject)) return false;

            // The distinguished-name parser, not a comma split: a quoted value may carry a comma, and
            // splitting it would turn the tail of an unrelated attribute into a fake "O=" component.
            string decoded;
            try
            {
                decoded = new X500DistinguishedName(subject).Decode(X500DistinguishedNameFlags.UseNewLines);
            }
            catch
            {
                return false;
            }

            foreach (string line in decoded.Split(new[] { '\r', '\n' }, StringSplitOptions.RemoveEmptyEntries))
            {
                string trimmed = line.Trim();
                if (trimmed.StartsWith("CN=", StringComparison.OrdinalIgnoreCase)
                    || trimmed.StartsWith("O=", StringComparison.OrdinalIgnoreCase))
                {
                    string value = trimmed.Substring(trimmed.IndexOf('=') + 1);
                    if (ContainsPublisherWord(value)) return true;
                }
            }
            return false;
        }

        // Whole word only: "Smartech" or "Megenexus" is another publisher, not Artech or GeneXus.
        private static bool ContainsPublisherWord(string value)
        {
            int start = -1;
            for (int i = 0; i <= value.Length; i++)
            {
                bool inWord = i < value.Length && char.IsLetterOrDigit(value[i]);
                if (inWord)
                {
                    if (start < 0) start = i;
                    continue;
                }
                if (start < 0) continue;

                string word = value.Substring(start, i - start);
                start = -1;
                if (string.Equals(word, "GeneXus", StringComparison.OrdinalIgnoreCase)
                    || string.Equals(word, "Artech", StringComparison.OrdinalIgnoreCase))
                {
                    return true;
                }
            }
            return false;
        }

        public static SdkCompatibilityResult Validate(string sdkPath, string manifestPath)
        {
            return Validate(sdkPath, manifestPath, FileVersionInfoFor, null);
        }

        public static SdkCompatibilityResult Validate(string sdkPath, string manifestPath, Func<string, string> versionReader)
        {
            return Validate(sdkPath, manifestPath, versionReader, null);
        }

        public static SdkCompatibilityResult Validate(
            string sdkPath,
            string manifestPath,
            Func<string, string> versionReader,
            Func<string, SdkSignatureStatus> signatureVerifier)
        {
            return Validate(sdkPath, manifestPath, versionReader, signatureVerifier, Environment.GetEnvironmentVariable(OperatorPublicKeyTokensVariable));
        }

        internal static SdkCompatibilityResult Validate(
            string sdkPath,
            string manifestPath,
            Func<string, string> versionReader,
            Func<string, SdkSignatureStatus> signatureVerifier,
            string operatorPublicKeyTokens)
        {
            if (IsUncPath(sdkPath))
                return Fail("GXMCP_SDK_PATH_UNTRUSTED", "GXMCP_SDK_PATH_UNTRUSTED path=" + sdkPath);
            if (string.IsNullOrWhiteSpace(sdkPath) || !Directory.Exists(sdkPath))
                return Fail("GXMCP_SDK_PATH_MISSING", "GXMCP_SDK_PATH_MISSING path=<missing>");
            if (string.IsNullOrWhiteSpace(manifestPath) || !File.Exists(manifestPath))
                return Fail("GXMCP_SDK_MANIFEST_MISSING", "GXMCP_SDK_MANIFEST_MISSING manifest=" + (manifestPath ?? "<missing>"));

            // A mistyped token must not silently fall back to the built-in list: the operator would
            // believe the hotfix key is trusted and only see a refusal at the next start.
            if (!TryParsePublicKeyTokens(operatorPublicKeyTokens, out string[] operatorTokens, out string invalidToken))
                return Fail("GXMCP_SDK_TRUST_CONFIG_INVALID", "GXMCP_SDK_TRUST_CONFIG_INVALID variable=" + OperatorPublicKeyTokensVariable + " entry=" + invalidToken + " expected=16 hexadecimal characters per token, separated by comma or semicolon");

            JObject manifest;
            try { manifest = JObject.Parse(File.ReadAllText(manifestPath)); }
            catch (Exception ex) { return Fail("GXMCP_SDK_MANIFEST_INVALID", "GXMCP_SDK_MANIFEST_INVALID manifest=" + manifestPath + " error=" + ex.GetType().Name); }

            string expectedVersion = (string)manifest["supportedVersion"];
            if (!TryParseMajor(expectedVersion, out string expectedMajor))
                return Fail("GXMCP_SDK_MANIFEST_INVALID", "GXMCP_SDK_MANIFEST_INVALID manifest=" + manifestPath + " error=supportedVersion");

            if (!TryLoadSupportedMajors(manifestPath, out string catalogPath, out HashSet<string> supportedMajors, out string catalogError))
                return Fail(catalogError, catalogError + " catalog=" + catalogPath);

            string anchor = (string)manifest["anchor"];
            string anchorPath = Path.Combine(sdkPath, anchor ?? string.Empty);
            if (string.IsNullOrWhiteSpace(anchor) || !File.Exists(anchorPath))
                return Fail("GXMCP_SDK_ANCHOR_MISSING", "GXMCP_SDK_ANCHOR_MISSING path=" + (anchor ?? "<missing>"));

            string actualVersion = versionReader(anchorPath);
            bool exactVersion = string.Equals(expectedVersion, actualVersion, StringComparison.OrdinalIgnoreCase);
            if (!TryParseMajor(actualVersion, out string actualMajor)
                || !supportedMajors.Contains(actualMajor)
                || SdkBinaryLine(actualMajor) != SdkBinaryLine(expectedMajor))
                return Fail("GXMCP_SDK_VERSION_MISMATCH", "GXMCP_SDK_VERSION_MISMATCH expectedVersion=" + expectedVersion + " actualVersion=" + actualVersion + " supportedMajors=" + JoinMajors(supportedMajors));

            var assemblies = manifest["assemblies"] as JArray;
            if (assemblies == null || assemblies.Count == 0)
                return Fail("GXMCP_SDK_MANIFEST_INVALID", "GXMCP_SDK_MANIFEST_INVALID manifest=" + manifestPath + " error=assemblies");
            Func<string, SdkSignatureStatus> verifySignature = signatureVerifier ?? (path => VerifyGeneXusAuthenticodeSignature(path, operatorTokens));
            var fingerprintDrift = new List<string>();
            var untrustedDrift = new List<string>();
            foreach (var token in assemblies)
            {
                string relativePath = (string)token["path"];
                string expectedHash = (string)token["sha256"];
                bool optional = (bool?)token["optional"] == true;
                string filePath = Path.Combine(sdkPath, relativePath ?? string.Empty);
                if (string.IsNullOrWhiteSpace(relativePath) || !File.Exists(filePath))
                {
                    if (optional) continue;
                    return Fail("GXMCP_SDK_ASSEMBLY_MISSING", "GXMCP_SDK_ASSEMBLY_MISSING path=" + (relativePath ?? "<missing>"));
                }
                string actualHash = HashHelper.Sha256HexFile(filePath);
                if (!string.Equals(expectedHash, actualHash, StringComparison.OrdinalIgnoreCase))
                {
                    SdkSignatureStatus signature;
                    try { signature = verifySignature(filePath); }
                    catch { signature = SdkSignatureStatus.Untrusted; }

                    string drift = "GXMCP_SDK_FINGERPRINT_DRIFT path=" + relativePath + " expectedSha256=" + expectedHash + " actualSha256=" + actualHash;
                    // GeneXus ships these assemblies without Authenticode but strong-named, so another build
                    // that proves that origin is only a diagnostic. Anything else is refused.
                    if (signature == SdkSignatureStatus.Verified)
                        fingerprintDrift.Add(drift + " authenticode=verified");
                    else if (signature == SdkSignatureStatus.Unsigned)
                    {
                        // Say so when the file only passed because the operator trusted its key.
                        string acceptedToken = ReadPublicKeyToken(filePath);
                        bool byOperator = Array.IndexOf(GeneXusPublicKeyTokens, acceptedToken) < 0 && Array.IndexOf(operatorTokens, acceptedToken) >= 0;
                        fingerprintDrift.Add(drift + " authenticode=unsigned" + (byOperator ? " publicKeyToken=" + acceptedToken + " trust=operator" : string.Empty));
                    }
                    else
                        // The token is what the operator needs to decide whether to trust this build.
                        untrustedDrift.Add(drift + " authenticode=failed publicKeyToken=" + ReadPublicKeyToken(filePath));
                }
            }
            if (untrustedDrift.Count > 0)
            {
                return Fail("GXMCP_SDK_FINGERPRINT_DRIFT", string.Join("\n", untrustedDrift));
            }
            string versionDiagnostic = exactVersion
                ? expectedVersion
                : expectedMajor == actualMajor
                    ? expectedVersion + " actualVersion=" + actualVersion + " (compatible major; patch/build drift)"
                    : expectedVersion + " actualVersion=" + actualVersion + " (supported major " + actualMajor + "; reference major " + expectedMajor + ")";
            string diagnostic = "GXMCP_SDK_COMPATIBLE version=" + versionDiagnostic + " supportedMajors=" + JoinMajors(supportedMajors) + " assemblies=" + assemblies.Count;
            if (fingerprintDrift.Count > 0) diagnostic += "\n" + string.Join("\n", fingerprintDrift);
            return new SdkCompatibilityResult(true, "GXMCP_SDK_COMPATIBLE", diagnostic);
        }

        // GeneXus X Evolution 1-3 report their major as "10.<n>"; GeneXus 15 onwards as a
        // single number.
        private static bool TryParseMajor(string version, out string major)
        {
            major = null;
            if (string.IsNullOrWhiteSpace(version)) return false;
            string[] parts = version.Trim().Split('.');
            if (!int.TryParse(parts[0], out int first) || first <= 0) return false;
            if (first == 10)
            {
                if (parts.Length < 2 || !int.TryParse(parts[1], out int minor) || minor < 1 || minor > 3) return false;
                major = "10." + minor;
                return true;
            }
            major = first.ToString(System.Globalization.CultureInfo.InvariantCulture);
            return true;
        }

        // GeneXus 16-18 share one SDK binary line, so a single Worker build serves them all.
        // Evolution 3 ships assemblies 10.1.0.0: only a Worker built against that SDK may load it.
        private static string SdkBinaryLine(string major)
        {
            return major != null && major.StartsWith("10.", StringComparison.Ordinal) ? major : "modern";
        }

        private static bool TryLoadSupportedMajors(string manifestPath, out string catalogPath, out HashSet<string> supportedMajors, out string error)
        {
            supportedMajors = new HashSet<string>(StringComparer.Ordinal);
            string manifestDirectory = Path.GetDirectoryName(Path.GetFullPath(manifestPath)) ?? string.Empty;
            var candidates = new List<string>();
            string configuredCatalog = Environment.GetEnvironmentVariable("GXMCP_VERSION_CATALOG");
            if (!string.IsNullOrWhiteSpace(configuredCatalog))
            {
                configuredCatalog = configuredCatalog.Trim().Trim('"');
                candidates.Add(Path.IsPathRooted(configuredCatalog) ? configuredCatalog : Path.Combine(manifestDirectory, configuredCatalog));
            }
            candidates.Add(Path.Combine(manifestDirectory, "gx-versions.json"));
            candidates.Add(Path.Combine(manifestDirectory, "config", "gx-versions.json"));
            candidates.Add(Path.Combine(manifestDirectory, "..", "..", "config", "gx-versions.json"));

            catalogPath = null;
            foreach (string candidate in candidates)
            {
                if (File.Exists(candidate))
                {
                    catalogPath = Path.GetFullPath(candidate);
                    break;
                }
            }
            if (catalogPath == null)
            {
                catalogPath = string.Join(";", candidates);
                error = "GXMCP_SDK_CATALOG_MISSING";
                return false;
            }

            try
            {
                var catalog = JObject.Parse(File.ReadAllText(catalogPath));
                var entries = catalog["supportedMajors"] as JArray;
                if (entries != null)
                {
                    foreach (var entry in entries)
                    {
                        if (TryParseMajor((string)entry["major"], out string major)) supportedMajors.Add(major);
                    }
                }
            }
            catch
            {
                error = "GXMCP_SDK_CATALOG_INVALID";
                return false;
            }
            if (supportedMajors.Count == 0)
            {
                error = "GXMCP_SDK_CATALOG_INVALID";
                return false;
            }

            error = null;
            return true;
        }

        private static string JoinMajors(HashSet<string> majors)
        {
            var ordered = new List<string>(majors);
            ordered.Sort((a, b) => double.Parse(a, System.Globalization.CultureInfo.InvariantCulture)
                .CompareTo(double.Parse(b, System.Globalization.CultureInfo.InvariantCulture)));
            return string.Join(",", ordered);
        }

        private static SdkCompatibilityResult Fail(string code, string diagnostic)
        {
            return new SdkCompatibilityResult(false, code, diagnostic);
        }

        private static string FileVersionInfoFor(string path)
        {
            var info = System.Diagnostics.FileVersionInfo.GetVersionInfo(path);
            return info.ProductVersion ?? string.Empty;
        }

        private static SdkSignatureStatus VerifyGeneXusAuthenticodeSignature(string filePath, string[] operatorTokens)
        {
            if (string.IsNullOrWhiteSpace(filePath) || !File.Exists(filePath)) return SdkSignatureStatus.Untrusted;

            IntPtr filePathPtr = IntPtr.Zero;
            IntPtr fileInfoPtr = IntPtr.Zero;
            IntPtr trustDataPtr = IntPtr.Zero;
            try
            {
                filePathPtr = Marshal.StringToCoTaskMemUni(filePath);
                var fileInfo = new WinTrustFileInfo
                {
                    cbStruct = (uint)Marshal.SizeOf(typeof(WinTrustFileInfo)),
                    pcwszFilePath = filePathPtr,
                    hFile = IntPtr.Zero,
                    pgKnownSubject = IntPtr.Zero
                };
                fileInfoPtr = Marshal.AllocCoTaskMem(Marshal.SizeOf(typeof(WinTrustFileInfo)));
                Marshal.StructureToPtr(fileInfo, fileInfoPtr, false);

                var trustData = new WinTrustData
                {
                    cbStruct = (uint)Marshal.SizeOf(typeof(WinTrustData)),
                    pPolicyCallbackData = IntPtr.Zero,
                    pSIPClientData = IntPtr.Zero,
                    dwUIChoice = WtdUiNone,
                    fdwRevocationChecks = WtdRevokeNone,
                    dwUnionChoice = WtdChoiceFile,
                    pFile = fileInfoPtr,
                    dwStateAction = WtdStateActionVerify,
                    hWVTStateData = IntPtr.Zero,
                    pwszURLReference = IntPtr.Zero,
                    dwProvFlags = WtdRevocationCheckNone | WtdCacheOnlyUrlRetrieval,
                    dwUIContext = 0,
                    pSignatureSettings = IntPtr.Zero
                };
                trustDataPtr = Marshal.AllocCoTaskMem(Marshal.SizeOf(typeof(WinTrustData)));
                Marshal.StructureToPtr(trustData, trustDataPtr, false);

                uint status = WinVerifyTrust(IntPtr.Zero, WintrustActionGenericVerifyV2, trustDataPtr);
                trustData = (WinTrustData)Marshal.PtrToStructure(trustDataPtr, typeof(WinTrustData));
                try
                {
                    if (status == TrustENoSignature)
                        return HasTrustedStrongName(filePath, GeneXusPublicKeyTokens, operatorTokens) ? SdkSignatureStatus.Unsigned : SdkSignatureStatus.Untrusted;
                    if (status != 0) return SdkSignatureStatus.Untrusted;
                    using (var cert = new X509Certificate2(X509Certificate.CreateFromSignedFile(filePath)))
                    {
                        return IsTrustedGeneXusPublisher(cert.Subject)
                            ? SdkSignatureStatus.Verified
                            : SdkSignatureStatus.Untrusted;
                    }
                }
                finally
                {
                    trustData.dwStateAction = WtdStateActionClose;
                    Marshal.StructureToPtr(trustData, trustDataPtr, false);
                    WinVerifyTrust(IntPtr.Zero, WintrustActionGenericVerifyV2, trustDataPtr);
                }
            }
            catch
            {
                return SdkSignatureStatus.Untrusted;
            }
            finally
            {
                if (trustDataPtr != IntPtr.Zero) Marshal.FreeCoTaskMem(trustDataPtr);
                if (fileInfoPtr != IntPtr.Zero) Marshal.FreeCoTaskMem(fileInfoPtr);
                if (filePathPtr != IntPtr.Zero) Marshal.FreeCoTaskMem(filePathPtr);
            }
        }

        // Public key tokens of the assemblies listed in the SDK manifests (GeneXus 16, 17 and 18).
        // 560b7a861f66753b signs GeneXus.TeamDevClient.Architecture.BL.dll in some GeneXus 18 builds.
        private static readonly string[] GeneXusPublicKeyTokens = { "6f5bf81c27b6b8aa", "345cfb9b3a335f14", "560b7a861f66753b" };

        // GeneXus has shipped assemblies under a key that was not in the list above (a hotfix, or a
        // build delivered to one customer). The operator of that installation lists its token here
        // instead of waiting for a release; the strong name itself is still verified.
        internal const string OperatorPublicKeyTokensVariable = "GXMCP_TRUSTED_SDK_KEY_TOKENS";

        internal static bool TryParsePublicKeyTokens(string raw, out string[] tokens, out string invalidEntry)
        {
            invalidEntry = null;
            var parsed = new List<string>();
            foreach (string part in (raw ?? string.Empty).Split(',', ';'))
            {
                string entry = part.Trim().Trim('"').ToLowerInvariant();
                if (entry.Length == 0) continue;
                bool hex = entry.Length == 16;
                for (int i = 0; hex && i < entry.Length; i++)
                    hex = (entry[i] >= '0' && entry[i] <= '9') || (entry[i] >= 'a' && entry[i] <= 'f');
                if (!hex)
                {
                    tokens = new string[0];
                    invalidEntry = part.Trim();
                    return false;
                }
                if (!parsed.Contains(entry)) parsed.Add(entry);
            }
            tokens = parsed.ToArray();
            return true;
        }

        // "none" for a file that is not an assembly or has no strong name.
        internal static string ReadPublicKeyToken(string filePath)
        {
            try
            {
                byte[] token = System.Reflection.AssemblyName.GetAssemblyName(filePath).GetPublicKeyToken();
                if (token == null || token.Length == 0) return "none";
                return BitConverter.ToString(token).Replace("-", "").ToLowerInvariant();
            }
            catch
            {
                return "none";
            }
        }

        internal static bool HasTrustedStrongName(string filePath, string[] builtInTokens, string[] operatorTokens)
        {
            string hex = ReadPublicKeyToken(filePath);
            if (Array.IndexOf(builtInTokens ?? new string[0], hex) < 0 && Array.IndexOf(operatorTokens ?? new string[0], hex) < 0)
                return false;
            bool wasVerified = false;
            // force: verify the signature even where the machine registers a verification skip.
            return StrongNameSignatureVerificationEx(filePath, true, ref wasVerified);
        }

        [DllImport("mscoree.dll", CharSet = CharSet.Unicode)]
        [return: MarshalAs(UnmanagedType.U1)]
        private static extern bool StrongNameSignatureVerificationEx(
            string filePath,
            [MarshalAs(UnmanagedType.U1)] bool forceVerification,
            [MarshalAs(UnmanagedType.U1)] ref bool wasVerified);

        [DllImport("wintrust.dll", ExactSpelling = true, SetLastError = false, CharSet = CharSet.Unicode)]
        private static extern uint WinVerifyTrust(
            IntPtr hwnd,
            [MarshalAs(UnmanagedType.LPStruct)] Guid pgActionID,
            IntPtr pWVTData);

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct WinTrustFileInfo
        {
            public uint cbStruct;
            public IntPtr pcwszFilePath;
            public IntPtr hFile;
            public IntPtr pgKnownSubject;
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct WinTrustData
        {
            public uint cbStruct;
            public IntPtr pPolicyCallbackData;
            public IntPtr pSIPClientData;
            public uint dwUIChoice;
            public uint fdwRevocationChecks;
            public uint dwUnionChoice;
            public IntPtr pFile;
            public uint dwStateAction;
            public IntPtr hWVTStateData;
            public IntPtr pwszURLReference;
            public uint dwProvFlags;
            public uint dwUIContext;
            public IntPtr pSignatureSettings;
        }
    }
}
