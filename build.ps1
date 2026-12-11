# GeneXus MCP - Build & Deploy Script
# ==========================================

[CmdletBinding()]
param(
    [ValidatePattern('^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$')]
    [string]$Version,

    # Carry Engine.Backend/Fallback/TimeoutSeconds of the existing publish\config.json
    # into the regenerated one. Off by default so a packaged build never inherits a
    # developer's local choice; the build warns whenever an Engine section is dropped.
    [switch]$PreserveEngineConfig,

    # Release builds: fail when gx-engine.exe or gxwire.exe was not produced.
    # Engine.Backend defaults to gxengine, so a package without them cannot run
    # its default backend. Plain developer builds keep only warning.
    [switch]$RequireEngineBinaries,

    # Opt-in: directory that keeps gxwire.exe and gx-engine.exe keyed by the
    # committed crate source and the toolchain (scripts\rust-artifact-cache.ps1).
    # A clean checkout of the same source, such as another worktree or a build
    # against a second GeneXus installation, restores them instead of compiling.
    # Refused together with -RequireEngineBinaries.
    [string]$RustArtifactCache
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Continue"
$ProgressPreference = "SilentlyContinue"
$root = $PSScriptRoot
$publishDir = Join-Path $root "publish"
$gatewayProject = Join-Path $root "src\GxMcp.Gateway\GxMcp.Gateway.csproj"
$workerProject = Join-Path $root "src\GxMcp.Worker\GxMcp.Worker.csproj"
. (Join-Path $root "scripts\gx-version-catalog.ps1")
$gxCatalog = Get-GxVersionCatalog -Root $root
. (Join-Path $root "scripts\publish-config.ps1")
. (Join-Path $root "scripts\rust-artifact-cache.ps1")

function Fail-Build([string]$message, [int]$exitCode = 1) {
    Write-Host "[build] $message" -ForegroundColor Red
    exit $exitCode
}

# 0.0 A release compiles its own Rust binaries. The artifact cache serves
# developer and validation builds, so the combination is refused before any work.
if ($RequireEngineBinaries -and -not [string]::IsNullOrWhiteSpace($RustArtifactCache)) {
    Fail-Build "-RustArtifactCache cannot be combined with -RequireEngineBinaries: a release build compiles its own Rust binaries."
}

function Invoke-DotNet([string[]]$arguments, [string]$failureMessage) {
    & dotnet @arguments
    if ($LASTEXITCODE -ne 0) {
        Fail-Build $failureMessage $LASTEXITCODE
    }
}

Write-Host "[build] Preparing build..." -ForegroundColor Cyan

# 0. Stop only processes launched from this checkout. Other checkouts and Hub
# profiles may be serving active tasks and must not be interrupted by a build.
Write-Host "   > Stopping running processes from this checkout..."
$rootPrefix = [IO.Path]::GetFullPath($root).TrimEnd('\') + '\'
Get-CimInstance Win32_Process |
    Where-Object {
        $_.Name -in @('GxMcp.Worker.exe', 'GxMcp.Gateway.exe') -and
        -not [string]::IsNullOrWhiteSpace($_.ExecutablePath) -and
        [IO.Path]::GetFullPath($_.ExecutablePath).StartsWith($rootPrefix, [StringComparison]::OrdinalIgnoreCase)
    } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }

# Verify prerequisites
$dotnetCommand = Get-Command dotnet -ErrorAction SilentlyContinue
if (-not $dotnetCommand) {
        Fail-Build ".NET SDK was not found in PATH. Install .NET 10 SDK before running build.ps1."
}

$dotnetVersion = dotnet --version
Write-Host "   > Found .NET SDK: $dotnetVersion" -ForegroundColor Gray

# 0.1 Restore Dependencies
Write-Host "   > Restoring Gateway dependencies..."
Invoke-DotNet @("restore", $gatewayProject) "Gateway restore failed."

Write-Host "   > Restoring Worker dependencies..."
Invoke-DotNet @("restore", $workerProject) "Worker restore failed."

# Resolve the catalog default separately from the SDK path used to compile.
# Explicit config and GX_PATH values may point at a developer's local SDK, but
# that machine-specific path must never be copied into the release artifact.
$artifactGxPath = Get-GxPrimaryInstallPath -Catalog $gxCatalog
$buildGxPath = $artifactGxPath
if (Test-Path (Join-Path $root "config.json")) {
    $configData = Get-Content (Join-Path $root "config.json") -Raw | ConvertFrom-Json
    if ($configData.GeneXus -and $configData.GeneXus.InstallationPath) {
        $buildGxPath = $configData.GeneXus.InstallationPath
    }
}
if (-not [string]::IsNullOrWhiteSpace($env:GX_PATH)) {
    # An explicit environment value is the build-time source of truth. This
    # keeps clean worktrees and CI jobs independent from a local config.json.
    $buildGxPath = $env:GX_PATH
}

if (-not (Test-Path $gatewayProject)) {
    Fail-Build "Gateway project file was not found at $gatewayProject."
}

if (-not (Test-Path $workerProject)) {
    Fail-Build "Worker project file was not found at $workerProject."
}

if (-not (Test-Path $buildGxPath)) {
    Fail-Build "GeneXus installation path was not found: $buildGxPath."
}

if (-not (Test-Path (Join-Path $buildGxPath "Definitions"))) {
    Fail-Build "GeneXus Definitions folder was not found under $buildGxPath."
}

# Also stop dotnet processes running this checkout's Gateway DLL.
Get-CimInstance Win32_Process -Filter "Name = 'dotnet.exe'" |
    Where-Object {
        -not [string]::IsNullOrWhiteSpace($_.CommandLine) -and
        $_.CommandLine -like "*GxMcp.Gateway.dll*" -and
        $_.CommandLine.IndexOf($root, [StringComparison]::OrdinalIgnoreCase) -ge 0
    } |
    ForEach-Object {
        Write-Host "     - Stopping dotnet process ($($_.ProcessId))..."
        Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
    }

Start-Sleep -Seconds 1

$ErrorActionPreference = "Stop"

# 1. Clean Publish Directory
# Read the previous Engine section first: the clean step below deletes the file the
# direct-exe launcher and start_mcp.bat resolve their Engine settings from.
$previousEngineSection = Read-PublishEngineSection -ConfigPath (Join-Path $publishDir "config.json")
if (Test-Path $publishDir) {
    Write-Host "   > Cleaning publish directory..."
    Get-ChildItem -Path "$publishDir\*" | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
} else {
    New-Item -Path $publishDir -ItemType Directory | Out-Null
}

Write-Host "[build] Building solutions..." -ForegroundColor Cyan

$versionArguments = @()
if (-not [string]::IsNullOrWhiteSpace($Version)) {
    $numericVersion = ([regex]::Match($Version, '^\d+\.\d+\.\d+')).Value
    $versionArguments = @(
        "-p:Version=$Version",
        "-p:InformationalVersion=$Version",
        "-p:AssemblyVersion=$numericVersion.0",
        "-p:FileVersion=$numericVersion.0"
    )
    Write-Host "   > Stamping build version: $Version" -ForegroundColor Gray
}

# 2. Build Gateway (.NET 10)
Write-Host "   > Building Gateway (Release)..."
$tempGw = Join-Path ([IO.Path]::GetTempPath()) ("gxmcp_gw_publish_" + [guid]::NewGuid().ToString("N"))
try {
    Invoke-DotNet (@("publish", $gatewayProject, "-c", "Release", "--nologo", "-o", $tempGw) + $versionArguments) "Gateway publish failed."
    if (Test-Path $tempGw) {
        Copy-Item "$tempGw\*" "$publishDir" -Force -Recurse
    }
} finally {
    if (Test-Path $tempGw) {
        Remove-Item $tempGw -Recurse -Force -ErrorAction SilentlyContinue
    }
}

Write-Host "   > Building Gateway (Debug)..."
Invoke-DotNet (@("build", $gatewayProject, "-c", "Debug", "--nologo") + $versionArguments) "Gateway debug build failed."

# `dotnet publish -o <temp>` does not produce the non-RID build output, so
# src\GxMcp.Gateway\bin\Release\net10.0-windows\GxMcp.Gateway.exe would keep whatever
# an earlier `dotnet build`/`dotnet test` left there. The release preflight
# certificate proves the published Gateway is the same build the test lanes ran
# by comparing those two files byte-for-byte, and the SDK stamps the commit into
# the assembly, so a stale copy silently breaks the fingerprint after any commit.
# Build Release here with the same version arguments as the publish above so the
# two are the same deterministic compilation.
Write-Host "   > Building Gateway (Release, fingerprint source)..."
Invoke-DotNet (@("build", $gatewayProject, "-c", "Release", "--nologo") + $versionArguments) "Gateway release build failed."

# 3. Build Worker (.NET Framework 4.8)
$sdkManifestArguments = @()
if (-not [string]::IsNullOrWhiteSpace($env:GxMcpSdkManifest)) {
    $selectedSdkManifest = (Resolve-Path -LiteralPath $env:GxMcpSdkManifest).Path
    $sdkManifestArguments += "-p:GxMcpSdkManifest=$selectedSdkManifest"
}
Write-Host "   > Building Worker (Release)..."
# The solution maps Release|Any CPU to Release|x86 for the Worker, so every test
# lane and the release process-smoke lane exercise an x86-platform build. Building
# the project directly defaults to AnyCPU, which produces different bytes: the
# release preflight then refuses to bind the process-smoke binaries to publish
# ("Process smoke binaries could not be bound to the current publish artifacts"),
# and before that guard existed the shipped Worker was not bit-identical to the
# tested one. Build with the same platform the solution uses so publish/ contains
# exactly the binary the tests ran.
Invoke-DotNet (@("build", $workerProject, "-c", "Release", "--nologo", "-p:Platform=x86", "-p:GX_PATH=$buildGxPath") + $versionArguments + $sdkManifestArguments) "Worker build failed."

Write-Host "   > Building Worker (Debug)..."
Invoke-DotNet (@("build", $workerProject, "-c", "Debug", "--nologo", "-p:GX_PATH=$buildGxPath") + $versionArguments + $sdkManifestArguments) "Worker debug build failed."

# 4. Copy Worker Binaries to Publish
$workerPublishDir = Join-Path $publishDir "worker"
if (-not (Test-Path $workerPublishDir)) {
    New-Item -Path $workerPublishDir -ItemType Directory | Out-Null
}

$workerBinRelease = Join-Path $root "src\GxMcp.Worker\bin\Release"
if (-not (Test-Path $workerBinRelease)) {
    $workerBinRelease = Join-Path $root "src\GxMcp.Worker\bin\x86\Release"
}

if (Test-Path $workerBinRelease) {
    Write-Host "   > Deploying Release Worker binaries to $workerPublishDir..."
    Get-ChildItem -Path "$workerBinRelease\*" -Recurse | Copy-Item -Destination "$workerPublishDir" -Recurse -Force
}

# 4.0.1 GeneXus X Evolution 3 Worker. Evolution 3 ships SDK assemblies 10.1.0.0 that
# the GeneXus 16-18 Worker cannot bind to, so the Gateway starts publish\worker-ev3
# for 10.3 KBs. It is compiled against an installed Evolution 3 SDK: GX_EV3_PATH, or
# the catalog's default install path. Without one the folder is left as it was and
# Evolution 3 KBs fail with GXMCP_EV3_WORKER_MISSING instead of starting.
$ev3GxPath = $env:GX_EV3_PATH
if ([string]::IsNullOrWhiteSpace($ev3GxPath)) {
    $ev3Entry = @(@($gxCatalog.supportedMajors) + @($gxCatalog.legacyMajors) | Where-Object { [string]$_.major -eq '10.3' }) | Select-Object -First 1
    if ($null -ne $ev3Entry) { $ev3GxPath = [string]$ev3Entry.defaultInstallPath }
}
if (-not [string]::IsNullOrWhiteSpace($ev3GxPath) -and (Test-Path (Join-Path $ev3GxPath 'Artech.Architecture.Common.dll'))) {
    $ev3PublishDir = Join-Path $publishDir "worker-ev3"
    Write-Host "   > Building Worker for GeneXus X Evolution 3 ($ev3GxPath) into $ev3PublishDir..."
    Invoke-DotNet (@("build", $workerProject, "-c", "Release", "--nologo", "-p:Platform=x86",
        "-p:GX_PATH=$ev3GxPath", "-p:GxMcpSdkProfile=evolution3",
        "-p:IntermediateOutputPath=obj\x86\Release-evolution3\", "-p:OutDir=$ev3PublishDir\") + $versionArguments) "Evolution 3 Worker build failed."
} else {
    Write-Host "   > Skipping the GeneXus X Evolution 3 Worker: no Evolution 3 SDK found (set GX_EV3_PATH)." -ForegroundColor Gray
}

# 4.1 GeneXus Definitions/ - NOT copied into the artifact.
# The Worker sets Directory.SetCurrentDirectory(buildGxPath) before calling any SDK
# methods, so the SDK resolves Definitions/ from the selected local GeneXus install
# (the same path it was loaded from). Shipping a copy would:
#   (a) add ~20 MB of GeneXus proprietary XML to the public npm tarball, and
#   (b) risk stale copies diverging from the user's actual GeneXus version.
# Every install of genexus-mcp already requires a local supported GeneXus install, so
# the SDK always finds the canonical Definitions/ at runtime without a copy here.
Write-Host "   > Skipping Definitions/ copy - resolved at runtime from GeneXus install dir ($buildGxPath)."

# 5. Write a SANITIZED neutral fallback config.json into the publish artifact.
#    This file is only a fallback for a bare manual run. It deliberately contains
#    no KB catalog or startup default; KB selection is an explicit session action.
Write-Host "   > Writing sanitized neutral fallback config.json to publish..."
$engineResolution = Resolve-PublishEngineSection -PreviousSection $previousEngineSection -Preserve:$PreserveEngineConfig
foreach ($engineWarning in $engineResolution.Warnings) {
    Write-Host "[build] WARNING: $engineWarning" -ForegroundColor Yellow
}
if ($null -ne $engineResolution.Section) {
    Write-Host "   > Preserving Engine section from the previous publish config.json ($(@($engineResolution.Section.Keys) -join ', '))" -ForegroundColor Gray
}
$defaultConfig = New-PublishConfigJson -ArtifactGxPath $artifactGxPath -EngineSection $engineResolution.Section
Set-Content "$publishDir\config.json" $defaultConfig

# 6. Generate start_mcp.bat
Write-Host "   > Generating start_mcp.bat..."
# IMPORTANT: use %~dp0-relative paths so the bat works from any install location.
# GX_CONFIG_PATH is set only when not already defined, so callers that pass their
# own KB-specific config (e.g. the MCP client launcher) are not overridden.
$batContent = @'
@echo off
setlocal

rem Resolve the directory containing this bat file (works at any install path).
set "BAT_DIR=%~dp0"
rem Remove trailing backslash so paths join cleanly.
if "%BAT_DIR:~-1%"=="\" set "BAT_DIR=%BAT_DIR:~0,-1%"

rem Only set GX_CONFIG_PATH when the caller hasn't provided one.
if not defined GX_CONFIG_PATH (
  set "GX_CONFIG_PATH=%BAT_DIR%\config.json"
)

set "GX_MCP_STDIO=true"

rem Launch the gateway exe that lives alongside this bat file.
set "GATEWAY_EXE=%BAT_DIR%\GxMcp.Gateway.exe"
if exist "%GATEWAY_EXE%" (
  "%GATEWAY_EXE%"
  exit /b %ERRORLEVEL%
)

rem Fallback: run the DLL via dotnet (dev layout where .exe is not present).
cd /d "%BAT_DIR%"
dotnet GxMcp.Gateway.dll
'@
Set-Content -Path "$publishDir\start_mcp.bat" -Value $batContent -Encoding Ascii

# 6.05 Build and bundle GxWire (Rust engine)
function Resolve-CargoExecutable {
    $cargoCmd = Get-Command cargo -ErrorAction SilentlyContinue
    if (-not $cargoCmd) { return $null }
    # A cargo that is not an executable file (a test double, an alias) is invoked by name.
    if ($cargoCmd.CommandType -ne 'Application') { return $cargoCmd.Name }
    $source = $cargoCmd.Source
    try {
        $item = Get-Item -LiteralPath $source -ErrorAction SilentlyContinue
        # On Windows, rustup's ~/.cargo/bin/cargo.exe is a 0-byte NTFS symlink to rustup.exe,
        # which can fail with "No application is associated" in some shells/sandboxes.
        if ($item -and ($item.Length -eq 0 -or ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint))) {
            $rustupCmd = Get-Command rustup -ErrorAction SilentlyContinue
            if ($rustupCmd) {
                $realCargo = (& $rustupCmd.Source which cargo 2>$null | Select-Object -First 1)
                if ($realCargo -and (Test-Path -LiteralPath $realCargo.Trim() -PathType Leaf)) {
                    # The real cargo.exe runs `rustc` from PATH (the rustup proxy), which can pick
                    # another toolchain than this cargo and fail with E0514; pin the matching rustc.
                    $realRustc = (& $rustupCmd.Source which rustc 2>$null | Select-Object -First 1)
                    if ($realRustc -and (Test-Path -LiteralPath $realRustc.Trim() -PathType Leaf)) {
                        $env:RUSTC = $realRustc.Trim()
                    }
                    return $realCargo.Trim()
                }
            }
        }
    } catch { }
    return $source
}

# cargo build --release in the current directory. E0514 means the shared build
# directory holds crates from another rustc (after a toolchain update); cargo does
# not rebuild them by itself, so clean the release profile and try once more.
function Invoke-CargoReleaseBuild {
    param([Parameter(Mandatory = $true)][string]$Cargo)
    & $Cargo build --release 2>&1 | Tee-Object -Variable cargoLog | Out-Host
    if ($LASTEXITCODE -ne 0 -and ($cargoLog | Out-String) -match 'error\[E0514\]') {
        Write-Host "   > Rust build cache was compiled by another rustc (E0514); running cargo clean --release and retrying..." -ForegroundColor Yellow
        & $Cargo clean --release
        & $Cargo build --release
    }
}

$cargoExe = Resolve-CargoExecutable
$gxwireDir = Join-Path $root "src\gxwire"
if (Test-Path (Join-Path $gxwireDir "Cargo.toml")) {
    if ($cargoExe) {
        $gxwireCache = Get-RustArtifactCacheEntry -CacheRoot $RustArtifactCache -RepositoryRoot $root -CrateRelativePath "src/gxwire" -BinaryName "gxwire.exe"
        if ($gxwireCache.Reason) {
            Write-Host "   > Rust artifact cache not used for gxwire.exe: $($gxwireCache.Reason)." -ForegroundColor Yellow
        }
        if (Restore-RustArtifact -Entry $gxwireCache -Destination "$publishDir\gxwire.exe") {
            Write-Host "   > Reused gxwire.exe from the Rust artifact cache (key $($gxwireCache.Key.Substring(0, 12)))." -ForegroundColor Green
        } else {
            Write-Host "   > Building GxWire (Rust release)..."
            Push-Location $gxwireDir
            try {
                Invoke-CargoReleaseBuild -Cargo $cargoExe
                if ($LASTEXITCODE -eq 0 -and (Test-Path "target\release\gxwire.exe")) {
                    Copy-Item "target\release\gxwire.exe" -Destination "$publishDir\gxwire.exe" -Force
                    Write-Host "   > Deployed gxwire.exe to publish." -ForegroundColor Green
                    if (Save-RustArtifact -Entry $gxwireCache -Source (Join-Path $gxwireDir "target\release\gxwire.exe")) {
                        Write-Host "   > Stored gxwire.exe in the Rust artifact cache (key $($gxwireCache.Key.Substring(0, 12)))." -ForegroundColor Gray
                    }
                } else {
                    Write-Host "   > Warning: GxWire build failed with exit code $LASTEXITCODE" -ForegroundColor Yellow
                }
            } finally {
                Pop-Location
            }
        }
    }
}

# 6.06 Build and bundle gx-engine (Rust engine)
$gxEngineDir = Join-Path $root "src\gx-engine"
if (Test-Path (Join-Path $gxEngineDir "Cargo.toml")) {
    if ($cargoExe) {
        $gxEngineCache = Get-RustArtifactCacheEntry -CacheRoot $RustArtifactCache -RepositoryRoot $root -CrateRelativePath "src/gx-engine" -BinaryName "gx-engine.exe"
        if ($gxEngineCache.Reason) {
            Write-Host "   > Rust artifact cache not used for gx-engine.exe: $($gxEngineCache.Reason)." -ForegroundColor Yellow
        }
        if (Restore-RustArtifact -Entry $gxEngineCache -Destination "$publishDir\gx-engine.exe") {
            Write-Host "   > Reused gx-engine.exe from the Rust artifact cache (key $($gxEngineCache.Key.Substring(0, 12)))." -ForegroundColor Green
        } else {
            Write-Host "   > Building gx-engine (Rust release)..."
            Push-Location $gxEngineDir
            try {
                Invoke-CargoReleaseBuild -Cargo $cargoExe
                if ($LASTEXITCODE -eq 0 -and (Test-Path "target\release\gx-engine.exe")) {
                    Copy-Item "target\release\gx-engine.exe" -Destination "$publishDir\gx-engine.exe" -Force
                    Write-Host "   > Deployed gx-engine.exe to publish." -ForegroundColor Green
                    if (Save-RustArtifact -Entry $gxEngineCache -Source (Join-Path $gxEngineDir "target\release\gx-engine.exe")) {
                        Write-Host "   > Stored gx-engine.exe in the Rust artifact cache (key $($gxEngineCache.Key.Substring(0, 12)))." -ForegroundColor Gray
                    }
                } else {
                    Write-Host "   > Warning: gx-engine build failed with exit code $LASTEXITCODE" -ForegroundColor Yellow
                }
            } finally {
                Pop-Location
            }
        }
    }
}

# 6.07 Release builds must ship the default backend (Engine.Backend = gxengine)
# and the wire tool. publish\ was emptied at the start, so presence means this
# build produced them (-RustArtifactCache, which can restore them, is refused
# for a release build in step 0.0).
if ($RequireEngineBinaries) {
    foreach ($engineBinary in @('gx-engine.exe', 'gxwire.exe')) {
        if (-not (Test-Path -LiteralPath (Join-Path $publishDir $engineBinary) -PathType Leaf)) {
            Fail-Build "$engineBinary was not produced (cargo missing or the Rust build failed); a release build requires it."
        }
    }
} else {
    foreach ($engineBinary in @('gx-engine.exe', 'gxwire.exe')) {
        if (-not (Test-Path -LiteralPath (Join-Path $publishDir $engineBinary) -PathType Leaf)) {
            Write-Host "   > Warning: $engineBinary was not produced; this build is not releasable (use -RequireEngineBinaries for releases)." -ForegroundColor Yellow
        }
    }
}

# 6.1 Slim the publish output: drop debug symbols (.pdb - not shipped) and any
# transient runtime logs/cache a dev run may have written into the dir.
Get-ChildItem -Path $publishDir -Recurse -Include *.pdb,*.log,*.prev.log,*panic*.log -ErrorAction SilentlyContinue |
    Remove-Item -Force -ErrorAction SilentlyContinue
if (Test-Path "$publishDir\worker\cache") {
    Remove-Item "$publishDir\worker\cache" -Recurse -Force -ErrorAction SilentlyContinue
}
if (Test-Path "$publishDir\worker\search_index.json") {
    Remove-Item "$publishDir\worker\search_index.json" -Force -ErrorAction SilentlyContinue
}
if (Test-Path "$publishDir\worker\DataTracing.log") {
    Remove-Item "$publishDir\worker\DataTracing.log" -Force -ErrorAction SilentlyContinue
}

# 6.2 Generate a self-describing release manifest from the exact files that
# will be shipped. The installer and CI validate these hashes before a v3
# archive can replace an existing installation.
Write-Host "   > Writing release manifest..."
$manifestScript = Join-Path $root "scripts\write-release-manifest.ps1"
$manifestVersion = if (-not [string]::IsNullOrWhiteSpace($Version)) { $Version } else { '2.57.0' }
$manifestCsproj = Get-Content -LiteralPath $gatewayProject -Raw
if ([string]::IsNullOrWhiteSpace($Version) -and $manifestCsproj -match '<Version>([^<]+)</Version>') {
    $manifestVersion = $Matches[1]
}
$manifestArguments = @{ RequireEngine = [bool]$RequireEngineBinaries }
& pwsh -NoProfile -File $manifestScript `
    -PublishDirectory $publishDir `
    -Version $manifestVersion `
    -SourceRoot $root @manifestArguments | Out-Null
if ($LASTEXITCODE -ne 0) {
    Fail-Build "Release manifest generation failed."
}

Write-Host "`n[build] Build complete." -ForegroundColor Green
Write-Host "   - Output: $publishDir"
Write-Host "   - Worker: $publishDir\worker\GxMcp.Worker.exe"
Write-Host "   - Gateway: $publishDir\GxMcp.Gateway.exe"
if (Test-Path "$publishDir\gx-engine.exe") {
    Write-Host "   - Engine: $publishDir\gx-engine.exe"
}

# 7. Deploy to Extension Backend (for live development)
$extBackendDir = Join-Path $root "src\nexus-ide\backend"
Write-Host "`n[build] Deploying to extension backend: $extBackendDir" -ForegroundColor Cyan
if (-not (Test-Path $extBackendDir)) {
    New-Item -Path $extBackendDir -ItemType Directory | Out-Null
}
Copy-Item "$publishDir\*" -Destination "$extBackendDir" -Recurse -Force
