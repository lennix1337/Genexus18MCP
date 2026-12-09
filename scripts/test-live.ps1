[CmdletBinding()]
param(
    [string]$KbPath,

    [string]$FixtureManifest,

    [string]$GxPath,

    [switch]$GatewayOnly,

    [ValidateSet('default', 'sdk', 'auto', 'gxengine')]
    [string]$EngineBackend = 'default',

    [switch]$RequireEngineServed,

    [switch]$RunBenchmark,

    [string]$BenchmarkBaseline,

    [string]$BenchmarkOut,

    [ValidateRange(1024, 65535)]
    [int]$HttpPort,

    [switch]$SkipBuild,

    [switch]$RequireBuildAll,

    [ValidateRange(30, 7200)]
    [int]$BuildAllTimeoutSeconds = 2400,

    [ValidateRange(1, 100)]
    [int]$Iterations = 12,

    [ValidateRange(5, 7200)]
    [int]$RpcTimeoutSeconds = 240,

    [string]$TestFilter = 'Category=LiveE2E&FullyQualifiedName!~TeamDevelopment'
)

$ErrorActionPreference = 'Stop'
if ($PSVersionTable.PSVersion.Major -lt 7) {
    throw "PowerShell 7+ is required for the live harness. Run with 'pwsh', not Windows PowerShell 5.1."
}
$root = Split-Path -Parent $PSScriptRoot
. (Join-Path $root 'scripts\gx-version-catalog.ps1')
. (Join-Path $root 'scripts\live-fixture.ps1')
. (Join-Path $root 'scripts\live-harness.ps1')
$gxCatalog = Get-GxVersionCatalog -Root $root

function New-LiveGatewayConfig {
    param(
        [string]$GxPath,
        [string]$WorkerExecutable,
        [int]$HttpPort,
        [ValidateSet('default', 'sdk', 'auto', 'gxengine')]
        [string]$EngineBackend = 'default'
    )
    $config = [ordered]@{
        GeneXus = @{ InstallationPath = $GxPath; WorkerExecutable = $WorkerExecutable }
        Server = @{ HttpPort = $HttpPort; McpStdio = $true; BindAddress = '127.0.0.1' }
        # The harness opens its explicit KB; declaring another alias would make
        # strict session resolution ambiguous.
        Environment = @{ ResolutionPolicy = 'strict' }
    }
    if ($EngineBackend -ne 'default') {
        $config.Engine = @{ Backend = $EngineBackend }
    }
    return $config
}

function Get-LiveBackendEvidence {
    param([string]$GatewayLogPath, [string]$Backend, [switch]$RequireEngineServed)
    if (-not (Test-Path -LiteralPath $GatewayLogPath -PathType Leaf)) {
        throw 'Isolated Gateway log is missing; backend execution is not verified.'
    }
    $lines = @(Get-Content -LiteralPath $GatewayLogPath)
    $nativeCalls = @($lines | Where-Object { $_ -match '\[Engine\].*served by gx-engine' }).Count
    $sdkDeferrals = @($lines | Where-Object { $_ -match '\[Engine\].*deferred to the SDK' }).Count
    if ($RequireEngineServed -and $nativeCalls -eq 0) {
        throw 'No gx-engine-served operation was observed; SDK fallback cannot satisfy a native execution gate.'
    }
    return [ordered]@{
        schemaVersion = 1
        requestedPolicy = $Backend
        nativeCalls = $nativeCalls
        sdkDeferrals = $sdkDeferrals
        nativeObserved = $nativeCalls -gt 0
    }
}

function Show-LiveSummary {
    $summaryPath = $env:GXMCP_LIVE_SUMMARY_PATH
    if ([string]::IsNullOrWhiteSpace($summaryPath) -or -not (Test-Path -LiteralPath $summaryPath -PathType Leaf)) {
        return
    }
    Write-Host "Live summary: $summaryPath" -ForegroundColor DarkGray
    Get-Content -LiteralPath $summaryPath | ForEach-Object { Write-Host "  $_" }
}

function Fail-Live([string]$Message, [int]$ExitCode = 1, [string]$Status = 'unavailable') {
    Show-LiveSummary
    [Console]::Error.WriteLine("live=$Status; Live gate failed: $Message")
    exit $ExitCode
}

function Get-LiveKbOpenFailure {
    param([string]$GatewayLogPath)
    # A KB that cannot be opened by the selected SDK/fixture is an environment
    # limitation, not a product-code failure. Detect it from the harness summary
    # and the gateway log so such runs are reported as `unavailable` (exit 2)
    # instead of being misclassified as a failing gate (exit 1).
    $summaryPath = $env:GXMCP_LIVE_SUMMARY_PATH
    if (-not [string]::IsNullOrWhiteSpace($summaryPath) -and (Test-Path -LiteralPath $summaryPath -PathType Leaf)) {
        try {
            $summary = Get-Content -LiteralPath $summaryPath -Raw | ConvertFrom-Json
            # Explicit KB operations need no session selection. An omitted
            # selectionState is not a failed open; require readiness separately.
            $selectionState = [string]$summary.selectionState
            if ($summary.initialized -ne $true -or $summary.phase -ne 'ready' -or
                [string]::IsNullOrWhiteSpace([string]$summary.kbAlias) -or
                (-not [string]::IsNullOrWhiteSpace($selectionState) -and $selectionState -ne 'valid')) {
                return $true
            }
        } catch {
            # fall through to the log-based check
        }
    }
    if (-not [string]::IsNullOrWhiteSpace($GatewayLogPath) -and (Test-Path -LiteralPath $GatewayLogPath -PathType Leaf)) {
        if (Select-String -LiteralPath $GatewayLogPath -Pattern 'NoKb|KB-OPEN-FAIL|AUTO-OPEN-GIVEUP|ERROR opening KB' -Quiet) {
            return $true
        }
    }
    return $false
}

function Assert-LiveSummaryHealthy {
    $summaryPath = $env:GXMCP_LIVE_SUMMARY_PATH
    if ([string]::IsNullOrWhiteSpace($summaryPath) -or -not (Test-Path -LiteralPath $summaryPath -PathType Leaf)) {
        Fail-Live 'Live harness did not produce its required structured summary.' 2
    }

    try {
        $summary = Get-Content -LiteralPath $summaryPath -Raw | ConvertFrom-Json
    } catch {
        Fail-Live "Live harness summary is not valid JSON: $($_.Exception.Message)" 2
    }

    if ($null -eq $summary.errorCount) {
        Fail-Live 'Live harness did not report a diagnostic error count; the gate is unavailable.' 2
    }
    $errorCount = 0
    try { $errorCount = [int]$summary.errorCount } catch {
        Fail-Live 'Live harness diagnostic error count is invalid; the gate is unavailable.' 2
    }
    if ($errorCount -ne 0) {
        Fail-Live "Live diagnostics recorded $errorCount actual Worker/Gateway error line(s); the gate is unavailable rather than passed." 2
    }
    $logPath = [string]($summary.gatewayLogPath)
    if ([string]::IsNullOrWhiteSpace($logPath) -or -not (Test-Path -LiteralPath $logPath -PathType Leaf)) {
        Fail-Live 'Live harness did not retain its required diagnostic log; the gate is unavailable.' 2
    }
    $openFailure = Get-LiveKbOpenFailure -GatewayLogPath $logPath
    if ($openFailure) {
        Fail-Live 'Live harness could not open the explicit KB; the gate is unavailable rather than passed.' 2
    }
    if ($summary.processExited -ne $true) {
        Fail-Live 'Live harness did not confirm Gateway/Worker process exit.' 2
    }
    if ($summary.cleanup -ne 'passed') {
        Fail-Live "Live harness cleanup was '$($summary.cleanup)', not 'passed'." 2
    }
}

function Write-LiveProgress {
    param([Parameter(Mandatory = $true)][string]$Message)
    Write-Host ("[{0}] {1}" -f (Get-Date -Format 'HH:mm:ss'), $Message) -ForegroundColor DarkCyan
}

# Binds the port the way LiveGatewayHarness.CanBindPort does: a port with no listener can still be unusable
# (a Windows excluded port range, or a socket holding it bound).
function Test-HttpPortBindable([int]$Port) {
    $listener = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, $Port)
    try { $listener.Start(); return $true }
    catch { return $false }
    finally { $listener.Stop() }
}

function Get-FreeHttpPort([scriptblock]$IsBindable = { param($Port) Test-HttpPortBindable $Port }) {
    foreach ($candidate in 55100..55199) {
        if (& $IsBindable $candidate) {
            return $candidate
        }
    }
    return $null
}

function Get-OwnedDescendants([int]$ParentId, [datetime]$ParentStarted, [object[]]$Snapshot) {
    foreach ($child in $Snapshot) {
        if ($child.ParentProcessId -eq $ParentId -and $child.ProcessId -ne $ParentId -and $child.CreationDate -ge $ParentStarted) {
            Get-OwnedDescendants ([int]$child.ProcessId) ([datetime]$child.CreationDate) $Snapshot
            $child
        }
    }
}

function Stop-BenchmarkGateway([System.Diagnostics.Process]$Process) {
    if ($null -eq $Process) { return }
    try {
        # Snapshot before stopping the parent; directory/name matching is not ownership.
        $descendants = @(Get-OwnedDescendants $Process.Id $Process.StartTime @(Get-CimInstance Win32_Process))
        foreach ($child in $descendants) {
            $current = Get-CimInstance Win32_Process -Filter "ProcessId = $($child.ProcessId)"
            if ($null -ne $current -and $current.CreationDate -eq $child.CreationDate) {
                Stop-Process -Id $child.ProcessId -Force -ErrorAction SilentlyContinue
            }
        }
        if (-not $Process.HasExited) {
            $Process.Kill()
            $Process.WaitForExit(5000)
        }
    }
    catch { Write-Warning "Owned benchmark process cleanup failed: $($_.Exception.Message)" }
    finally {
        $Process.Dispose()
    }
}

if ([string]::IsNullOrWhiteSpace($KbPath)) {
    $KbPath = if (-not [string]::IsNullOrWhiteSpace($env:GXMCP_TEST_KB)) {
        $env:GXMCP_TEST_KB
    } else {
        Fail-Live 'Explicit -KbPath or GXMCP_TEST_KB is required; no implicit KB is safe.'
    }
}
if (-not (Test-Path -LiteralPath $KbPath -PathType Container)) {
    Fail-Live "KB directory not found: $KbPath"
}
$KbPath = (Resolve-Path -LiteralPath $KbPath).Path
if ([string]::IsNullOrWhiteSpace($FixtureManifest)) { $FixtureManifest = $env:GXMCP_TEST_FIXTURE }
if (-not [string]::IsNullOrWhiteSpace($FixtureManifest)) {
    if (-not (Test-Path -LiteralPath $FixtureManifest -PathType Leaf)) {
        Fail-Live "Fixture manifest not found: $FixtureManifest"
    }
    try {
        $fixture = Get-Content -LiteralPath $FixtureManifest -Raw | ConvertFrom-Json
        Assert-LiveFixture $fixture $KbPath
    } catch { Fail-Live $_.Exception.Message 1 'failed' }
} else {
    # An explicit KB path is sufficient for live operation. A manifest is
    # optional benchmark metadata only.
    $fixture = [pscustomobject]@{
        fixtureId = 'explicit-kb-readonly'
        fixtureRevision = 'local-working-copy'
        generator = 'installed-sdk'
    }
}
if ([string]::IsNullOrWhiteSpace($GxPath)) {
    $GxPath = if (-not [string]::IsNullOrWhiteSpace($env:GX_PATH)) {
        $env:GX_PATH
    } else {
        Get-GxPrimaryInstallPath -Catalog $gxCatalog
    }
}
$nativeSdkPresent = Test-Path -LiteralPath (Join-Path $GxPath 'Artech.Architecture.Common.dll') -PathType Leaf
$classicExecutable = @('gxw32.exe', 'gx.exe', 'gxdl32.dll') |
    Where-Object { Test-Path -LiteralPath (Join-Path $GxPath $_) -PathType Leaf } |
    Select-Object -First 1
$legacyGxPath = -not $nativeSdkPresent -and -not [string]::IsNullOrWhiteSpace([string]$classicExecutable)
if (-not $nativeSdkPresent -and -not $legacyGxPath) {
    Fail-Live "GeneXus SDK or classic installation anchor not found under '$GxPath'. Set -GxPath or GX_PATH."
}
if ($legacyGxPath -and -not $SkipBuild) {
    Fail-Live "Legacy GXPublic live runs require -SkipBuild after publishing the Worker with a native SDK. The legacy installation is a runtime provider, not a compilable Worker SDK."
}

$savedEnvironment = @{}
$engineEnvironmentKeys = @('GXMCP_ENGINE_BACKEND', 'GXMCP_ENGINE_FALLBACK', 'GXMCP_ENGINE_EXE', 'GXMCP_ENGINE_TIMEOUT_SECONDS')
foreach ($key in (@('GXMCP_TEST_KB', 'GX_PATH', 'GX_PROGRAM_DIR', 'GX_MCP_PORT', 'GX_MCP_STDIO', 'GX_CONFIG_PATH', 'GXMCP_LOG_DIR', 'GXMCP_LIVE_GATEWAY_EXE', 'GXMCP_LIVE_RPC_TIMEOUT_MS', 'GXMCP_LIVE_SUMMARY_PATH') + $engineEnvironmentKeys)) {
    $savedEnvironment[$key] = [Environment]::GetEnvironmentVariable($key)
}
try {
foreach ($key in $engineEnvironmentKeys) { [Environment]::SetEnvironmentVariable($key, $null) }
$env:GXMCP_TEST_KB = $KbPath
$env:GX_PATH = $GxPath
$env:GX_PROGRAM_DIR = $GxPath
if ($HttpPort -le 0) {
    $HttpPort = Get-FreeHttpPort
    if ($null -eq $HttpPort) {
        Fail-Live 'No bindable isolated HTTP port was found in 55100..55199 (netsh int ipv4 show excludedportrange protocol=tcp).' 2
    }
}
if (-not (Test-HttpPortBindable $HttpPort)) {
    Fail-Live "Selected port $HttpPort is already in use or reserved (netsh int ipv4 show excludedportrange protocol=tcp)."
}
$env:GX_MCP_PORT = $HttpPort.ToString()
$env:GX_MCP_STDIO = 'true'

Write-LiveProgress "Fixture validated: $KbPath"
Write-Host "Live KB: $KbPath" -ForegroundColor Cyan
Write-Host "GeneXus installation: $GxPath" -ForegroundColor Cyan
if ($legacyGxPath) {
    Write-Host "Legacy GXPublic runtime anchor: $classicExecutable (published artifact required)" -ForegroundColor Yellow
}
Write-Host "Isolated HTTP port: $HttpPort" -ForegroundColor Cyan

if (-not $SkipBuild) {
    Write-LiveProgress "Build phase starting"
    Write-Host "`n>>> Building current Gateway/Worker artifact" -ForegroundColor Cyan
    & pwsh -NoProfile -File (Join-Path $root 'build.ps1')
    if ($LASTEXITCODE -ne 0) {
        Fail-Live "Current artifact build failed with exit code $LASTEXITCODE." 1 'failed'
    }
}

$gatewayExe = Join-Path $root 'publish\GxMcp.Gateway.exe'
$sourceSchema = Join-Path $root 'src\GxMcp.Gateway\tool_definitions.json'
$publishedSchema = Join-Path $root 'publish\tool_definitions.json'
if (-not (Test-Path -LiteralPath $gatewayExe -PathType Leaf)) {
    Fail-Live "Published Gateway not found at '$gatewayExe'." 1 'failed'
}
if (-not (Test-Path -LiteralPath $publishedSchema -PathType Leaf)) {
    Fail-Live "Published tool schema not found at '$publishedSchema'." 1 'failed'
}
if ((Get-FileHash -LiteralPath $sourceSchema -Algorithm SHA256).Hash -ne
    (Get-FileHash -LiteralPath $publishedSchema -Algorithm SHA256).Hash) {
    Fail-Live "Published tool schema is stale. Run without -SkipBuild to rebuild the current artifact." 1 'failed'
}

$versionMatch = Select-String -LiteralPath (Join-Path $root 'src\GxMcp.Gateway\GxMcp.Gateway.csproj') -Pattern '<Version>([^<]+)</Version>'
$sourceVersion = if ($versionMatch) { $versionMatch.Matches[0].Groups[1].Value } else { $null }
$publishedVersion = [System.Reflection.AssemblyName]::GetAssemblyName($gatewayExe.Replace('.exe', '.dll')).Version.ToString(3)
if (-not [string]::IsNullOrWhiteSpace($sourceVersion) -and $sourceVersion -ne $publishedVersion) {
    Fail-Live "Published Gateway version $publishedVersion does not match source version $sourceVersion. Run without -SkipBuild." 1 'failed'
}

$gatewayProject = Join-Path $root 'src\GxMcp.Gateway.Tests\GxMcp.Gateway.Tests.csproj'
$missingTestAssemblies = @(Get-LiveMissingTestAssemblies -Root $root -GatewayOnly:$GatewayOnly)
if ($missingTestAssemblies.Count -gt 0) {
    Fail-Live ("The live gates run compiled tests (--no-build) and some are missing. " + ($missingTestAssemblies -join ' | ')) 1 'failed'
}
# Never inherit a user's default KB or let tests persist selection to their config.
$runDirectory = Join-Path $root ('scratchpad\live-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $runDirectory -Force | Out-Null
$gatewayLogDirectory = Join-Path $runDirectory 'gateway-log'
New-Item -ItemType Directory -Path $gatewayLogDirectory -Force | Out-Null
$gatewayLogPath = Join-Path $gatewayLogDirectory 'gateway_debug.log'
if (Test-Path -LiteralPath $gatewayLogPath) {
    Remove-Item -LiteralPath $gatewayLogPath -Force
}
$env:GXMCP_LOG_DIR = $gatewayLogDirectory
$env:GXMCP_LIVE_GATEWAY_EXE = $gatewayExe
$env:GXMCP_LIVE_RPC_TIMEOUT_MS = ($RpcTimeoutSeconds * 1000).ToString()
$env:GX_CONFIG_PATH = Join-Path $runDirectory 'config.json'
$env:GXMCP_LIVE_SUMMARY_PATH = Join-Path $runDirectory 'live-summary.json'
$liveFixtureAlias = 'live-fixture'
New-LiveGatewayConfig -GxPath $GxPath -WorkerExecutable (Join-Path $root 'publish\worker\GxMcp.Worker.exe') `
    -HttpPort $HttpPort -EngineBackend $EngineBackend |
    ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $env:GX_CONFIG_PATH -Encoding utf8
Write-Host "Engine backend under test: $EngineBackend" -ForegroundColor Cyan
Write-LiveProgress "Gateway live smoke starting; filter=$TestFilter; RPC timeout=${RpcTimeoutSeconds}s"
Write-Host "`n>>> Gateway live smoke" -ForegroundColor Cyan
& dotnet test $gatewayProject -c Release --no-build --no-restore --nologo -v:minimal --filter $TestFilter
if ($LASTEXITCODE -ne 0) {
    if (Get-LiveKbOpenFailure -GatewayLogPath $gatewayLogPath) {
        Fail-Live "Gateway live smoke could not use the explicit KB under this SDK; the gate is unavailable rather than a product failure. Gateway log: $gatewayLogPath" 2
    }
    Fail-Live "Gateway live smoke failed with exit code $LASTEXITCODE. Gateway log: $gatewayLogPath" 1 'failed'
}
try {
    $backendEvidence = Get-LiveBackendEvidence -GatewayLogPath $gatewayLogPath -Backend $EngineBackend -RequireEngineServed:$RequireEngineServed
    $backendEvidence | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $runDirectory 'engine-evidence.json') -Encoding utf8
    Write-Host "Observed routing: native=$($backendEvidence.nativeCalls), SDK deferrals=$($backendEvidence.sdkDeferrals); policy=$EngineBackend"
    Assert-LiveGatewayMaster -LogPath $gatewayLogPath -RequireStdio
} catch {
    Fail-Live $_.Exception.Message 1 'failed'
}
Write-Host "Gateway master verified; log=$gatewayLogPath" -ForegroundColor Green

if ($RequireBuildAll) {
    Write-LiveProgress "Native Build All phase starting; timeout=${BuildAllTimeoutSeconds}s"
    $buildAllScript = Join-Path $root 'scripts\live-build-all.ps1'
    Write-Host "`n>>> Native Build All evidence gate" -ForegroundColor Cyan
    & pwsh -NoProfile -File $buildAllScript `
        -KbPath $KbPath `
        -GatewayExe $gatewayExe `
        -GxPath $GxPath `
        -TimeoutSeconds $BuildAllTimeoutSeconds
    $buildAllExit = $LASTEXITCODE
    if ($buildAllExit -eq 2) {
        Fail-Live 'Native Build All is unavailable in this fixture/environment (see the structured result above).' 2
    }
    if ($buildAllExit -ne 0) {
        Fail-Live "Native Build All evidence gate failed with exit code $buildAllExit." 1 'failed'
    }
    Write-Host 'Native Build All evidence gate passed.' -ForegroundColor Green
}

if (-not $GatewayOnly) {
    Write-LiveProgress "Worker SDK live check starting"
    $workerProject = Join-Path $root 'src\GxMcp.Worker.Tests\GxMcp.Worker.Tests.csproj'
    Write-Host "`n>>> Worker SDK live check" -ForegroundColor Cyan
    & dotnet test $workerProject -c Release -p:Platform=x86 --no-build --no-restore --nologo -v:minimal --filter 'FullyQualifiedName~InProcessBuildRunnerTests.TryResolveTypes_finds_GeneXus_tasks_when_SDK_installed'
    if ($LASTEXITCODE -ne 0) {
        Fail-Live "Worker SDK live check failed with exit code $LASTEXITCODE." 1 'failed'
    }
}

if ($RunBenchmark) {
    Write-LiveProgress "Benchmark phase starting; iterations=$Iterations"
    $benchmark = Join-Path $root 'scripts\bench-live-http.py'
    if (-not (Test-Path -LiteralPath $benchmark -PathType Leaf)) {
        Fail-Live "Benchmark harness not found at '$benchmark'."
    }
    if ([string]::IsNullOrWhiteSpace($BenchmarkOut)) {
        $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
        $BenchmarkOut = Join-Path $env:TEMP "gxmcp-live-benchmark-$stamp.json"
    }

    $benchmarkArgs = @(
        $benchmark,
        '--kb', $KbPath,
        '--alias', 'live-fixture',
        '--fixture-id', [string]$fixture.fixtureId,
        '--fixture-revision', [string]$fixture.fixtureRevision,
        '--generator', [string]$fixture.generator,
        '--iterations', $Iterations.ToString(),
        '--port', $HttpPort.ToString(),
        '--ops', 'whoami,kb_list,list_objects,query,search_source,inspect,read,lifecycle_status,pattern_diagnose',
        '--out', $BenchmarkOut,
        '--name', 'quality-gate'
    )
    if (-not [string]::IsNullOrWhiteSpace($BenchmarkBaseline)) {
        if (-not (Test-Path -LiteralPath $BenchmarkBaseline -PathType Leaf)) {
            Fail-Live "Benchmark baseline not found: $BenchmarkBaseline"
        }
        $benchmarkArgs += @('--compare', $BenchmarkBaseline, '--fail-on-regression')
    }

    Write-Host "`n>>> Live performance benchmark" -ForegroundColor Cyan
    $benchmarkGateway = $null
    try {
        $gatewayStart = [System.Diagnostics.ProcessStartInfo]::new()
        $gatewayStart.FileName = $gatewayExe
        $gatewayStart.WorkingDirectory = Split-Path -Parent $gatewayExe
        $gatewayStart.UseShellExecute = $false
        $gatewayStart.CreateNoWindow = $true
        $gatewayStart.EnvironmentVariables['GX_MCP_PORT'] = $HttpPort.ToString()
        $gatewayStart.EnvironmentVariables['GX_MCP_STDIO'] = 'false'
        $gatewayStart.EnvironmentVariables.Remove('GXMCP_TEST_KB')
        $gatewayStart.EnvironmentVariables['GX_PATH'] = $GxPath
        $gatewayStart.EnvironmentVariables['GX_PROGRAM_DIR'] = $GxPath
        $benchmarkLogDirectory = Join-Path $runDirectory 'benchmark-log'
        New-Item -ItemType Directory -Path $benchmarkLogDirectory -Force | Out-Null
        $gatewayStart.EnvironmentVariables['GXMCP_LOG_DIR'] = $benchmarkLogDirectory
        $benchmarkGateway = [System.Diagnostics.Process]::Start($gatewayStart)

        $ready = $false
        for ($attempt = 0; $attempt -lt 60; $attempt++) {
            if ($benchmarkGateway.HasExited) {
                Fail-Live "Benchmark Gateway exited before binding isolated port $HttpPort (exit code $($benchmarkGateway.ExitCode))."
            }
            $listener = Get-NetTCPConnection -LocalPort $HttpPort -State Listen -ErrorAction SilentlyContinue
            if ($listener -and @($listener | Where-Object OwningProcess -ne $benchmarkGateway.Id).Count) {
                Fail-Live 'Benchmark port was acquired by another process.'
            }
            if ($listener) {
                $ready = $true
                break
            }
            Start-Sleep -Milliseconds 500
        }
        if (-not $ready) {
            Fail-Live "Benchmark Gateway did not bind isolated port $HttpPort within 30 seconds."
        }

        & python @benchmarkArgs
        if ($LASTEXITCODE -ne 0) {
            Fail-Live "Live performance benchmark failed with exit code $LASTEXITCODE."
        }
    }
    finally {
        Stop-BenchmarkGateway $benchmarkGateway
    }
    Write-Host "Benchmark output: $BenchmarkOut" -ForegroundColor Green
}

Assert-LiveSummaryHealthy
Show-LiveSummary
Write-Host "`nLive gate completed." -ForegroundColor Green
} finally {
    Show-LiveSummary
    foreach ($key in $savedEnvironment.Keys) {
        [Environment]::SetEnvironmentVariable($key, $savedEnvironment[$key])
    }
}
