# GeneXus SDK compatibility

The Worker is compiled against the selected supported GeneXus major installed on the build host. The SDK is proprietary and is intentionally **not** a NuGet dependency, checked into this repository, or copied into the npm/package artifacts.

## Supported fixture

`config/sdk-compatibility.json` records a reference GeneXus product version and SHA-256 fingerprints for selected assemblies the Worker references. `config/gx-versions.json` is the single source of truth for supported majors (currently GeneXus 17 and 18). Patch, build and hash differences are diagnostics, not compatibility failures. The manifest contains no SDK bytes or credentials. The default reference was produced from a self-hosted GeneXus 18 installation whose anchor product version is `18.0.10.184260`.

Both build and startup require a major declared in the version catalog and all assemblies listed in the compatibility manifest. The legacy `allowPatchVersionDrift` flag is no longer consulted. Fingerprint drift is reported even when ProductVersion is unchanged. These checks establish SDK compatibility, not validation of KB writes or save-event isolation.

Provide the SDK through a self-hosted Windows build image or an installed developer workstation:

Additional explicit locks are available for these inspected installations:

| Upgrade | Build | Manifest |
| --- | --- | --- |
| U11 | `18.0.11.185416` | `config/sdk-compatibility-u11.json` |
| U12 | `18.0.12.186073` | `config/sdk-compatibility-u12.json` |
| U16 | `18.0.16.189550` | `config/sdk-compatibility-u16.json` |
| U16 | `18.0.16.189647` | `config/sdk-compatibility-u16-189647.json` |
| U17 | `18.0.17.189980` | `config/sdk-compatibility-u17.json` |

The original U10 reference remains the default. Select one manifest for each build;
the resulting Worker carries that reference under `sdk-compatibility.json` and the
version catalog under `config/gx-versions.json`. Both build and startup require a
catalog-supported major and all listed assemblies; version/hash drift is diagnostic.
These hashes attest SDK identity, not validation of KB writes or save-event
isolation. No proprietary SDK assemblies are added by these manifests.

```powershell
$env:GX_PATH = '<installed-upgrade-directory>'
$env:GxMcpSdkManifest = (Resolve-Path '.\config\sdk-compatibility-u16.json').Path
dotnet build src\GxMcp.Worker\GxMcp.Worker.csproj
# build.ps1 also forwards GxMcpSdkManifest to its Release and Debug builds.
```

For a command-scoped choice, use `-p:GxMcpSdkManifest=<absolute-manifest-path>`.
Clear the environment variable to return to the default U10 lock. Do not use
`GxMcpSkipSdkValidation` to build upgrade packages. Switching upgrade builds
replaces the output lock even when the selected source manifest is older.

```powershell
$env:GX_PATH = 'C:\Program Files (x86)\GeneXus\GeneXus18'
dotnet build src\GxMcp.Worker\GxMcp.Worker.csproj
```

The build target runs `scripts/validate-gx-sdk.ps1` before resolving references. Worker startup repeats the same check from the copied manifest, before SDK initialization. Both checks use stable diagnostics such as:

- `GXMCP_SDK_PATH_MISSING`
- `GXMCP_SDK_CATALOG_MISSING`
- `GXMCP_SDK_CATALOG_INVALID`
- `GXMCP_SDK_VERSION_MISMATCH`
- `GXMCP_SDK_VERSION_UNDETECTED`
- `GXMCP_SDK_ASSEMBLY_MISSING`
- `GXMCP_SDK_FINGERPRINT_DRIFT`

`GXMCP_SDK_FINGERPRINT_DRIFT` means an installed assembly differs from the manifest. The line carries the Authenticode result of that file:

- `authenticode=unsigned`: the file has no Authenticode signature, but its strong name carries a GeneXus public key token and verifies. GeneXus ships its assemblies this way, so another build is a diagnostic only and the Worker starts.
- `authenticode=verified`: a valid GeneXus/Artech signature. The Worker starts.
- `authenticode=failed`: a signature is invalid or belongs to another publisher, or an unsigned file has no valid GeneXus strong name. The Worker refuses to start, and the Gateway and `genexus_doctor` report `GXMCP_SDK_FINGERPRINT_DRIFT` with the path. The line also carries `publicKeyToken=<token>` (`none` when the file has no strong name).

### Trusting a GeneXus key the Worker does not know

GeneXus occasionally ships a hotfix, or a build delivered to a single customer, whose assemblies are signed with a strong-name key that is not in the Worker's built-in list. The Worker then refuses to start with `authenticode=failed publicKeyToken=<token>`. You do not have to wait for a release:

1. Confirm the file is the one GeneXus delivered (installer or hotfix package from GeneXus, installation folder writable only by administrators).
2. Set `GXMCP_TRUSTED_SDK_KEY_TOKENS` to the reported token in the environment of the MCP client that launches the Gateway, for example `GXMCP_TRUSTED_SDK_KEY_TOKENS=0123456789abcdef`. Several tokens are separated by comma or semicolon.
3. Restart the client.

The strong name of the file is still verified, so a tampered assembly is refused even when its token is listed. A file accepted this way is reported as `authenticode=unsigned publicKeyToken=<token> trust=operator`, so `genexus_whoami` shows which assemblies rely on your decision. The variable does not relax anything else: a file with an invalid or foreign Authenticode signature, or without a strong name, is still refused. A malformed entry refuses startup with `GXMCP_SDK_TRUST_CONFIG_INVALID` instead of being ignored. Listing a token trusts every assembly signed with that key, so list only keys you have confirmed with GeneXus.

The Gateway also starts the Worker only on a configured installation root, and UNC paths are refused.

A missing required assembly or an unreadable/undeclared major fails build/startup. The Gateway preflights an unsupported major and records the refusal instead of respawning the Worker in a loop. `genexus_whoami` exposes `geneXus.sdkCompatibility`; `genexus_doctor` returns the same Gateway-side diagnostic when the Worker cannot reach readiness. The validator resolves the catalog beside the source manifest during builds, from `config/gx-versions.json` beside the packaged Worker, or from the npm package root. `GXMCP_VERSION_CATALOG` can select an explicit catalog. To inspect the selected SDK and reference, run:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass `
  -File .\scripts\validate-gx-sdk.ps1 `
  -GxPath $env:GX_PATH `
  -Manifest .\config\sdk-compatibility.json
```

Do not publish proprietary DLLs, secrets, or a copied SDK fixture in CI. A CI runner without the self-hosted SDK should report the SDK build/live gate as unavailable; it must not claim that the Worker build passed.

When upgrading within a supported major, run the validator, focused compatibility tests and the authorized live smoke. Refresh reference hashes when useful for diagnosis; exact hashes are not an acceptance gate. Adding a major also requires the explicit version catalog entry and a Worker built and live-tested for it. Package hashes still protect the integrity of our distributed binaries and rollback files; they are separate from SDK compatibility.

When intentionally upgrading the supported SDK, install the candidate on a controlled self-hosted image, run the validator, update the manifest hashes and version together, then run the focused tests and full verification gates. Treat the manifest as a reviewable compatibility decision, not as a license to redistribute the SDK.

Worker test SDK dependencies are refreshed when switching `GX_PATH`. The copy target excludes resolved project/NuGet dependencies (for example Newtonsoft.Json) before copying SDK DLLs, so changing upgrades replaces stale SDK assemblies without replacing application dependencies. For a full SDK matrix, use a separate output directory under the worktree for each upgrade, and compare the output DLL hashes with the selected lock. Keeping outputs inside the worktree also supports tests that locate source files by walking parent directories.
