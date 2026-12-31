$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$ciScripts = Join-Path $root 'scripts/ci'
$ci = Get-Content -LiteralPath (Join-Path $root '.github/workflows/ci.yml') -Raw
$release = Get-Content -LiteralPath (Join-Path $root '.github/workflows/release.yml') -Raw

function Assert-Policy([bool]$Condition, [string]$Message) {
    if (-not $Condition) { throw "CI workflow policy failed: $Message" }
}

# ---- Static workflow policy -------------------------------------------------

function Get-JobNames([string]$Workflow) {
    $jobs = $Workflow.Substring($Workflow.IndexOf("`njobs:`n"))
    @([regex]::Matches($jobs, '(?m)^  ([A-Za-z0-9_-]+):\s*$') | ForEach-Object { $_.Groups[1].Value })
}

function Get-JobBlock([string]$Workflow, [string]$Job) {
    $match = [regex]::Match($Workflow, "(?ms)^  $([regex]::Escape($Job)):\s*\n(?<body>.*?)(?=^  [A-Za-z0-9_-]+:\s*$|\z)")
    if (-not $match.Success) { return $null }
    return $match.Groups['body'].Value
}

function Get-JobNeeds([string]$Workflow, [string]$Job) {
    $block = Get-JobBlock $Workflow $Job
    if ($null -eq $block) { return $null }
    $needs = [regex]::Match($block, '(?m)^    needs:\s*\[(?<list>[^\]]*)\]\s*$')
    if (-not $needs.Success) { return @() }
    @($needs.Groups['list'].Value -split ',' | ForEach-Object { $_.Trim() } | Where-Object { $_ })
}

# Every lane except the gate itself must gate `test`; a lane added or dropped without
# updating needs is the defect this catches (rust (gx-engine) was once left out).
function Test-GateDependencies([string]$Workflow) {
    $errors = @()
    $jobs = Get-JobNames $Workflow
    if ($jobs -notcontains 'test') { return @('job test is missing') }
    $needs = Get-JobNeeds $Workflow 'test'
    foreach ($job in ($jobs | Where-Object { $_ -ne 'test' })) {
        if ($needs -notcontains $job) { $errors += "test does not depend on $job" }
    }
    foreach ($need in $needs) {
        if ($jobs -notcontains $need) { $errors += "test depends on unknown job $need" }
    }
    $block = Get-JobBlock $Workflow 'test'
    if ($block -notmatch '(?m)^    if:\s*\$\{\{\s*!cancelled\(\)\s*\}\}\s*$') {
        $errors += 'test must run after a failed lane (if: !cancelled()); a skipped required check passes branch protection'
    }
    if ($block -notmatch 'assert-ci-gate\.ps1' -or $block -notmatch 'needs\.changes\.outputs\.sdk_evidence_required' -or $block -notmatch 'toJSON\(needs\)') {
        $errors += 'test must assert lane results and SDK evidence through assert-ci-gate.ps1'
    }
    return $errors
}

Assert-Policy (@(Test-GateDependencies $ci).Count -eq 0) ("gate dependencies: " + (@(Test-GateDependencies $ci) -join '; '))
foreach ($required in @('changes', 'dotnet', 'dotnet-release', 'toolchain', 'rust', 'rust-engine', 'rust-engine-tests', 'contracts', 'sdk-validation')) {
    Assert-Policy ((Get-JobNeeds $ci 'test') -contains $required) "test must depend on $required."
}

# Mutations: the checks above must be able to fail.
$withoutRustEngine = $ci -replace '(?m)^(    needs: \[[^\]]*?)\brust-engine, ', '$1'
Assert-Policy ($withoutRustEngine -ne $ci) 'mutation setup: rust-engine was not removed.'
Assert-Policy (@(Test-GateDependencies $withoutRustEngine) -contains 'test does not depend on rust-engine') 'missing rust-engine dependency was not detected.'
$wrongDependency = $ci -replace '(?m)^(    needs: \[[^\]]*?)\bcontracts\b', '$1contract'
Assert-Policy (@(Test-GateDependencies $wrongDependency) -contains 'test depends on unknown job contract') 'wrong dependency name was not detected.'
Assert-Policy (@(Test-GateDependencies $wrongDependency) -contains 'test does not depend on contracts') 'dropped contracts dependency was not detected.'
$noAlways = $ci -replace '(?m)^    if: \$\{\{ !cancelled\(\) \}\}\r?\n', ''
Assert-Policy (@(Test-GateDependencies $noAlways).Count -gt 0) 'missing !cancelled() on the gate was not detected.'
$withoutGate = $ci -replace 'assert-ci-gate\.ps1', 'removed.ps1'
Assert-Policy (@(Test-GateDependencies $withoutGate).Count -gt 0) 'removed SDK evidence assertion was not detected.'

# The standalone Hub is excluded from the main solution; the .NET release lane must
# compile it explicitly and exercise the write policy on every relevant change.
function Test-HubCiChecks([string]$Workflow) {
    $job = Get-JobBlock $Workflow 'dotnet-release'
    return $null -ne $job -and
        $job.Contains('dotnet build src/GxMcpHub/GxMcpHub.csproj') -and
        $job.Contains('GxMcpHub.exe --self-test-only') -and
        $job.Contains('src/GxMcpHub/scripts/call.policy.tests.ps1')
}
Assert-Policy (Test-HubCiChecks $ci) 'the dotnet-release lane must build and test optional GxMcpHub.'
$withoutHubBuild = $ci.Replace('dotnet build src/GxMcpHub/GxMcpHub.csproj', 'dotnet build src/GxMcpHub/Missing.csproj')
Assert-Policy (-not (Test-HubCiChecks $withoutHubBuild)) 'missing Hub build escaped the CI policy guard.'

# A pwsh step exits with the LAST native command's code, so a failing cargo command followed by a passing one
# leaves the step (and the lane) green. Every cargo command of a Rust lane therefore gets its own step, unless
# each one is followed by a $LASTEXITCODE check. The gxwire lane gates fmt and clippy like the gx-engine lane.
function Get-WorkflowSteps([string]$JobBlock) {
    $chunks = @([regex]::Split($JobBlock, '(?m)^      - (?=\w)') | Select-Object -Skip 1)
    foreach ($chunk in $chunks) {
        $lines = @($chunk -split '\r?\n')
        $name = [regex]::Match($chunk, '(?m)^name:\s*(.+?)\s*$').Groups[1].Value
        $run = @()
        for ($i = 0; $i -lt $lines.Count; $i++) {
            $start = [regex]::Match($lines[$i], '^ {8}run:\s*(?<value>.*?)\s*$')
            if (-not $start.Success) { continue }
            if ($start.Groups['value'].Value -eq '|') {
                for ($j = $i + 1; $j -lt $lines.Count -and ($lines[$j] -match '^ {10}' -or $lines[$j] -match '^\s*$'); $j++) { $run += $lines[$j].Trim() }
            } else {
                $run += $start.Groups['value'].Value
            }
            break
        }
        [pscustomobject]@{ Name = $name; Run = @($run | Where-Object { $_ }) }
    }
}

function Test-RustLanesFailClosed([string]$Workflow) {
    $errors = @()
    $crateCommands = @('^cargo fmt .*--check\b', '^cargo clippy .*--all-targets .*-- -D warnings\s*$', '^cargo test ')
    $requiredCommands = [ordered]@{
        'rust'            = $crateCommands
        'rust-engine'     = $crateCommands
        'rust-engine-tests' = @('^cargo nextest run .*--locked .*--profile ci ')
    }
    foreach ($job in $requiredCommands.Keys) {
        $block = Get-JobBlock $Workflow $job
        if ($null -eq $block) { $errors += "job $job is missing"; continue }
        $commands = @()
        foreach ($step in @(Get-WorkflowSteps $block)) {
            $cargo = @($step.Run | Where-Object { $_ -match '^cargo\s' })
            $checks = @($step.Run | Where-Object { $_ -match '\$LASTEXITCODE' })
            if ($cargo.Count -gt 1 -and $checks.Count -lt $cargo.Count) {
                $errors += "$job step '$($step.Name)' runs $($cargo.Count) cargo commands without a `$LASTEXITCODE check after each; a failing one is masked by the last"
            }
            $commands += $cargo
        }
        foreach ($pattern in $requiredCommands[$job]) {
            if (-not @($commands | Where-Object { $_ -match $pattern }).Count) { $errors += "$job does not run a cargo command matching $pattern" }
        }
        foreach ($command in @($commands | Where-Object { $_ -match '^cargo (clippy|test|build) ' -and $_ -notmatch '\s--locked\b' })) {
            $errors += "$job runs '$command' without --locked (Cargo.lock must not drift in CI)"
        }
    }
    return $errors
}

Assert-Policy (@(Test-RustLanesFailClosed $ci).Count -eq 0) ('Rust lanes: ' + (@(Test-RustLanesFailClosed $ci) -join '; '))

# cargo-audit comes from one composite action that pins the version and verifies its SHA-256; both Rust lanes must use it.
$cargoAuditActionPath = Join-Path $root '.github/actions/install-cargo-audit/action.yml'
Assert-Policy (Test-Path -LiteralPath $cargoAuditActionPath) 'the install-cargo-audit action is missing.'
$cargoAuditAction = Get-Content -LiteralPath $cargoAuditActionPath -Raw

function Test-CargoAuditInstall([string]$Workflow, [string]$Action) {
    $errors = @()
    foreach ($job in @('rust', 'rust-engine')) {
        $block = Get-JobBlock $Workflow $job
        if ($null -eq $block) { $errors += "job $job is missing"; continue }
        $steps = [regex]::Matches($block, '(?ms)^      - name: Install cargo-audit\r?\n(?<body>(?:        .*\r?\n?)*)')
        $good = @($steps | Where-Object { $_.Groups['body'].Value -match '(?m)^        uses: \./\.github/actions/install-cargo-audit\s*$' -and $_.Groups['body'].Value -notmatch '(?m)^        (if|continue-on-error):' })
        if ($good.Count -ne 1) { $errors += "$job does not run the install-cargo-audit action unconditionally" }
        $outside = ($block -replace '(?m)^\s*#.*$', '') -replace '(?m)^        uses: \./\.github/actions/install-cargo-audit\s*$', ''
        $outside = $outside -replace '(?m)^\s*-?\s*name: (Install|Audit) [^\r\n]*cargo-audit[^\r\n]*$', ''
        if ($outside -match 'cargo[ -]install[^\r\n]*cargo-audit|binstall[^\r\n]*cargo-audit|tool:[^\r\n]*cargo-audit|cargo-audit@') { $errors += "$job installs cargo-audit outside the pinned action" }
    }
    if ($Action -notmatch "(?m)^\s*\`$version = '\d+\.\d+\.\d+'") { $errors += 'the action does not pin a cargo-audit version' }
    if ($Action -notmatch "(?m)^\s*\`$sha256 = '[0-9a-f]{64}'") { $errors += 'the action does not pin a SHA-256' }
    if ($Action -notmatch '(?m)^\s*if \(\(Get-FileHash -Algorithm SHA256 \$zip\)\.Hash\.ToLowerInvariant\(\) -ne \$sha256\) \{ throw ') { $errors += 'the action does not fail on a SHA-256 mismatch' }
    if ($Action -notmatch 'GITHUB_PATH') { $errors += 'the action does not add cargo-audit to PATH' }
    return $errors
}

Assert-Policy (@(Test-CargoAuditInstall $ci $cargoAuditAction).Count -eq 0) ('cargo-audit install: ' + (@(Test-CargoAuditInstall $ci $cargoAuditAction) -join '; '))
$inlineInstall = $ci -replace 'uses: \./\.github/actions/install-cargo-audit', 'uses: taiki-e/install-action@0000000000000000000000000000000000000000'
Assert-Policy (@(Test-CargoAuditInstall $inlineInstall $cargoAuditAction | Where-Object { $_ -like '*does not run the install-cargo-audit action*' }).Count -eq 2) 'a Rust lane that bypasses the cargo-audit action was not detected.'
$disabledStep = $ci -replace '(?m)^(      - name: Install cargo-audit\r?\n)(        uses: \./\.github/actions/install-cargo-audit)', "`${1}        if: false`n`${2}"
Assert-Policy (@(Test-CargoAuditInstall $disabledStep $cargoAuditAction | Where-Object { $_ -like '*unconditionally*' }).Count -eq 2) 'a cargo-audit step disabled by an if condition was not detected.'
$commentedStep = $ci -replace '(?m)^        uses: \./\.github/actions/install-cargo-audit', '        # uses: ./.github/actions/install-cargo-audit'
Assert-Policy (@(Test-CargoAuditInstall $commentedStep $cargoAuditAction | Where-Object { $_ -like '*unconditionally*' }).Count -eq 2) 'a commented-out cargo-audit action was not detected.'
$cargoInstall = $ci -replace '(?m)^        uses: \./\.github/actions/install-cargo-audit', "        run: cargo install cargo-audit"
Assert-Policy (@(Test-CargoAuditInstall $cargoInstall $cargoAuditAction | Where-Object { $_ -like '*outside the pinned action*' }).Count -eq 2) 'a cargo install of cargo-audit was not detected.'
$noThrow = $cargoAuditAction -replace "-ne \`$sha256\) \{ throw [^\r\n]*\}", "-ne `$sha256) { Write-Host 'ignored' }"
$noThrow += "`nif (`$false) { throw 'unrelated' }`n"
Assert-Policy (@(Test-CargoAuditInstall $ci $noThrow) -contains 'the action does not fail on a SHA-256 mismatch') 'a cargo-audit action without a checksum check was not detected.'
$unpinned = $cargoAuditAction -replace "\`$sha256 = '[0-9a-f]{64}'", "`$sha256 = ''"
Assert-Policy (@(Test-CargoAuditInstall $ci $unpinned) -contains 'the action does not pin a SHA-256') 'an unpinned cargo-audit SHA-256 was not detected.'

# Mutations: the Rust-lane checks above must be able to fail. The first is the workflow as it was before the fix.
$legacyRustEngineJob = @'
  rust-engine:
    name: rust (gx-engine)
    runs-on: windows-latest
    steps:
      - name: Lint and format gx-engine
        shell: pwsh
        run: |
          cargo clippy --manifest-path src/gx-engine/Cargo.toml --all-targets -- -D warnings
          cargo fmt --manifest-path src/gx-engine/Cargo.toml --check

      - name: Build and test gx-engine
        shell: pwsh
        run: |
          cargo test --manifest-path src/gx-engine/Cargo.toml
          cargo build --release --manifest-path src/gx-engine/Cargo.toml
          New-Item -ItemType Directory -Path publish -Force | Out-Null
'@
$legacyWorkflow = "jobs:`n  rust:`n    steps:`n      - name: x`n        run: cargo fmt --check`n`n$legacyRustEngineJob`n  contracts:`n    steps: []`n"
$legacyErrors = @(Test-RustLanesFailClosed $legacyWorkflow)
Assert-Policy (@($legacyErrors -like "*rust-engine step 'Lint and format gx-engine' runs 2 cargo commands*").Count -eq 1) 'the pre-fix chained clippy/fmt step was not detected.'
Assert-Policy (@($legacyErrors -like "*rust-engine step 'Build and test gx-engine' runs 2 cargo commands*").Count -eq 1) 'the pre-fix chained test/build step was not detected.'
$chainedWithChecks = $legacyWorkflow -replace '(?m)^(          cargo .*)$', "`$1`n          if (`$LASTEXITCODE -ne 0) { throw 'cargo failed' }"
Assert-Policy (-not @(Test-RustLanesFailClosed $chainedWithChecks | Where-Object { $_ -like '*cargo commands without*' })) 'a chained step that checks $LASTEXITCODE after each command must be accepted.'
$chainedTestAndDoc = $ci -replace '(?m)^        run: (cargo test --doc [^\r\n]*)', "        run: |`n          cargo test --manifest-path src/gx-engine/Cargo.toml --locked`n          `$1"
Assert-Policy ($chainedTestAndDoc -ne $ci) 'mutation setup: the test and doctest commands were not chained.'
Assert-Policy (@(Test-RustLanesFailClosed $chainedTestAndDoc | Where-Object { $_ -like '*cargo commands without*' }).Count -gt 0) 'chaining the current test and doctest commands was not detected.'
$gxwireWithoutClippy = $ci -replace '(?m)^        run: cargo clippy --manifest-path src/gxwire/Cargo.toml[^\r\n]*', '        run: Write-Host skipped'
Assert-Policy ($gxwireWithoutClippy -ne $ci) 'mutation setup: gxwire clippy was not removed.'
Assert-Policy (@(@(Test-RustLanesFailClosed $gxwireWithoutClippy) -like 'rust does not run a cargo command matching*clippy*').Count -eq 1) 'a missing gxwire clippy gate was not detected.'
$gxwireWithoutFmt = $ci -replace '(?m)^        run: cargo fmt --manifest-path src/gxwire/Cargo.toml --check', '        run: Write-Host skipped'
Assert-Policy (@(@(Test-RustLanesFailClosed $gxwireWithoutFmt) -like 'rust does not run a cargo command matching*fmt*').Count -eq 1) 'a missing gxwire fmt gate was not detected.'
$unlocked = $ci -replace ' --locked', ''
Assert-Policy (@(@(Test-RustLanesFailClosed $unlocked) -like '*without --locked*').Count -gt 0) 'cargo commands without --locked were not detected.'

$sdkJob = Get-JobBlock $ci 'sdk-validation'
Assert-Policy ($sdkJob -match 'runs-on:\s*\[self-hosted, windows, gx-sdk-18\]') 'the SDK lane must stay on the protected gx-sdk-18 runner.'
Assert-Policy ($sdkJob -match "GXMCP_SDK_CI_ENABLED == 'true'") 'the SDK lane must exist only while a runner is declared (no indefinite queue).'
Assert-Policy ($sdkJob -match 'github\.event\.pull_request\.head\.repo\.full_name == github\.repository') 'the licensed runner must never execute fork code.'
Assert-Policy ($sdkJob -match 'state: \$\{\{ steps\.status\.outputs\.state \}\}' -and $sdkJob -match 'commit: \$\{\{ steps\.status\.outputs\.commit \}\}') 'the SDK lane must export state and commit for the gate.'

$contracts = Get-JobBlock $ci 'contracts'
foreach ($step in @('run-release-script-tests.ps1', 'check-line-endings.ps1', 'check-build-warning-baseline.ps1 -ValidateOnly')) {
    Assert-Policy ($contracts.Contains($step)) "contracts lane must run $step."
}
# This policy runs inside the release script suite, once; the contracts lane no longer repeats it.
$suite = Get-Content -LiteralPath (Join-Path $root 'scripts/tests/run-release-script-tests.ps1') -Raw
Assert-Policy ($suite -match "(?m)^\s*'test-ci-workflow-policy\.ps1',?\s*$") 'the release script suite must run test-ci-workflow-policy.ps1.'
Assert-Policy ($contracts -notmatch '(?m)^    (if|needs):') 'contracts must always run: its line-ending check covers every changed file.'

# Every PowerShell script under scripts/tests/ must be wired into run-release-script-tests.ps1,
# invoked directly in .github/workflows/ci.yml, or explicitly allow-listed with a reason.
function Get-ReleaseSuiteTests([string]$SuiteText) {
    $match = [regex]::Match($SuiteText, '(?ms)^\$tests\s*=\s*@\((?<body>.*?)\r?\n\)')
    if (-not $match.Success) { return @() }
    @([regex]::Matches($match.Groups['body'].Value, "(?m)^\s*'([^']+\.ps1)'\s*,?\s*(?:#.*)?$") | ForEach-Object { $_.Groups[1].Value })
}

function Test-PowerShellTestCompleteness(
    [string[]]$DiskScripts,
    [string]$SuiteText,
    [string]$Workflow,
    [System.Collections.IDictionary]$AllowList
) {
    $errors = @()
    $diskSet = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    foreach ($script in @($DiskScripts)) { [void]$diskSet.Add($script) }

    $suiteTests = @(Get-ReleaseSuiteTests $SuiteText)
    if ($suiteTests.Count -eq 0) {
        return @('could not parse $tests from scripts/tests/run-release-script-tests.ps1')
    }
    $suiteSet = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    foreach ($entry in $suiteTests) {
        if (-not $suiteSet.Add($entry)) {
            $errors += "run-release-script-tests.ps1 lists '$entry' more than once"
        }
        if (-not $diskSet.Contains($entry)) {
            $errors += "run-release-script-tests.ps1 references missing file 'scripts/tests/$entry'"
        }
    }

    $workflowNoComments = $Workflow -replace '(?m)^\s*#[^\r\n]*$', ''
    $ciDirectSet = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    foreach ($match in [regex]::Matches($workflowNoComments, 'scripts/tests/([A-Za-z0-9_.-]+\.ps1)')) {
        [void]$ciDirectSet.Add($match.Groups[1].Value)
    }

    $allowSet = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    foreach ($key in @($AllowList.Keys)) {
        [void]$allowSet.Add([string]$key)
        if ([string]::IsNullOrWhiteSpace([string]$AllowList[$key])) {
            $errors += "PowerShell test allow-list entry '$key' must include a reason"
        }
        if (-not $diskSet.Contains([string]$key)) {
            $errors += "PowerShell test allow-list references missing file 'scripts/tests/$key'"
        }
    }

    foreach ($script in @($DiskScripts | Sort-Object)) {
        if (-not ($suiteSet.Contains($script) -or $ciDirectSet.Contains($script) -or $allowSet.Contains($script))) {
            $errors += "scripts/tests/$script is not wired into run-release-script-tests.ps1, invoked directly in .github/workflows/ci.yml, or explicitly allow-listed"
        }
    }
    return $errors
}

$psTestAllowList = [ordered]@{
    'release-dryrun-harness.ps1' = 'shared helper dot-sourced by test-release-dryrun.ps1'
    'test-live-reload-smoke.ps1' = 'requires a live KB and GeneXus SDK runtime'
}
$diskPsTests = @(Get-ChildItem -LiteralPath (Join-Path $root 'scripts/tests') -Filter '*.ps1' -File | Select-Object -ExpandProperty Name)
Assert-Policy ($diskPsTests.Count -gt 40) 'PowerShell test discovery under scripts/tests/ must find the test scripts.'
$psCompletenessErrors = @(Test-PowerShellTestCompleteness -DiskScripts $diskPsTests -SuiteText $suite -Workflow $ci -AllowList $psTestAllowList)
Assert-Policy ($psCompletenessErrors.Count -eq 0) ('PowerShell test completeness: ' + ($psCompletenessErrors -join '; '))
foreach ($kbGuard in @('test-sdk-local-build.ps1', 'test-validate-engine-tds-live.ps1')) {
    Assert-Policy (@(Get-ReleaseSuiteTests $suite) -contains $kbGuard) "the release script suite must run offline KB guard $kbGuard."
}

# Mutations: dropping a wired suite, adding an unwired script, referencing missing files, or commenting out a direct CI script must fail.
$withoutSdkLocalBuild = $suite -replace "(?m)^\s*'test-sdk-local-build\.ps1',?\r?\n", ''
Assert-Policy ($withoutSdkLocalBuild -ne $suite) 'mutation setup: test-sdk-local-build.ps1 was not removed from $tests.'
Assert-Policy (@(Test-PowerShellTestCompleteness -DiskScripts $diskPsTests -SuiteText $withoutSdkLocalBuild -Workflow $ci -AllowList $psTestAllowList | Where-Object { $_ -like '*test-sdk-local-build.ps1 is not wired*' }).Count -eq 1) 'dropping test-sdk-local-build.ps1 from $tests was not detected.'

$withoutTdsLivePlan = $suite -replace "(?m)^\s*'test-validate-engine-tds-live\.ps1',?\r?\n", ''
Assert-Policy ($withoutTdsLivePlan -ne $suite) 'mutation setup: test-validate-engine-tds-live.ps1 was not removed from $tests.'
Assert-Policy (@(Test-PowerShellTestCompleteness -DiskScripts $diskPsTests -SuiteText $withoutTdsLivePlan -Workflow $ci -AllowList $psTestAllowList | Where-Object { $_ -like '*test-validate-engine-tds-live.ps1 is not wired*' }).Count -eq 1) 'dropping test-validate-engine-tds-live.ps1 from $tests was not detected.'

$withUnwiredDiskScript = @($diskPsTests + 'test-unwired-guard.ps1')
Assert-Policy (@(Test-PowerShellTestCompleteness -DiskScripts $withUnwiredDiskScript -SuiteText $suite -Workflow $ci -AllowList $psTestAllowList | Where-Object { $_ -like '*test-unwired-guard.ps1 is not wired*' }).Count -eq 1) 'an unwired PowerShell test script under scripts/tests/ was not detected.'

$suiteWithMissingFile = $suite.Replace("'test-run-gate.ps1',", "'test-run-gate.ps1',`n    'test-missing-suite.ps1',")
Assert-Policy ($suiteWithMissingFile -ne $suite) 'mutation setup: missing suite entry was not injected.'
Assert-Policy (@(Test-PowerShellTestCompleteness -DiskScripts $diskPsTests -SuiteText $suiteWithMissingFile -Workflow $ci -AllowList $psTestAllowList | Where-Object { $_ -like '*references missing file*test-missing-suite.ps1*' }).Count -eq 1) 'a missing file referenced in $tests was not detected.'

$allowListWithMissingFile = [ordered]@{
    'release-dryrun-harness.ps1' = $psTestAllowList['release-dryrun-harness.ps1']
    'test-live-reload-smoke.ps1' = $psTestAllowList['test-live-reload-smoke.ps1']
    'test-missing-allowlist.ps1' = 'stale entry'
}
Assert-Policy (@(Test-PowerShellTestCompleteness -DiskScripts $diskPsTests -SuiteText $suite -Workflow $ci -AllowList $allowListWithMissingFile | Where-Object { $_ -like '*allow-list references missing file*test-missing-allowlist.ps1*' }).Count -eq 1) 'a missing file referenced in the allow-list was not detected.'

$commentedCiScript = $ci -replace '(?m)^(\s*)\./scripts/tests/test-upstream-drift\.ps1', '$1# ./scripts/tests/test-upstream-drift.ps1'
Assert-Policy ($commentedCiScript -ne $ci) 'mutation setup: test-upstream-drift.ps1 was not commented out in ci.yml.'
Assert-Policy (@(Test-PowerShellTestCompleteness -DiskScripts $diskPsTests -SuiteText $suite -Workflow $commentedCiScript -AllowList $psTestAllowList | Where-Object { $_ -like '*test-upstream-drift.ps1 is not wired*' }).Count -eq 1) 'commenting out a directly-invoked CI test script was not detected.'

# The contracts job must discover every Python test under scripts/tests/ unconditionally
# (no hardcoded test lists) and run generate-operation-contract-inventory.py --check unconditionally.
function Test-ContractsPythonAndInventory([string]$Workflow) {
    $errors = @()
    $job = Get-JobBlock $Workflow 'contracts'
    if ($null -eq $job) { return @('job contracts is missing') }
    $rawSteps = @([regex]::Split($job, '(?m)^      - (?=name:|uses:)') | Select-Object -Skip 1)
    $discoverSteps = @()
    $inventorySteps = @()
    foreach ($raw in $rawSteps) {
        $name = [regex]::Match($raw, '(?m)^name:\s*(?<n>.+?)\s*$').Groups['n'].Value
        $hasCondition = $raw -match '(?m)^        if:'
        if ($raw -match 'unittest\s+discover') {
            $discoverSteps += [pscustomobject]@{ Name = $name; Raw = $raw; HasCondition = $hasCondition }
        }
        if ($raw -match 'generate-operation-contract-inventory\.py\s+--check') {
            $inventorySteps += [pscustomobject]@{ Name = $name; Raw = $raw; HasCondition = $hasCondition }
        }
        if ($raw -match 'unittest\s+discover[^\r\n]*-p\s+["'']?(?:test_[a-zA-Z0-9_]+\.py|\$test\.py)["'']?') {
            $errors += "contracts step '$name' hardcodes individual Python test files instead of unified test_*.py discovery"
        }
    }
    if ($discoverSteps.Count -ne 1) {
        $errors += "contracts must have exactly one Python unittest discover step (found $($discoverSteps.Count))"
    } else {
        $d = $discoverSteps[0]
        if ($d.HasCondition -or $d.Raw -match 'docs_only') {
            $errors += "contracts step '$($d.Name)' must run Python unittest discovery unconditionally (never gated by docs_only)"
        }
        if ($d.Raw -notmatch '(?m)^\s*python\s+--version\s*$') {
            $errors += "contracts step '$($d.Name)' must verify python --version"
        }
        if ($d.Raw -notmatch 'python\s+-m\s+unittest\s+discover\s+-s\s+scripts/tests\s+-p\s+["'']test_\*\.py["'']\s+-v') {
            $errors += "contracts step '$($d.Name)' must run python -m unittest discover -s scripts/tests -p `"test_*.py`" -v"
        }
    }
    $manifestStep = @($rawSteps | Where-Object { $_ -match '(?m)^name:\s*Validate quality gate manifests and scripts\s*$' })
    if ($manifestStep.Count -ne 1) {
        $errors += 'contracts must define Validate quality gate manifests and scripts'
    } else {
        $m = $manifestStep[0]
        if ($m -match '(?m)^        if:' -or $m -match 'docs_only') {
            $errors += 'Validate quality gate manifests and scripts must run unconditionally'
        }
        if ($m -notmatch '(?m)^\s*python\s+scripts/generate-operation-contract-inventory\.py\s+--check\s+--skip-classifier-parity\s*$') {
            $errors += 'Validate quality gate manifests and scripts must run python scripts/generate-operation-contract-inventory.py --check'
        } elseif ($m -notmatch '(?ms)python\s+scripts/generate-operation-contract-inventory\.py\s+--check\s+--skip-classifier-parity\r?\n\s*if\s*\(\$LASTEXITCODE\s+-ne\s+0\)') {
            $errors += 'generate-operation-contract-inventory.py --check must check $LASTEXITCODE'
        }
    }
    if ($inventorySteps.Count -eq 0) {
        $errors += 'contracts must run scripts/generate-operation-contract-inventory.py --check'
    }
    return $errors
}

Assert-Policy (@(Test-ContractsPythonAndInventory $ci).Count -eq 0) ('contracts python/inventory: ' + (@(Test-ContractsPythonAndInventory $ci) -join '; '))

# Mutations: removing discovery, reintroducing hardcoded test files, gating on docs_only, or dropping inventory --check must fail.
$hardcodedPython = $ci.Replace('python -m unittest discover -s scripts/tests -p "test_*.py" -v', 'python -m unittest discover -s scripts/tests -p "test_validate_tool_contracts.py" -v')
Assert-Policy ($hardcodedPython -ne $ci) 'mutation setup: Python discovery pattern was not replaced.'
Assert-Policy (@(Test-ContractsPythonAndInventory $hardcodedPython | Where-Object { $_ -like '*hardcodes individual Python test files*' }).Count -gt 0) 'hardcoded Python test file in contracts was not detected.'

$gatedPython = $ci.Replace("      - name: Python script unit tests`n", "      - name: Python script unit tests`n        if: `${{ steps.scope.outputs.docs_only != 'true' }}`n")
Assert-Policy ($gatedPython -ne $ci) 'mutation setup: Python discovery step was not gated.'
Assert-Policy (@(Test-ContractsPythonAndInventory $gatedPython | Where-Object { $_ -like '*unconditionally*' }).Count -gt 0) 'docs_only gating of Python discovery was not detected.'

$withoutInventory = $ci -replace '(?m)^          python scripts/generate-operation-contract-inventory\.py --check --skip-classifier-parity\r?\n          if \(\$LASTEXITCODE -ne 0\) \{ throw [^\r\n]+ \}\r?\n', ''
Assert-Policy ($withoutInventory -ne $ci) 'mutation setup: operation contract inventory check was not removed.'
Assert-Policy (@(Test-ContractsPythonAndInventory $withoutInventory | Where-Object { $_ -like '*generate-operation-contract-inventory.py --check*' }).Count -gt 0) 'removed operation contract inventory check was not detected.'

$gatedManifests = $ci.Replace("      - name: Validate quality gate manifests and scripts`n", "      - name: Validate quality gate manifests and scripts`n        if: `${{ steps.scope.outputs.docs_only != 'true' }}`n")
Assert-Policy ($gatedManifests -ne $ci) 'mutation setup: manifest validation step was not gated.'
Assert-Policy (@(Test-ContractsPythonAndInventory $gatedManifests | Where-Object { $_ -like '*Validate quality gate manifests and scripts must run unconditionally*' }).Count -eq 1) 'docs_only gating of manifest/inventory validation was not detected.'

# Lane selection: each skippable lane waits for `changes` and runs unless the classifier said
# exactly 'false', so a missing output runs the lane. The coverage threshold is enforced whenever
# the dotnet lane was required.
$lanePolicy = Get-Content -LiteralPath (Join-Path $ciScripts 'lane-paths.json') -Raw | ConvertFrom-Json
$laneOutputs = [ordered]@{}
foreach ($lane in @($lanePolicy.lanes.PSObject.Properties)) { $laneOutputs[$lane.Name] = [string]$lane.Value }

function Test-LaneSelection([string]$Workflow) {
    $errors = @()
    $changesJob = Get-JobBlock $Workflow 'changes'
    if ($null -eq $changesJob -or $changesJob -notmatch 'classify-lanes\.ps1') { $errors += 'changes must run classify-lanes.ps1' }
    foreach ($lane in $laneOutputs.Keys) {
        $output = $laneOutputs[$lane]
        if ($null -ne $changesJob -and $changesJob -notmatch "(?m)^      $([regex]::Escape($output)): \`$\{\{ steps\.lanes\.outputs\.$([regex]::Escape($output)) \}\}\s*$") {
            $errors += "changes does not export $output"
        }
        $block = Get-JobBlock $Workflow $lane
        if ($null -eq $block) { $errors += "job $lane is missing"; continue }
        if ((Get-JobNeeds $Workflow $lane) -notcontains 'changes') { $errors += "$lane must need changes" }
        if ($block -notmatch "(?m)^    if: \`$\{\{ needs\.changes\.outputs\.$([regex]::Escape($output)) != 'false' \}\}\s*$") {
            $errors += "$lane must run unless needs.changes.outputs.$output is exactly 'false'"
        }
    }
    $gate = Get-JobBlock $Workflow 'test'
    $runDotnet = "if: \`$\{\{ needs\.changes\.outputs\.$($laneOutputs['dotnet']) != 'false' \}\}"
    foreach ($step in @('Download coverage artifacts', 'Assert combined coverage threshold')) {
        if ($null -eq $gate -or $gate -notmatch "(?m)^      - name: $([regex]::Escape($step))\s*\n        $runDotnet\s*$") {
            $errors += "gate step '$step' must run exactly when the dotnet lane was required"
        }
    }
    return $errors
}

Assert-Policy (@(Test-LaneSelection $ci).Count -eq 0) ('lane selection: ' + (@(Test-LaneSelection $ci) -join '; '))
Assert-Policy (@($laneOutputs.Keys) -join ',' -eq 'dotnet,dotnet-release,toolchain,rust,rust-engine,rust-engine-tests') "lane-paths.json must classify exactly the skippable lanes, got $(@($laneOutputs.Keys) -join ',')."
foreach ($rule in @($lanePolicy.rules)) {
    foreach ($lane in @($rule.lanes)) {
        Assert-Policy ($lane -eq 'all' -or $laneOutputs.Contains([string]$lane)) "lane rule '$($rule.reason)' names unknown lane '$lane'."
    }
    Assert-Policy ((@($rule.lanes) -contains 'dotnet') -eq (@($rule.lanes) -contains 'dotnet-release')) "lane rule '$($rule.reason)' must name dotnet and dotnet-release together: they build the same sources."
}

# Mutations: the lane-selection checks above must be able to fail.
$dotnetRunsOnlyOnTrue = $ci -replace "needs\.changes\.outputs\.run_dotnet != 'false' \}\}(\s*\n    runs-on)", "needs.changes.outputs.run_dotnet == 'true' }}`$1"
Assert-Policy ($dotnetRunsOnlyOnTrue -ne $ci) 'mutation setup: the dotnet condition was not changed.'
Assert-Policy (@(@(Test-LaneSelection $dotnetRunsOnlyOnTrue) -like "dotnet must run unless*").Count -eq 1) "a dotnet lane that skips on a missing classification was not detected."
$toolchainWithoutNeeds = $ci -replace "(?m)^    needs: \[changes\]\r?\n(    if: \`$\{\{ needs\.changes\.outputs\.run_toolchain)", '$1'
Assert-Policy ($toolchainWithoutNeeds -ne $ci) 'mutation setup: the toolchain needs was not removed.'
Assert-Policy (@(@(Test-LaneSelection $toolchainWithoutNeeds) -like 'toolchain must need changes').Count -eq 1) 'a lane that does not wait for changes was not detected.'
$unexportedRust = $ci -replace '(?m)^      run_rust: [^\r\n]*\r?\n', ''
Assert-Policy (@(@(Test-LaneSelection $unexportedRust) -like 'changes does not export run_rust').Count -eq 1) 'an unexported lane decision was not detected.'
$unconditionalCoverage = $ci -replace "(?m)(^      - name: Assert combined coverage threshold\r?\n)        if: [^\r\n]*\r?\n", '$1'
Assert-Policy ($unconditionalCoverage -ne $ci) 'mutation setup: the coverage condition was not removed.'
Assert-Policy (@(@(Test-LaneSelection $unconditionalCoverage) -like "*Assert combined coverage threshold*").Count -eq 1) 'a coverage step not tied to the dotnet decision was not detected.'
$gatedContracts = Get-JobBlock ($ci -replace "(?m)^(    name: contracts \(python \+ docs\)\r?\n)", "`$1    if: `${{ needs.changes.outputs.run_dotnet != 'false' }}`n") 'contracts'
Assert-Policy ($gatedContracts -match '(?m)^    (if|needs):') 'mutation: a conditional contracts lane was not detected.'

# The lane map must agree with what each lane reads. A lane's sources must map to it, and for a
# scanned lane every repository file its sources name must map to it too, or a change to that file
# would skip a lane that reads it. Names are matched as whole tokens; a name several files share
# (README.md, Cargo.toml) counts only with its parent directory among the six tokens before it.
# This over-approximates on purpose: a false match costs a lane run, a missed one a skipped test.
function Get-LaneRule([object]$Policy, [string]$Path) {
    foreach ($rule in @($Policy.rules)) {
        if (@($rule.patterns | Where-Object { $Path -like $_ }).Count -gt 0) { return $rule }
    }
    return $null
}

$trackedFiles = @(& git -C $root ls-files)
Assert-Policy ($LASTEXITCODE -eq 0 -and $trackedFiles.Count -gt 1000) 'git ls-files must list the repository for the lane-map evidence check.'
$filesByName = $trackedFiles | Group-Object { (Split-Path $_ -Leaf).ToLowerInvariant() } -AsHashTable
$scanExtensions = '\.(cs|csproj|props|targets|sln|ps1|psm1|py|js|mjs|cjs|ts|json|runsettings|xml|config)$'

# Tokenizes a source and records, for every token that is a tracked file name, the six tokens
# before it. Compiled because the dotnet sources hold millions of tokens: the same loop in
# PowerShell took about 20 of this script's 50 seconds.
if (-not ('LaneEvidenceTokens' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.Collections;
using System.Collections.Generic;
using System.Text.RegularExpressions;

public static class LaneEvidenceTokens
{
    private static readonly Regex Token = new Regex(@"[A-Za-z0-9_.\-]+", RegexOptions.Compiled);

    public static void Collect(string text, IDictionary fileNames, IDictionary context, IDictionary immediate)
    {
        var window = new string[6];
        int seen = 0;
        foreach (Match match in Token.Matches(text))
        {
            string token = match.Value.TrimEnd('.').ToLowerInvariant();
            if (fileNames.Contains(token))
            {
                var before = context[token] as HashSet<string>;
                if (before == null) { before = new HashSet<string>(); context[token] = before; }
                for (int back = Math.Min(seen, window.Length); back >= 1; back--) before.Add(window[(seen - back) % window.Length]);

                if (seen > 0)
                {
                    var imm = immediate[token] as HashSet<string>;
                    if (imm == null) { imm = new HashSet<string>(); immediate[token] = imm; }
                    imm.Add(window[(seen - 1) % window.Length]);
                }
            }
            window[seen % window.Length] = token;
            seen++;
        }
    }
}
'@
}

function Get-LaneReads([object]$Policy, [string]$Lane) {
    $evidence = $Policy.evidence.$Lane
    $sources = @($trackedFiles | Where-Object {
        $file = $_
        if ($file -like 'scripts/tests/*.js') { return $false }
        @($evidence.sources | Where-Object { $file -like $_ }).Count -gt 0
    })
    $reads = [System.Collections.Generic.HashSet[string]]::new([string[]]$sources)
    # The leading comma keeps PowerShell from unrolling the set into an array.
    if (-not $evidence.scan) { return , $reads }
    $context = @{}
    $immediate = @{}
    foreach ($source in @($sources | Where-Object { $_ -match $scanExtensions })) {
        $text = [IO.File]::ReadAllText((Join-Path $root $source))
        # Relative references such as an MSBuild Include="..\..\.gemini\skills\nexa\references\*.md"
        # name no single file, so resolve them (wildcards included) against the source's directory.
        foreach ($match in [regex]::Matches($text, '(?:\.\.[\\/])+[A-Za-z0-9_.\-\\/*]+')) {
            $full = [IO.Path]::GetFullPath((Join-Path (Join-Path $root (Split-Path $source -Parent)) $match.Value))
            if (-not $full.StartsWith($root, [StringComparison]::OrdinalIgnoreCase)) { continue }
            $relative = $full.Substring($root.Length).TrimStart('\', '/').Replace('\', '/')
            foreach ($file in $trackedFiles) { if ($file -like $relative) { [void]$reads.Add($file) } }
        }
        [LaneEvidenceTokens]::Collect($text, $filesByName, $context, $immediate)
    }
    foreach ($name in $context.Keys) {
        if ($name -eq 'license') { continue }
        foreach ($file in @($filesByName[$name])) {
            $directory = Split-Path $file -Parent
            if (@($filesByName[$name]).Count -gt 1) {
                if ($directory) {
                    $parentLeaf = (Split-Path $directory -Leaf).ToLowerInvariant()
                    $imm = $immediate[$name]
                    if ($null -eq $imm -or -not $imm.Contains($parentLeaf)) { continue }
                } else {
                    if ($name -eq 'readme.md') { continue }
                    $allSubdirParents = @($filesByName[$name] | ForEach-Object { $d = Split-Path $_ -Parent; if ($d) { (Split-Path $d -Leaf).ToLowerInvariant() } })
                    $matchedSubdirs = @($allSubdirParents | Where-Object { $context[$name].Contains($_) })
                    if ($matchedSubdirs.Count -gt 0) { continue }
                }
            }
            [void]$reads.Add($file)
        }
    }
    return , $reads
}

$laneReads = @{}
foreach ($lane in $laneOutputs.Keys) {
    Assert-Policy ($null -ne $lanePolicy.evidence.$lane -and @($lanePolicy.evidence.$lane.sources).Count -gt 0) "lane-paths.json has no evidence sources for $lane."
    $laneReads[$lane] = Get-LaneReads $lanePolicy $lane
}
Assert-Policy ($laneReads['dotnet'].Contains('docs/environment_variables.md') -and $laneReads['toolchain'].Contains('src/GxMcp.Gateway/tool_definitions.json')) 'the evidence scan must find documents the tests read.'
Assert-Policy ($lanePolicy.evidence.dotnet.sources -contains 'src/GxMcp.Benchmarks/*') 'lane-paths.json must track src/GxMcp.Benchmarks/* in evidence.dotnet.sources.'
Assert-Policy (-not $laneReads['dotnet'].Contains('src/nexus-ide/package.json')) 'a shared file name must not match without its parent directory.'

function Test-LaneMap([object]$Policy) {
    $errors = @()
    foreach ($lane in $laneOutputs.Keys) {
        foreach ($file in $laneReads[$lane]) {
            $rule = Get-LaneRule $Policy $file
            if ($null -eq $rule -or @($rule.lanes) -contains 'all' -or @($rule.lanes) -contains $lane) { continue }
            $errors += "$file is read by $lane but its rule '$($rule.reason)' skips $lane"
        }
    }
    return $errors
}

Assert-Policy (@(Test-LaneMap $lanePolicy).Count -eq 0) ("lane-paths.json drops lanes that read a file:`n  " + (@(Test-LaneMap $lanePolicy) -join "`n  "))

# Mutations: the evidence check must catch a rule that drops a reading lane.
function Copy-LanePolicy { Get-Content -LiteralPath (Join-Path $ciScripts 'lane-paths.json') -Raw | ConvertFrom-Json }
$withoutDotnetDocs = Copy-LanePolicy
foreach ($rule in @($withoutDotnetDocs.rules)) { $rule.patterns = @($rule.patterns | Where-Object { $_ -ne 'docs/environment_variables.md' }) }
Assert-Policy (@(@(Test-LaneMap $withoutDotnetDocs) -like 'docs/environment_variables.md is read by dotnet*').Count -eq 1) 'a document the Gateway tests read, mapped to toolchain only, was not detected.'
$withoutToolDefinitions = Copy-LanePolicy
foreach ($rule in @($withoutToolDefinitions.rules)) { $rule.patterns = @($rule.patterns | Where-Object { $_ -ne 'src/GxMcp.Gateway/tool_definitions.json' }) }
Assert-Policy (@(@(Test-LaneMap $withoutToolDefinitions) -like 'src/GxMcp.Gateway/tool_definitions.json is read by toolchain*').Count -eq 1) 'the tool schema the CLI tests read, mapped to dotnet only, was not detected.'
$gxwireOnlyRust = Copy-LanePolicy
($gxwireOnlyRust.rules | Where-Object { $_.patterns -contains 'src/gxwire/*' }).lanes = @('rust')
Assert-Policy (@(@(Test-LaneMap $gxwireOnlyRust) -like 'src/gxwire/* is read by dotnet*').Count -gt 0) 'gxwire mapped away from the dotnet lane that builds it was not detected.'
$withoutEmbeddedSkills = Copy-LanePolicy
foreach ($rule in @($withoutEmbeddedSkills.rules)) { $rule.patterns = @($rule.patterns | Where-Object { $_ -ne '.gemini/skills/nexa/*' }) }
Assert-Policy (@(@(Test-LaneMap $withoutEmbeddedSkills) -like '.gemini/skills/nexa/references/common-collections.md is read by dotnet*').Count -eq 1) 'a skill the Gateway embeds through a csproj wildcard, mapped to no lane, was not detected.'
$engineWithoutCrateLane = Copy-LanePolicy
($engineWithoutCrateLane.rules | Where-Object { $_.patterns -contains 'src/gx-engine/*' }).lanes = @('dotnet')
Assert-Policy (@(@(Test-LaneMap $engineWithoutCrateLane) -like 'src/gx-engine/* is read by rust-engine*').Count -gt 0) 'gx-engine sources mapped away from their crate lane were not detected.'
$sdkScript = Get-Content -LiteralPath (Join-Path $ciScripts 'sdk-validation.ps1') -Raw
Assert-Policy ($sdkScript -match 'check-build-warning-baseline\.ps1' -and $sdkScript -notmatch '-ValidateOnly') 'the SDK lane must compare real Release warning locations, not only validate the manifest.'

foreach ($workflowFile in Get-ChildItem -LiteralPath (Join-Path $root '.github/workflows') -Filter '*.yml') {
    $text = Get-Content -LiteralPath $workflowFile.FullName -Raw
    Assert-Policy ($text -notmatch '(?m)^\s*pull_request_target\s*:') "$($workflowFile.Name) must not use pull_request_target (fork code with a privileged token)."
    Assert-Policy ($text -notmatch '(?m)^\s*continue-on-error\s*:') "$($workflowFile.Name) must not mask failures with continue-on-error."
}

# A pwsh step exits with the code of the LAST native command, so a failing native command followed
# by a passing one leaves the step green (the gx-engine lane once ran 8 clippy errors and a failed
# test green). Every native command of a multi-command step must be followed by an explicit
# $LASTEXITCODE check; a step with a single native command needs none.
function Get-WorkflowSteps([string]$Workflow) {
    @([regex]::Split($Workflow, '(?m)^      - (?=name:|uses:|run:|id:)') | Select-Object -Skip 1)
}

function Get-StepRunLines([string]$Step) {
    $lines = @($Step -split '\r?\n')
    for ($i = 0; $i -lt $lines.Count; $i++) {
        if ($lines[$i] -notmatch '^        run:\s*(?<inline>.*)$') { continue }
        $inline = $Matches['inline'].Trim()
        $body = @()
        if ($inline -and $inline -notmatch '^[|>][-+]?$') { $body += $inline }
        for ($j = $i + 1; $j -lt $lines.Count; $j++) {
            if ($lines[$j].Trim() -and $lines[$j] -notmatch '^          ') { break }
            $body += $lines[$j].Trim()
        }
        return @($body | Where-Object { $_ -and -not $_.StartsWith('#') })
    }
    return @()
}

function Test-NativeCommandExitCodes([string]$Workflow) {
    $errors = @()
    foreach ($step in (Get-WorkflowSteps $Workflow)) {
        $name = [regex]::Match($step, '(?m)^name:\s*(?<n>.+?)\s*$').Groups['n'].Value
        $lines = @(Get-StepRunLines $step)
        $native = @(for ($i = 0; $i -lt $lines.Count; $i++) {
            if ($lines[$i] -match '^(cargo|python|dotnet|npm|node)(\.exe)?\s') { $i }
        })
        foreach ($index in ($native | Select-Object -SkipLast 1)) {
            $next = if ($index + 1 -lt $lines.Count) { $lines[$index + 1] } else { '' }
            if ($next -notmatch '\$LASTEXITCODE') {
                $errors += "step '$name' runs '$($lines[$index])' without checking `$LASTEXITCODE before the next command"
            }
        }
    }
    return $errors
}

Assert-Policy (@(Get-WorkflowSteps $ci).Count -gt 20) 'the step parser must find the workflow steps.'
Assert-Policy (@(Test-NativeCommandExitCodes $ci).Count -eq 0) ("native command exit codes: " + (@(Test-NativeCommandExitCodes $ci) -join '; '))
Assert-Policy ($ci -match "(?m)^        run: cargo test --manifest-path src/gxwire/Cargo.toml( --locked)?\s*$") 'the gxwire lane must run cargo test as a step of its own.'
# gx-engine runs its tests through nextest (parallel across test binaries, per-test time
# limit) and its doctests, which nextest skips, through cargo test --doc.
# The rust-engine-tests matrix must run the whole suite: every slice of the partition its command names.
function Test-GxEngineTestMatrix([string]$Workflow) {
    $block = Get-JobBlock $Workflow 'rust-engine-tests'
    if ($null -eq $block) { return $false }
    # `steps:` right after the axis leaves no room for an include or exclude.
    $matrix = [regex]::Match($block, "(?m)^      matrix:\r?\n        slice: \[(?<slices>[^\]]*)\]\r?\n    steps:")
    if (-not $matrix.Success) { return $false }
    $slices = @($matrix.Groups['slices'].Value -split ',' | ForEach-Object { $_.Trim() })
    if (($slices -join ',') -ne ((1..$slices.Count) -join ',')) { return $false }
    $inputs = "        env:`n          SLICE: `${{ matrix.slice }}/$($slices.Count)`n        run:"
    $command = 'cargo nextest run --manifest-path src/gx-engine/Cargo.toml --locked --profile ci --partition "slice:$env:SLICE"'
    $matching = @(Get-WorkflowSteps $block | Where-Object {
        if ($_ -match '(?m)^        (if|continue-on-error):') { return $false }
        $lines = @(Get-StepRunLines $_)
        $lines.Count -eq 1 -and $lines[0] -eq $command -and ($_ -replace '\r', '').Contains($inputs)
    })
    return $matching.Count -eq 1
}

Assert-Policy (Test-GxEngineTestMatrix $ci) 'the rust-engine-tests lane must run cargo nextest with the ci profile over every slice, as an unconditional step of its own.'
$nextestStep = '(?m)^        run: (cargo nextest run --manifest-path src/gx-engine/Cargo\.toml [^\r\n]*--partition [^\r\n]*)'
foreach ($mutation in @(
        @{ Name = 'a removed gx-engine nextest step'; Pattern = $nextestStep; Replacement = '        run: Write-Host skipped' },
        @{ Name = 'a gated gx-engine nextest step'; Pattern = '(?m)^(      - name: Test gx-engine\r?\n)(        shell: pwsh)'; Replacement = "`${1}        if: false`n`${2}" },
        @{ Name = 'a chained gx-engine nextest step'; Pattern = $nextestStep; Replacement = "        run: |`n          `$1`n          Write-Host done" },
        @{ Name = 'a gx-engine test matrix without a slice'; Pattern = 'slice: \[1, 2\]'; Replacement = 'slice: [1]' },
        @{ Name = 'a gx-engine partition with more slices than the matrix'; Pattern = '(SLICE: \$\{\{ matrix\.slice \}\})/2'; Replacement = '$1/3' },
        @{ Name = 'a gx-engine test matrix with an exclusion'; Pattern = '(?m)^(        slice: \[1, 2\]\r?\n)'; Replacement = "`$1        exclude:`n          - slice: 2`n" })) {
    $mutated = $ci -replace $mutation.Pattern, $mutation.Replacement
    Assert-Policy ($mutated -ne $ci) "mutation setup: $($mutation.Name) was not produced."
    Assert-Policy (-not (Test-GxEngineTestMatrix $mutated)) "$($mutation.Name) escaped the CI policy guard."
}
Assert-Policy ($ci -match '(?m)^        run: cargo test --doc --manifest-path src/gx-engine/Cargo.toml --locked\s*$') 'the gx-engine lane must run its doctests as a step of its own.'

function Test-GxEnginePythonTests([string]$Workflow) {
    $block = Get-JobBlock $Workflow 'rust-engine'
    if ($null -eq $block) { return $false }
    $matching = @(Get-WorkflowSteps $block | Where-Object {
        if ($_ -match '(?m)^        (if|continue-on-error):') { return $false }
        $lines = @(Get-StepRunLines $_)
        $lines.Count -eq 1 -and $lines[0] -eq 'python -m unittest discover -s src/gx-engine/scripts -v'
    })
    return $matching.Count -eq 1
}

Assert-Policy (Test-GxEnginePythonTests $ci) 'the rust-engine lane must run src/gx-engine/scripts Python unit tests as an unconditional step of its own.'
$withoutGxEnginePython = $ci -replace '(?m)^        run: python -m unittest discover -s src/gx-engine/scripts -v\s*$', '        run: Write-Host skipped'
Assert-Policy ($withoutGxEnginePython -ne $ci) 'mutation setup: gx-engine Python unit tests were not removed.'
Assert-Policy (-not (Test-GxEnginePythonTests $withoutGxEnginePython)) 'removing the gx-engine Python unit test step escaped the CI policy guard.'
$gatedGxEnginePython = $ci -replace '(?m)^(      - name: Test gx-engine Python scripts\r?\n)(        shell: pwsh)', "`${1}        if: false`n`${2}"
Assert-Policy ($gatedGxEnginePython -ne $ci) 'mutation setup: gx-engine Python unit tests were not gated.'
Assert-Policy (-not (Test-GxEnginePythonTests $gatedGxEnginePython)) 'gating the gx-engine Python unit test step escaped the CI policy guard.'
$chainedGxEnginePython = $ci -replace '(?m)^        run: (python -m unittest discover -s src/gx-engine/scripts -v)\s*$', "        run: |`n          `$1`n          Write-Host done"
Assert-Policy ($chainedGxEnginePython -ne $ci) 'mutation setup: gx-engine Python unit tests were not chained.'
Assert-Policy (-not (Test-GxEnginePythonTests $chainedGxEnginePython)) 'chaining another command into the gx-engine Python unit test step escaped the CI policy guard.'

function Test-GxEngineTdsSteps([string]$Workflow) {
    $block = Get-JobBlock $Workflow 'rust-engine'
    if ($null -eq $block) { return $false }
    $requiredCommands = @(
        'cargo clippy --manifest-path src/gx-engine/Cargo.toml --all-targets --locked --features tds -- -D warnings',
        'cargo nextest run --manifest-path src/gx-engine/Cargo.toml --lib --bins --locked --features tds --profile ci'
    )
    $steps = @(Get-WorkflowSteps $block)
    foreach ($command in $requiredCommands) {
        $matching = @($steps | Where-Object {
            if ($_ -match '(?m)^        (if|continue-on-error):') { return $false }
            $lines = @(Get-StepRunLines $_)
            $lines.Count -eq 1 -and $lines[0] -eq $command
        })
        if ($matching.Count -ne 1) { return $false }
    }
    return $true
}

Assert-Policy (Test-GxEngineTdsSteps $ci) 'the rust-engine lane must run the locked gx-engine tds clippy and library tests as unconditional standalone steps.'
$withoutGxEngineTdsClippy = $ci -replace '(?m)^        run: cargo clippy --manifest-path src/gx-engine/Cargo\.toml --all-targets --locked --features tds -- -D warnings\s*$', '        run: Write-Host skipped'
Assert-Policy ($withoutGxEngineTdsClippy -ne $ci) 'mutation setup: gx-engine tds clippy was not removed.'
Assert-Policy (-not (Test-GxEngineTdsSteps $withoutGxEngineTdsClippy)) 'removing the gx-engine tds clippy step escaped the CI policy guard.'
$gatedGxEngineTdsClippy = $ci -replace '(?m)^(      - name: Lint gx-engine \(tds\)\r?\n)(        shell: pwsh)', "`${1}        if: false`n`${2}"
Assert-Policy ($gatedGxEngineTdsClippy -ne $ci) 'mutation setup: gx-engine tds clippy was not gated.'
Assert-Policy (-not (Test-GxEngineTdsSteps $gatedGxEngineTdsClippy)) 'gating the gx-engine tds clippy step escaped the CI policy guard.'
$chainedGxEngineTdsClippy = $ci -replace '(?m)^        run: (cargo clippy --manifest-path src/gx-engine/Cargo\.toml --all-targets --locked --features tds -- -D warnings)\s*$', "        run: |`n          `$1`n          Write-Host done"
Assert-Policy ($chainedGxEngineTdsClippy -ne $ci) 'mutation setup: gx-engine tds clippy was not chained.'
Assert-Policy (-not (Test-GxEngineTdsSteps $chainedGxEngineTdsClippy)) 'chaining another command into the gx-engine tds clippy step escaped the CI policy guard.'

$withoutGxEngineTdsTests = $ci -replace '(?m)^        run: cargo nextest run --manifest-path src/gx-engine/Cargo\.toml --lib --bins --locked --features tds --profile ci\s*$', '        run: Write-Host skipped'
Assert-Policy ($withoutGxEngineTdsTests -ne $ci) 'mutation setup: gx-engine tds tests were not removed.'
Assert-Policy (-not (Test-GxEngineTdsSteps $withoutGxEngineTdsTests)) 'removing the gx-engine tds test step escaped the CI policy guard.'

# The tds feature is tested with the library and binary tests alone, so no other test may depend on it:
# no code outside src/udm is conditional on the feature, and no integration test selects the transport.
$gxEngine = Join-Path $root 'src/gx-engine'
$tdsOutsideUdm = @(Get-ChildItem -LiteralPath (Join-Path $gxEngine 'src'), (Join-Path $gxEngine 'tests') -Recurse -File -Filter '*.rs' | Where-Object {
    $relative = [IO.Path]::GetRelativePath($gxEngine, $_.FullName).Replace('\', '/')
    $relative -notlike 'src/udm/*' -and (Get-Content -LiteralPath $_.FullName -Raw) -match 'feature\s*=\s*"tds"|SQL_TRANSPORT'
})
Assert-Policy ($tdsOutsideUdm.Count -eq 0) "these files depend on the tds feature, which CI tests with --lib --bins only: $(@($tdsOutsideUdm | ForEach-Object { $_.Name }) -join ', ')"

function Test-NexusVsixContentVerification([string]$Workflow) {
    $block = Get-JobBlock $Workflow 'toolchain'
    if ($null -eq $block) { return $false }
    $steps = @(Get-WorkflowSteps $block)
    $packageIndex = -1
    $verifyIndices = @()
    for ($i = 0; $i -lt $steps.Count; $i++) {
        $step = $steps[$i]
        $lines = @(Get-StepRunLines $step)
        if ($step -match '(?m)^name:\s*Nexus IDE package\s*$' -and $lines -contains 'npm run package') {
            $packageIndex = $i
        }
        if ($step -match '(?m)^        (if|continue-on-error):') { continue }
        if ($step -notmatch '(?ms)^        env:\r?\n(?:          [^\r\n]+\r?\n)*          NEXUS_VSIX:\s*\S+') { continue }
        if ($lines.Count -eq 1 -and $lines[0] -eq 'node --test scripts/nexus-package.test.js') {
            $verifyIndices += $i
        }
    }
    return $packageIndex -ge 0 -and $verifyIndices.Count -eq 1 -and $verifyIndices[0] -gt $packageIndex
}

Assert-Policy (Test-NexusVsixContentVerification $ci) 'the toolchain lane must run scripts/nexus-package.test.js with NEXUS_VSIX set as an unconditional standalone step after Nexus IDE package.'
$withoutVsixContentCheck = $ci -replace '(?m)^        run: node --test scripts/nexus-package\.test\.js\s*$', '        run: Write-Host skipped'
Assert-Policy ($withoutVsixContentCheck -ne $ci) 'mutation setup: Nexus IDE VSIX content verification step was not removed.'
Assert-Policy (-not (Test-NexusVsixContentVerification $withoutVsixContentCheck)) 'removing the Nexus IDE VSIX content verification step escaped the CI policy guard.'
$gatedVsixContentCheck = $ci -replace '(?m)^(      - name: Verify Nexus IDE VSIX contents\r?\n)(        env:)', "`${1}        if: false`n`${2}"
Assert-Policy ($gatedVsixContentCheck -ne $ci) 'mutation setup: Nexus IDE VSIX content verification step was not gated.'
Assert-Policy (-not (Test-NexusVsixContentVerification $gatedVsixContentCheck)) 'gating the Nexus IDE VSIX content verification step escaped the CI policy guard.'
$withoutNexusVsixEnv = $ci -replace '(?m)^          NEXUS_VSIX:[^\r\n]*\r?\n', ''
Assert-Policy ($withoutNexusVsixEnv -ne $ci) 'mutation setup: NEXUS_VSIX env var was not dropped.'
Assert-Policy (-not (Test-NexusVsixContentVerification $withoutNexusVsixEnv)) 'dropping NEXUS_VSIX from the VSIX content verification step escaped the CI policy guard.'
$chainedVsixContentCheck = $ci -replace '(?m)^        run: (node --test scripts/nexus-package\.test\.js)\s*$', "        run: |`n          `$1`n          Write-Host done"
Assert-Policy ($chainedVsixContentCheck -ne $ci) 'mutation setup: Nexus IDE VSIX content verification step was not chained.'
Assert-Policy (-not (Test-NexusVsixContentVerification $chainedVsixContentCheck)) 'chaining another command into the Nexus IDE VSIX content verification step escaped the CI policy guard.'

function Test-DotnetReleaseBuildSteps([string]$Workflow) {
    $block = Get-JobBlock $Workflow 'dotnet-release'
    if ($null -eq $block) { return $false }
    $requiredCommands = @(
        'dotnet build src/GxMcp.Gateway.Tests/GxMcp.Gateway.Tests.csproj -c Release --nologo',
        'dotnet build src/GxMcp.Benchmarks/GxMcp.Benchmarks.csproj -c Release --nologo'
    )
    $steps = @(Get-WorkflowSteps $block)
    foreach ($command in $requiredCommands) {
        $matching = @($steps | Where-Object {
            if ($_ -match '(?m)^        (if|continue-on-error):') { return $false }
            $lines = @(Get-StepRunLines $_)
            $lines.Count -eq 1 -and $lines[0] -eq $command
        })
        if ($matching.Count -ne 1) { return $false }
    }
    return $true
}

Assert-Policy (Test-DotnetReleaseBuildSteps $ci) 'the dotnet-release lane must build GxMcp.Gateway.Tests and GxMcp.Benchmarks in Release mode as unconditional standalone steps.'
$withoutGatewayTestsRelease = $ci -replace '(?m)^        run: dotnet build src/GxMcp\.Gateway\.Tests/GxMcp\.Gateway\.Tests\.csproj -c Release --nologo\s*$', '        run: Write-Host skipped'
Assert-Policy ($withoutGatewayTestsRelease -ne $ci) 'mutation setup: GxMcp.Gateway.Tests Release build was not removed.'
Assert-Policy (-not (Test-DotnetReleaseBuildSteps $withoutGatewayTestsRelease)) 'removing the GxMcp.Gateway.Tests Release build step escaped the CI policy guard.'
$gatedGatewayTestsRelease = $ci -replace '(?m)^(      - name: Build Gateway tests \(Release\)\r?\n)(        shell: pwsh)', "`${1}        if: false`n`${2}"
Assert-Policy ($gatedGatewayTestsRelease -ne $ci) 'mutation setup: GxMcp.Gateway.Tests Release build was not gated.'
Assert-Policy (-not (Test-DotnetReleaseBuildSteps $gatedGatewayTestsRelease)) 'gating the GxMcp.Gateway.Tests Release build step escaped the CI policy guard.'
$chainedGatewayTestsRelease = $ci -replace '(?m)^        run: (dotnet build src/GxMcp\.Gateway\.Tests/GxMcp\.Gateway\.Tests\.csproj -c Release --nologo)\s*$', "        run: |`n          `$1`n          Write-Host done"
Assert-Policy ($chainedGatewayTestsRelease -ne $ci) 'mutation setup: GxMcp.Gateway.Tests Release build was not chained.'
Assert-Policy (-not (Test-DotnetReleaseBuildSteps $chainedGatewayTestsRelease)) 'chaining another command into the GxMcp.Gateway.Tests Release build step escaped the CI policy guard.'
$withoutBenchmarksRelease = $ci -replace '(?m)^        run: dotnet build src/GxMcp\.Benchmarks/GxMcp\.Benchmarks\.csproj -c Release --nologo\s*$', '        run: Write-Host skipped'
Assert-Policy ($withoutBenchmarksRelease -ne $ci) 'mutation setup: GxMcp.Benchmarks Release build was not removed.'
Assert-Policy (-not (Test-DotnetReleaseBuildSteps $withoutBenchmarksRelease)) 'removing the GxMcp.Benchmarks Release build step escaped the CI policy guard.'
$gatedBenchmarksRelease = $ci -replace '(?m)^(      - name: Build Benchmarks \(Release\)\r?\n)(        shell: pwsh)', "`${1}        if: false`n`${2}"
Assert-Policy ($gatedBenchmarksRelease -ne $ci) 'mutation setup: GxMcp.Benchmarks Release build was not gated.'
Assert-Policy (-not (Test-DotnetReleaseBuildSteps $gatedBenchmarksRelease)) 'gating the GxMcp.Benchmarks Release build step escaped the CI policy guard.'
$chainedBenchmarksRelease = $ci -replace '(?m)^        run: (dotnet build src/GxMcp\.Benchmarks/GxMcp\.Benchmarks\.csproj -c Release --nologo)\s*$', "        run: |`n          `$1`n          Write-Host done"
Assert-Policy ($chainedBenchmarksRelease -ne $ci) 'mutation setup: GxMcp.Benchmarks Release build was not chained.'
Assert-Policy (-not (Test-DotnetReleaseBuildSteps $chainedBenchmarksRelease)) 'chaining another command into the GxMcp.Benchmarks Release build step escaped the CI policy guard.'

# Every Rust lane must use SHA-pinned Swatinem/rust-cache with explicit workspace
# paths and cache-bin: false, and must not cache unpruned target/ directories or
# hash **/*.rs with raw actions/cache.
function Test-RustCachePolicy([string]$Workflow) {
    $errors = @()
    $expectedWorkspaces = [ordered]@{
        'rust'            = 'src/gxwire -> target'
        'rust-engine'     = 'src/gx-engine -> target'
        'rust-engine-tests' = 'src/gx-engine -> target'
    }
    foreach ($job in $expectedWorkspaces.Keys) {
        $block = Get-JobBlock $Workflow $job
        if ($null -eq $block) { $errors += "job $job is missing"; continue }
        $expectedWorkspace = $expectedWorkspaces[$job]
        $steps = @(Get-WorkflowSteps $block)
        $rustCacheSteps = @($steps | Where-Object { $_ -match '(?m)^        uses:\s*Swatinem/rust-cache@' })
        if ($rustCacheSteps.Count -ne 1) {
            $errors += "$job must define exactly one Swatinem/rust-cache step (found $($rustCacheSteps.Count))"
        } else {
            $step = $rustCacheSteps[0]
            $usesMatch = [regex]::Match($step, '(?m)^        uses:\s*Swatinem/rust-cache@(?<ref>[^\s#]+)\s*(?:#.*)?$')
            if (-not $usesMatch.Success -or $usesMatch.Groups['ref'].Value -notmatch '^[0-9a-f]{40}$') {
                $foundRef = if ($usesMatch.Success) { $usesMatch.Groups['ref'].Value } else { '<missing>' }
                $errors += "$job must pin Swatinem/rust-cache to a 40-character commit SHA (found '$foundRef')"
            }
            if ($step -match '(?m)^        (if|continue-on-error):') {
                $errors += "$job Swatinem/rust-cache step must run unconditionally"
            }
            if ($step -notmatch "(?m)^          workspaces:\s*$([regex]::Escape($expectedWorkspace))\s*(?:#.*)?$") {
                $errors += "$job Swatinem/rust-cache step must declare workspaces: $expectedWorkspace"
            }
            if ($step -notmatch '(?m)^          cache-bin:\s*false\s*(?:#.*)?$') {
                $errors += "$job Swatinem/rust-cache step must set cache-bin: false"
            }
        }
        foreach ($step in $steps) {
            if ($step -notmatch '(?m)^        uses:\s*actions/cache@') { continue }
            $uncommented = ($step -split '\r?\n' | Where-Object { $_ -notmatch '^\s*#' }) -join "`n"
            if ($uncommented -match '(?m)^\s*[^\r\n]*(?:/|\\|^)target/?\s*$') {
                $errors += "$job must not cache target/ with actions/cache"
            }
            if ($uncommented -match '\*\*/\*\.rs') {
                $errors += "$job must not hash **/*.rs with actions/cache"
            }
        }
    }
    return $errors
}

Assert-Policy (@(Test-RustCachePolicy $ci).Count -eq 0) ('Rust cache policy: ' + (@(Test-RustCachePolicy $ci) -join '; '))

# Mutations: removing Swatinem/rust-cache, using a floating tag, omitting workspaces or cache-bin,
# gating the step, or restoring actions/cache with target/ or **/*.rs keys must fail.
$withoutRustCache = $ci -replace '(?ms)^      - name: Cache [^\r\n]*Rust dependencies\r?\n(?:        [^\r\n]*\r?\n)+', ''
Assert-Policy ($withoutRustCache -ne $ci) 'mutation setup: Swatinem/rust-cache steps were not removed.'
Assert-Policy (@(Test-RustCachePolicy $withoutRustCache | Where-Object { $_ -like '*must define exactly one Swatinem/rust-cache step*' }).Count -eq 3) 'removing Swatinem/rust-cache was not detected.'

$floatingRustCacheTag = $ci -replace 'Swatinem/rust-cache@[0-9a-f]{40}', 'Swatinem/rust-cache@v2'
Assert-Policy ($floatingRustCacheTag -ne $ci) 'mutation setup: Swatinem/rust-cache SHA was not replaced with a floating tag.'
Assert-Policy (@(Test-RustCachePolicy $floatingRustCacheTag | Where-Object { $_ -like '*40-character commit SHA*' }).Count -eq 3) 'a floating Swatinem/rust-cache tag was not detected.'

$withoutWorkspaces = $ci -replace '(?m)^          workspaces: [^\r\n]*\r?\n', ''
Assert-Policy ($withoutWorkspaces -ne $ci) 'mutation setup: workspaces input was not removed.'
Assert-Policy (@(Test-RustCachePolicy $withoutWorkspaces | Where-Object { $_ -like '*must declare workspaces:*' }).Count -eq 3) 'omitting workspaces from Swatinem/rust-cache was not detected.'

$withoutCacheBin = $ci -replace '(?m)^          cache-bin: false\r?\n', ''
Assert-Policy ($withoutCacheBin -ne $ci) 'mutation setup: cache-bin: false was not removed.'
Assert-Policy (@(Test-RustCachePolicy $withoutCacheBin | Where-Object { $_ -like '*must set cache-bin: false*' }).Count -eq 3) 'omitting cache-bin: false from Swatinem/rust-cache was not detected.'

$gatedRustCache = $ci -replace '(?m)^(      - name: Cache [^\r\n]*Rust dependencies\r?\n)(        uses: Swatinem/rust-cache@)', "`${1}        if: false`n`${2}"
Assert-Policy ($gatedRustCache -ne $ci) 'mutation setup: Swatinem/rust-cache steps were not gated.'
Assert-Policy (@(Test-RustCachePolicy $gatedRustCache | Where-Object { $_ -like '*must run unconditionally*' }).Count -eq 3) 'gating Swatinem/rust-cache was not detected.'

$restoredRawCache = $ci -replace '(?m)^(      - name: Check gxwire formatting\r?\n)', @"
      - name: Cache gxwire dependencies and build outputs
        uses: actions/cache@55cc8345863c7cc4c66a329aec7e433d2d1c52a9 # v6.1.0
        with:
          path: |
            ~/.cargo/registry
            src/gxwire/target
          key: gxwire-`${{ runner.os }}-`${{ hashFiles('src/gxwire/**/*.rs') }}

`$1
"@
Assert-Policy ($restoredRawCache -ne $ci) 'mutation setup: raw actions/cache step was not injected.'
$restoredRawCacheErrors = @(Test-RustCachePolicy $restoredRawCache)
Assert-Policy (@($restoredRawCacheErrors | Where-Object { $_ -like '*must not cache target/ with actions/cache*' }).Count -eq 1) 'caching target/ with actions/cache was not detected.'
Assert-Policy (@($restoredRawCacheErrors | Where-Object { $_ -like '*must not hash **/*.rs with actions/cache*' }).Count -eq 1) 'hashing **/*.rs with actions/cache was not detected.'

# ---- CI time budget ---------------------------------------------------------
# CI wall time is a budget (CODING_STANDARDS.md, CI time budget). Every job declares a
# ceiling, and each test lane enforces a per-test limit, so a slow or hung test fails
# where it was added instead of silently growing every later run.
function Test-CiTimeBudget([string]$Workflow, [string]$NextestConfig) {
    $errors = @()
    foreach ($job in (Get-JobNames $Workflow)) {
        $block = Get-JobBlock $Workflow $job
        $timeout = [regex]::Match($block, '(?m)^    timeout-minutes:\s*(?<m>\d+)\s*$')
        if (-not $timeout.Success) { $errors += "job $job declares no timeout-minutes"; continue }
        $hosted = $block -notmatch '(?m)^    runs-on:\s*\[self-hosted'
        if ($hosted -and [int]$timeout.Groups['m'].Value -gt 30) { $errors += "hosted job $job allows $($timeout.Groups['m'].Value) minutes; the ceiling is 30" }
    }
    $dotnet = Get-JobBlock $Workflow 'dotnet'
    if ($null -eq $dotnet -or $dotnet -notmatch 'assert-test-durations\.ps1') { $errors += 'the dotnet lane must assert the per-test time budget (assert-test-durations.ps1)' }
    if ($NextestConfig -notmatch '(?ms)^\[profile\.ci\].*?^slow-timeout\s*=\s*\{[^}]*terminate-after\s*=\s*\d+') { $errors += 'the nextest ci profile must kill a test that exceeds its slow-timeout (terminate-after)' }
    return $errors
}

$nextestConfig = Get-Content -LiteralPath (Join-Path $root 'src/gx-engine/.config/nextest.toml') -Raw
Assert-Policy (@(Test-CiTimeBudget $ci $nextestConfig).Count -eq 0) ('CI time budget: ' + (@(Test-CiTimeBudget $ci $nextestConfig) -join '; '))
$timeBudget = Get-Content -LiteralPath (Join-Path $ciScripts 'test-time-budget.json') -Raw | ConvertFrom-Json
Assert-Policy ($timeBudget.dotnetTestSeconds -gt 0 -and $timeBudget.dotnetTestSeconds -le 30 -and $timeBudget.releaseScriptSeconds -gt 0 -and $timeBudget.releaseScriptSeconds -le 180) 'test-time-budget.json budgets must stay positive and tight (dotnet <= 30s per test, release scripts <= 180s each).'
foreach ($group in @('dotnet', 'releaseScripts')) {
    foreach ($entry in @($timeBudget.exceptions.$group.PSObject.Properties)) {
        Assert-Policy (([string]$entry.Value).Trim().Length -ge 20) "time budget exception '$($entry.Name)' must explain why it cannot be faster."
    }
}

# Mutations: the time-budget checks above must be able to fail.
$noTimeout = $ci -replace '(?m)^    timeout-minutes: 5\r?\n', ''
Assert-Policy ($noTimeout -ne $ci) 'mutation setup: a job timeout was not removed.'
Assert-Policy (@(@(Test-CiTimeBudget $noTimeout $nextestConfig) -like 'job changes declares no timeout-minutes').Count -eq 1) 'a job without timeout-minutes was not detected.'
$longTimeout = $ci -replace '(?m)^    timeout-minutes: 20$', '    timeout-minutes: 90'
Assert-Policy (@(@(Test-CiTimeBudget $longTimeout $nextestConfig) -like 'hosted job dotnet allows 90*').Count -eq 1) 'a hosted job above the 30-minute ceiling was not detected.'
$noDurationGate = $ci -replace 'assert-test-durations\.ps1', 'removed.ps1'
Assert-Policy (@(@(Test-CiTimeBudget $noDurationGate $nextestConfig) -like '*assert-test-durations*').Count -eq 1) 'a dotnet lane without the per-test budget was not detected.'
$noTerminate = $nextestConfig -replace 'terminate-after\s*=\s*\d+', ''
Assert-Policy (@(@(Test-CiTimeBudget $ci $noTerminate) -like '*terminate-after*').Count -eq 1) 'a nextest profile that never kills a slow test was not detected.'
Assert-Policy ($ci -match '(?m)^        run: cargo clippy --manifest-path src/gx-engine/Cargo.toml --all-targets( --locked)? -- -D warnings\s*$') 'the gx-engine lint must be a step of its own (-D warnings).'
$mergedCargo = [regex]::Replace($ci, '(?m)^        run: (cargo clippy [^\r\n]+)\r?\n', [System.Text.RegularExpressions.MatchEvaluator] {
    param($match)
    "        run: |`n          $($match.Groups[1].Value)`n          cargo fmt --manifest-path src/gx-engine/Cargo.toml --check`n"
})
Assert-Policy ($mergedCargo -ne $ci) 'mutation setup: clippy and fmt were not merged.'
Assert-Policy (@(Test-NativeCommandExitCodes $mergedCargo).Count -gt 0) 'two cargo commands in one step without an exit-code check were not detected.'
$guardedCargo = $mergedCargo -replace '(?m)^(          cargo clippy [^\r\n]+)\r?\n', "`$1`n          if (`$LASTEXITCODE -ne 0) { throw 'clippy failed' }`n"
Assert-Policy ($guardedCargo -ne $mergedCargo) 'mutation setup: the exit-code check was not added.'
Assert-Policy (@(Test-NativeCommandExitCodes $guardedCargo).Count -eq 0) 'an explicit $LASTEXITCODE check after the first cargo command must satisfy the rule.'

# Publication workflow: gate precedes every trust decision, nothing can bypass it,
# no `${{ ... }}` expression is interpolated inside any `run:` block, and only the
# downstream `publish` job holds `id-token: write` after `needs: [verify]`.
function Get-StepRawRunLines([string]$Step) {
    $lines = @($Step -split '\r?\n')
    for ($i = 0; $i -lt $lines.Count; $i++) {
        $matched = if ($i -eq 0) { $lines[$i] -match '^(?:        )?run:\s*(?<inline>.*)$' } else { $lines[$i] -match '^        run:\s*(?<inline>.*)$' }
        if (-not $matched) { continue }
        $inline = $Matches['inline'].Trim()
        $body = @()
        if ($inline -and $inline -notmatch '^[|>][-+]?$') { $body += $inline }
        for ($j = $i + 1; $j -lt $lines.Count; $j++) {
            if ($lines[$j].Trim() -and $lines[$j] -notmatch '^          ') { break }
            $body += $lines[$j]
        }
        return @($body)
    }
    return @()
}

function Test-WorkflowRunExpressions([string]$Workflow, [string]$WorkflowName = 'workflow') {
    $errors = @()
    foreach ($step in (Get-WorkflowSteps $Workflow)) {
        $nameMatch = [regex]::Match($step, '(?m)^name:\s*(?<n>.+?)\s*$')
        $name = if ($nameMatch.Success) { $nameMatch.Groups['n'].Value } else { '<unnamed>' }
        foreach ($line in (Get-StepRawRunLines $step)) {
            if ($line -match '\$\{\{') {
                $errors += "$WorkflowName step '$name' interpolates a GitHub expression inside run: $($line.Trim())"
            }
        }
    }
    return $errors
}

function Test-ReleaseWorkflowExpressions([string]$Workflow) {
    return @(Test-WorkflowRunExpressions $Workflow 'release.yml')
}

function Test-WorkflowTopLevelPermissions([string]$Workflow, [string]$WorkflowName = 'workflow') {
    $errors = @()
    $jobsMatch = [regex]::Match($Workflow, '(?m)^jobs:\s*$')
    if (-not $jobsMatch.Success) { return @("$WorkflowName has no jobs section") }
    $header = $Workflow.Substring(0, $jobsMatch.Index)
    if ($header -match '(?m)^permissions:\s*\{\s*\}\s*(?:#.*)?$') {
        return $errors
    }
    $rootPerms = [regex]::Match($header, '(?ms)^permissions:\s*(?:#[^\r\n]*)?\r?\n(?<body>(?:(?:  [^\r\n]+|[ \t]*)\r?\n?)*)')
    if (-not $rootPerms.Success) {
        return @("$WorkflowName must declare top-level read-only or empty permissions")
    }
    $entries = @($rootPerms.Groups['body'].Value -split '\r?\n' | Where-Object { $_.Trim() -and $_.Trim() -notmatch '^#' })
    if ($entries.Count -eq 0) {
        return @("$WorkflowName top-level permissions block has no entries; use 'permissions: {}'")
    }
    foreach ($entry in $entries) {
        if ($entry -notmatch '^  [A-Za-z0-9_-]+:\s*(read|none)\s*(?:#.*)?$') {
            $errors += "$WorkflowName top-level permissions must be read-only or empty (found: $($entry.Trim()))"
        }
    }
    return $errors
}

function Test-WorkflowJobTimeouts([string]$Workflow, [string]$WorkflowName = 'workflow') {
    $errors = @()
    $jobs = @(Get-JobNames $Workflow)
    if ($jobs.Count -eq 0) { return @("$WorkflowName declares no jobs") }
    foreach ($job in $jobs) {
        $block = Get-JobBlock $Workflow $job
        $timeout = [regex]::Match($block, '(?m)^    timeout-minutes:\s*(?<m>\d+)\s*(?:#.*)?$')
        if (-not $timeout.Success -or [int]$timeout.Groups['m'].Value -le 0) {
            $errors += "$WorkflowName job $job declares no timeout-minutes"
            continue
        }
        $hosted = ($block -notmatch '(?m)^    runs-on:\s*\[?\s*self-hosted\b') -and
            ($block -notmatch '(?ms)^    runs-on:\s*\r?\n(?:      -\s*[^\r\n]+\r?\n)*      -\s*self-hosted\b')
        if ($hosted -and [int]$timeout.Groups['m'].Value -gt 30) {
            $errors += "$WorkflowName hosted job $job allows $($timeout.Groups['m'].Value) minutes; the ceiling is 30"
        }
    }
    return $errors
}

function Test-ReleaseWorkflowPermissions([string]$Workflow) {
    $errors = @()
    $jobsIndex = $Workflow.IndexOf("`njobs:")
    if ($jobsIndex -lt 0) { return @('release.yml has no jobs section') }
    $header = $Workflow.Substring(0, $jobsIndex)
    $rootPerms = [regex]::Match($header, '(?ms)^permissions:\s*\r?\n(?<body>(?:  [^\r\n]+\r?\n?)*)')
    if (-not $rootPerms.Success) {
        $errors += 'release.yml must declare top-level permissions'
    } else {
        $rootBody = $rootPerms.Groups['body'].Value
        if ($rootBody -match '(?m)^  id-token\s*:') { $errors += 'top-level permissions must not grant id-token' }
        if ($rootBody -match '(?m)^  [A-Za-z0-9_-]+:\s*write\s*$') { $errors += 'top-level permissions must be read-only' }
        if ($rootBody -notmatch '(?m)^  contents:\s*read\s*$') { $errors += 'top-level permissions must grant contents: read' }
    }

    $jobs = Get-JobNames $Workflow
    foreach ($job in $jobs) {
        $block = Get-JobBlock $Workflow $job
        if ($job -ne 'publish' -and $block -match '(?m)^\s*id-token:\s*write\s*$') {
            $errors += "job $job must not grant id-token: write"
        }
    }

    $verifyJob = Get-JobBlock $Workflow 'verify'
    if ($null -eq $verifyJob) {
        $errors += 'job verify is missing'
    } else {
        $verifyPerms = [regex]::Match($verifyJob, '(?ms)^    permissions:\s*\r?\n(?<body>(?:      [^\r\n]+\r?\n?)*)')
        if (-not $verifyPerms.Success) {
            $errors += 'verify job must declare permissions'
        } else {
            $vp = $verifyPerms.Groups['body'].Value
            if ($vp -notmatch '(?m)^      contents:\s*read\s*$') { $errors += 'verify job needs contents: read' }
            if ($vp -notmatch '(?m)^      checks:\s*read\s*$') { $errors += 'verify job needs checks: read' }
            if ($vp -match '(?m)^      [A-Za-z0-9_-]+:\s*write\s*$') { $errors += 'verify job permissions must be read-only' }
        }
    }

    $publishJob = Get-JobBlock $Workflow 'publish'
    if ($null -eq $publishJob) {
        $errors += 'job publish is missing'
    } else {
        if ((Get-JobNeeds $Workflow 'publish') -notcontains 'verify') {
            $errors += 'publish job must declare needs: [verify]'
        }
        if ($publishJob -notmatch "(?m)^    if:\s*(?:\$\{\{\s*)?needs\.verify\.outputs\.already_published == 'false'(?:\s*\}\})?\s*$") {
            $errors += "publish job must run only when needs.verify.outputs.already_published == 'false'"
        }
        $publishPerms = [regex]::Match($publishJob, '(?ms)^    permissions:\s*\r?\n(?<body>(?:      [^\r\n]+\r?\n?)*)')
        if (-not $publishPerms.Success) {
            $errors += 'publish job must declare permissions'
        } else {
            $pp = $publishPerms.Groups['body'].Value
            if ($pp -notmatch '(?m)^      contents:\s*read\s*$') { $errors += 'publish job needs contents: read' }
            if ($pp -notmatch '(?m)^      id-token:\s*write\s*$') { $errors += 'publish job needs id-token: write' }
        }
    }
    return $errors
}

Assert-Policy (@(Test-ReleaseWorkflowExpressions $release).Count -eq 0) ('release.yml expressions: ' + (@(Test-ReleaseWorkflowExpressions $release) -join '; '))
Assert-Policy (@(Test-ReleaseWorkflowPermissions $release).Count -eq 0) ('release.yml permissions: ' + (@(Test-ReleaseWorkflowPermissions $release) -join '; '))

# Mutations: expression-binding and OIDC isolation checks must be able to fail.
$exprInRun = $release -replace 'TAG="\$RAW_TAG"', 'TAG="${{ github.event.release.tag_name || inputs.tag }}"'
Assert-Policy ($exprInRun -ne $release) 'mutation setup: expression was not reintroduced into run:.'
Assert-Policy (@(Test-ReleaseWorkflowExpressions $exprInRun).Count -gt 0) 'direct ${{ ... }} interpolation inside a release.yml run: block was not detected.'

$rootIdToken = $release -replace '(?m)^(permissions:\r?\n  contents: read\r?\n)', "`$1  id-token: write`n"
Assert-Policy ($rootIdToken -ne $release) 'mutation setup: root id-token: write was not added.'
Assert-Policy (@(Test-ReleaseWorkflowPermissions $rootIdToken) -contains 'top-level permissions must not grant id-token') 'top-level id-token: write was not detected.'

$verifyIdToken = $release -replace '(?m)^(      checks: read\r?\n)', "`$1      id-token: write`n"
Assert-Policy ($verifyIdToken -ne $release) 'mutation setup: verify id-token: write was not added.'
Assert-Policy (@(Test-ReleaseWorkflowPermissions $verifyIdToken) -contains 'job verify must not grant id-token: write') 'id-token: write on verify job was not detected.'

$publishNoNeeds = $release -replace '(?m)^    needs: \[verify\]\r?\n', ''
Assert-Policy ($publishNoNeeds -ne $release) 'mutation setup: publish needs: [verify] was not removed.'
Assert-Policy (@(Test-ReleaseWorkflowPermissions $publishNoNeeds) -contains 'publish job must declare needs: [verify]') 'publish job without needs: [verify] was not detected.'

$publishUnconditional = $release -replace "(?m)^    if: \$\{\{ needs\.verify\.outputs\.already_published == 'false' \}\}\r?\n", ''
Assert-Policy ($publishUnconditional -ne $release) 'mutation setup: publish already_published guard was not removed.'
Assert-Policy (@(Test-ReleaseWorkflowPermissions $publishUnconditional) -contains "publish job must run only when needs.verify.outputs.already_published == 'false'") 'publish job without already_published guard was not detected.'

$verifyJobBlock = Get-JobBlock $release 'verify'
$publishJobBlock = Get-JobBlock $release 'publish'
$gateIndex = $verifyJobBlock.IndexOf('name: Verify release commit identity and required checks')
Assert-Policy ($gateIndex -ge 0) 'release.yml verify job must verify the release commit identity and required checks.'
Assert-Policy ($verifyJobBlock.IndexOf('name: Resolve release commit') -lt $gateIndex) 'the gate must run on the resolved release commit.'
Assert-Policy ($verifyJobBlock.IndexOf('name: Download release artifacts') -gt $gateIndex) "the gate must precede 'name: Download release artifacts'."
Assert-Policy ($verifyJobBlock -match 'verify-release-commit\.ps1') 'release.yml verify job must call verify-release-commit.ps1.'
Assert-Policy ($verifyJobBlock -match '(?ms)fetch-depth:\s*0') 'the release verify checkout needs full history for the main-ancestry proof.'
Assert-Policy ($publishJobBlock.IndexOf('name: Upgrade npm for Trusted Publishing') -ge 0) 'release.yml publish job must upgrade npm for Trusted Publishing.'
Assert-Policy ($publishJobBlock.IndexOf('name: Publish to npm with provenance') -gt $publishJobBlock.IndexOf('name: Upgrade npm for Trusted Publishing')) 'publish job must upgrade npm before publishing with provenance.'
$dispatchInputs = [regex]::Match($release, '(?ms)workflow_dispatch:\s*\n\s*inputs:\s*\n(?<body>.*?)(?=^permissions:)').Groups['body'].Value
$inputNames = @([regex]::Matches($dispatchInputs, '(?m)^      ([A-Za-z0-9_-]+):\s*$') | ForEach-Object { $_.Groups[1].Value })
Assert-Policy ($inputNames.Count -gt 0 -and (@($inputNames | Where-Object { $_ -ne 'tag' }).Count -eq 0)) "workflow_dispatch may only accept the tag (found: $($inputNames -join ', ')); no skip/force/bypass input."
$gateStep = @(Get-WorkflowSteps $verifyJobBlock | Where-Object { $_ -match '(?m)^name:\s*Verify release commit identity and required checks\s*$' })
Assert-Policy ($gateStep.Count -eq 1) 'release.yml verify job must define exactly one commit gate step.'
Assert-Policy ($gateStep[0] -notmatch '(?m)^\s*if:') 'the release gate step must be unconditional.'
$verifier = Get-Content -LiteralPath (Join-Path $ciScripts 'verify-release-commit.ps1') -Raw
Assert-Policy ($verifier -notmatch '(?i)\b(skip|bypass|force|override)\b\s*[\]=)]') 'the release verifier must not expose a bypass switch.'

# ---- All-workflow hardening -------------------------------------------------
# Every workflow under .github/workflows/ must declare read-only or empty top-level
# permissions, declare explicit timeout-minutes on every job (<= 30 for hosted jobs),
# and avoid interpolating ${{ ... }} expressions directly inside run: blocks.
$workflowFiles = @(Get-ChildItem -LiteralPath (Join-Path $root '.github/workflows') -Filter '*.yml')
Assert-Policy ($workflowFiles.Count -ge 7) "expected all repository workflows under .github/workflows/, found $($workflowFiles.Count)."
foreach ($workflowFile in $workflowFiles) {
    $text = Get-Content -LiteralPath $workflowFile.FullName -Raw
    $permErrors = @(Test-WorkflowTopLevelPermissions $text $workflowFile.Name)
    Assert-Policy ($permErrors.Count -eq 0) ("$($workflowFile.Name) permissions: " + ($permErrors -join '; '))
    $timeoutErrors = @(Test-WorkflowJobTimeouts $text $workflowFile.Name)
    Assert-Policy ($timeoutErrors.Count -eq 0) ("$($workflowFile.Name) timeouts: " + ($timeoutErrors -join '; '))
    $exprErrors = @(Test-WorkflowRunExpressions $text $workflowFile.Name)
    Assert-Policy ($exprErrors.Count -eq 0) ("$($workflowFile.Name) run expressions: " + ($exprErrors -join '; '))
}

# Mutations: all-workflow permission, timeout, and run-expression guards must be able to fail.
$prCommentWorkflow = Get-Content -LiteralPath (Join-Path $root '.github/workflows/pr-merged-issue-comment.yml') -Raw
$prCommentJob = Get-JobBlock $prCommentWorkflow 'comment'
Assert-Policy ($null -ne $prCommentJob -and $prCommentJob -match '(?ms)^    permissions:\s*\r?\n      issues:\s*write\s*$') 'pr-merged-issue-comment.yml must scope issues: write to the comment job.'

$topLevelIssuesWrite = $prCommentWorkflow -replace '(?m)^permissions:\s*\{\s*\}\s*$', "permissions:`n  issues: write"
Assert-Policy ($topLevelIssuesWrite -ne $prCommentWorkflow) 'mutation setup: top-level issues: write was not reintroduced.'
Assert-Policy (@(Test-WorkflowTopLevelPermissions $topLevelIssuesWrite 'pr-merged-issue-comment.yml' | Where-Object { $_ -like '*read-only or empty*issues: write*' }).Count -eq 1) 'top-level issues: write was not detected.'

$missingTopLevelPerms = $prCommentWorkflow -replace '(?m)^permissions:\s*\{\s*\}\r?\n', ''
Assert-Policy ($missingTopLevelPerms -ne $prCommentWorkflow) 'mutation setup: top-level permissions was not removed.'
Assert-Policy (@(Test-WorkflowTopLevelPermissions $missingTopLevelPerms 'pr-merged-issue-comment.yml').Count -gt 0) 'missing top-level permissions was not detected.'

$prCommentNoTimeout = $prCommentWorkflow -replace '(?m)^    timeout-minutes: 10\r?\n', ''
Assert-Policy ($prCommentNoTimeout -ne $prCommentWorkflow) 'mutation setup: pr-merged-issue-comment.yml timeout was not removed.'
Assert-Policy (@(Test-WorkflowJobTimeouts $prCommentNoTimeout 'pr-merged-issue-comment.yml' | Where-Object { $_ -like '*job comment declares no timeout-minutes*' }).Count -eq 1) 'missing timeout on pr-merged-issue-comment.yml comment job was not detected.'

$releaseVerifyNoTimeout = $release -replace '(?m)^    timeout-minutes: 25\r?\n', ''
Assert-Policy ($releaseVerifyNoTimeout -ne $release) 'mutation setup: release.yml verify timeout was not removed.'
Assert-Policy (@(Test-WorkflowJobTimeouts $releaseVerifyNoTimeout 'release.yml' | Where-Object { $_ -like '*job verify declares no timeout-minutes*' }).Count -eq 1) 'missing timeout on release.yml verify job was not detected.'

$releasePublishNoTimeout = $release -replace '(?m)^    timeout-minutes: 15\r?\n', ''
Assert-Policy ($releasePublishNoTimeout -ne $release) 'mutation setup: release.yml publish timeout was not removed.'
Assert-Policy (@(Test-WorkflowJobTimeouts $releasePublishNoTimeout 'release.yml' | Where-Object { $_ -like '*job publish declares no timeout-minutes*' }).Count -eq 1) 'missing timeout on release.yml publish job was not detected.'

$pluginSecurityWorkflow = Get-Content -LiteralPath (Join-Path $root '.github/workflows/plugin-security.yml') -Raw
$pluginScanNoTimeout = $pluginSecurityWorkflow -replace '(?m)^    timeout-minutes: 15\r?\n', ''
Assert-Policy ($pluginScanNoTimeout -ne $pluginSecurityWorkflow) 'mutation setup: plugin-security.yml scan timeout was not removed.'
Assert-Policy (@(Test-WorkflowJobTimeouts $pluginScanNoTimeout 'plugin-security.yml' | Where-Object { $_ -like '*job scan declares no timeout-minutes*' }).Count -eq 1) 'missing timeout on plugin-security.yml scan job was not detected.'

$pluginScanTooLong = $pluginSecurityWorkflow -replace '(?m)^    timeout-minutes: 15$', '    timeout-minutes: 60'
Assert-Policy ($pluginScanTooLong -ne $pluginSecurityWorkflow) 'mutation setup: plugin-security.yml scan timeout was not increased.'
Assert-Policy (@(Test-WorkflowJobTimeouts $pluginScanTooLong 'plugin-security.yml' | Where-Object { $_ -like '*hosted job scan allows 60 minutes*' }).Count -eq 1) 'hosted job timeout above 30 minutes on auxiliary workflow was not detected.'

$liveSmokeWorkflow = Get-Content -LiteralPath (Join-Path $root '.github/workflows/live-smoke.yml') -Raw
Assert-Policy (@(Test-WorkflowJobTimeouts $liveSmokeWorkflow 'live-smoke.yml').Count -eq 0) 'self-hosted live-smoke.yml job with 60-minute timeout must remain allowed.'

$pluginRunnerTempExpr = $pluginSecurityWorkflow.Replace('cat "$RUNNER_TEMP/hol-plugin-scan.json"', 'cat "${{ runner.temp }}/hol-plugin-scan.json"')
Assert-Policy ($pluginRunnerTempExpr -ne $pluginSecurityWorkflow) 'mutation setup: runner.temp expression was not reintroduced in plugin-security.yml.'
Assert-Policy (@(Test-WorkflowRunExpressions $pluginRunnerTempExpr 'plugin-security.yml' | Where-Object { $_ -like '*interpolates a GitHub expression inside run*' }).Count -eq 1) 'inline runner.temp expression inside plugin-security.yml run: was not detected.'

$npmAuditWorkflow = Get-Content -LiteralPath (Join-Path $root '.github/workflows/npm-audit.yml') -Raw
$npmAuditInlineExpr = $npmAuditWorkflow.Replace('scripts/npm-audit-allowlist.json "$AUDIT_EXIT_CODE"', "scripts/npm-audit-allowlist.json '`${{ steps.root.outputs.code }}'")
Assert-Policy ($npmAuditInlineExpr -ne $npmAuditWorkflow) 'mutation setup: step output expression was not reintroduced in npm-audit.yml.'
Assert-Policy (@(Test-WorkflowRunExpressions $npmAuditInlineExpr 'npm-audit.yml' | Where-Object { $_ -like '*interpolates a GitHub expression inside run*' }).Count -ge 1) 'inline step output expression inside npm-audit.yml run: was not detected.'

function Test-NpmAuditGatePolicy([string]$Workflow) {
    $errors = @()
    if ($Workflow -notmatch '(?ms)^on:\s*\r?\n.*?^  schedule:\s*\r?\n    - cron:') {
        $errors += 'npm-audit.yml must trigger on schedule'
    }
    $enforceMatch = [regex]::Match($Workflow, '(?ms)^  workflow_dispatch:\s*\r?\n    inputs:\s*\r?\n      enforce:\s*\r?\n(?<body>(?:        [^\r\n]+\r?\n?)*)')
    if (-not $enforceMatch.Success) {
        $errors += 'npm-audit.yml must define workflow_dispatch.inputs.enforce'
    } elseif ($enforceMatch.Groups['body'].Value -notmatch '(?m)^        default:\s*true\s*$') {
        $errors += 'npm-audit.yml workflow_dispatch.inputs.enforce must default to true'
    }
    $auditJob = Get-JobBlock $Workflow 'audit'
    if ($null -eq $auditJob) {
        $errors += 'npm-audit.yml job audit is missing'
        return $errors
    }
    $rootGate = [regex]::Match($auditJob, '(?ms)^      - name: Phase 2 gate \(root\)\s*\r?\n(?<body>(?:        [^\r\n]+\r?\n?)*)')
    if (-not $rootGate.Success) {
        $errors += 'npm-audit.yml must define Phase 2 gate (root)'
    } elseif ($rootGate.Groups['body'].Value -notmatch '(?m)^        if:\s*\$\{\{\s*github\.event_name != ''workflow_dispatch'' \|\| inputs\.enforce\s*\}\}\s*$') {
        $errors += 'Phase 2 gate (root) must run on schedule and default manual runs'
    }
    $nexusGate = [regex]::Match($auditJob, '(?ms)^      - name: Phase 2 gate \(Nexus\)\s*\r?\n(?<body>(?:        [^\r\n]+\r?\n?)*)')
    if (-not $nexusGate.Success) {
        $errors += 'npm-audit.yml must define Phase 2 gate (Nexus)'
    } elseif ($nexusGate.Groups['body'].Value -notmatch '(?m)^        if:\s*\$\{\{\s*!cancelled\(\) && \(github\.event_name != ''workflow_dispatch'' \|\| inputs\.enforce\)\s*\}\}\s*$') {
        $errors += 'Phase 2 gate (Nexus) must run with !cancelled() on schedule and default manual runs'
    }
    return $errors
}

Assert-Policy (@(Test-NpmAuditGatePolicy $npmAuditWorkflow).Count -eq 0) ('npm-audit.yml gate policy: ' + (@(Test-NpmAuditGatePolicy $npmAuditWorkflow) -join '; '))

$npmAuditDefaultFalse = $npmAuditWorkflow -replace '(?m)^        default:\s*true\s*$', '        default: false'
Assert-Policy ($npmAuditDefaultFalse -ne $npmAuditWorkflow) 'mutation setup: enforce default was not changed to false.'
Assert-Policy (@(Test-NpmAuditGatePolicy $npmAuditDefaultFalse) -contains 'npm-audit.yml workflow_dispatch.inputs.enforce must default to true') 'enforce default: false in npm-audit.yml was not detected.'

$npmAuditInputsOnly = $npmAuditWorkflow.Replace("github.event_name != 'workflow_dispatch' || inputs.enforce", 'inputs.enforce')
Assert-Policy ($npmAuditInputsOnly -ne $npmAuditWorkflow) 'mutation setup: schedule gate condition was not reverted to inputs.enforce.'
Assert-Policy (@(Test-NpmAuditGatePolicy $npmAuditInputsOnly) -contains 'Phase 2 gate (root) must run on schedule and default manual runs') 'inputs.enforce-only root gate in npm-audit.yml was not detected.'
Assert-Policy (@(Test-NpmAuditGatePolicy $npmAuditInputsOnly) -contains 'Phase 2 gate (Nexus) must run with !cancelled() on schedule and default manual runs') 'inputs.enforce-only Nexus gate in npm-audit.yml was not detected.'

$npmAuditNexusNoNotCancelled = $npmAuditWorkflow.Replace("!cancelled() && (github.event_name != 'workflow_dispatch' || inputs.enforce)", "github.event_name != 'workflow_dispatch' || inputs.enforce")
Assert-Policy ($npmAuditNexusNoNotCancelled -ne $npmAuditWorkflow) 'mutation setup: !cancelled() guard was not removed from Phase 2 gate (Nexus).'
Assert-Policy (@(Test-NpmAuditGatePolicy $npmAuditNexusNoNotCancelled) -contains 'Phase 2 gate (Nexus) must run with !cancelled() on schedule and default manual runs') 'missing !cancelled() on Phase 2 gate (Nexus) was not detected.'

# ---- Behavior ---------------------------------------------------------------

# Runs a CI script in this process, with the exit code a `pwsh -File` child would report
# (its `exit N`, or 1 for an uncaught error). About 55 cases used to start a pwsh each,
# which made this the slowest release script (40-95s under the parallel suite's load).
# Strict mode is switched off for the callee, as in a fresh pwsh.
function Invoke-ScriptInProcess([string]$Path, [hashtable]$Parameters) {
    $global:LASTEXITCODE = 0
    try {
        $output = & { param($ScriptPath, $Splat) Set-StrictMode -Off; & $ScriptPath @Splat } $Path $Parameters *>&1 | Out-String
        $exitCode = $global:LASTEXITCODE
    } catch {
        $output = $_ | Out-String
        $exitCode = 1
    }
    [pscustomobject]@{ ExitCode = $exitCode; Output = $output }
}

function Invoke-CiScript([string]$Script, [hashtable]$Arguments) {
    $parameters = @{}
    foreach ($key in $Arguments.Keys) { $parameters[$key] = [string]$Arguments[$key] }
    Invoke-ScriptInProcess (Join-Path $ciScripts $Script) $parameters
}

# Splits each comma-separated argument into an array, as `-Name 'a','b'` would pass it.
function ConvertTo-ArrayParameters([hashtable]$Arguments, [string]$OutputFile) {
    $parameters = @{ GitHubOutput = $OutputFile }
    foreach ($key in $Arguments.Keys) {
        # A single value stays a string: an advanced script's [string] parameter refuses an array.
        $values = [string[]]@([string]$Arguments[$key] -split ',')
        $parameters[$key] = if ($values.Count -eq 1) { $values[0] } else { $values }
    }
    $parameters
}

$work = Join-Path ([IO.Path]::GetTempPath()) ('gxmcp-ci-policy-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $work -Force | Out-Null
try {
    # classify-sdk-evidence.ps1
    function Assert-Classification([string]$Name, [hashtable]$Arguments, [string]$Expected) {
        $outputFile = Join-Path $work "$($Name -replace '\W', '_').out"
        $result = Invoke-ScriptInProcess (Join-Path $ciScripts 'classify-sdk-evidence.ps1') (ConvertTo-ArrayParameters $Arguments $outputFile)
        Assert-Policy ($result.ExitCode -eq 0) "classify '$Name' exited $($result.ExitCode): $($result.Output)"
        $written = Get-Content -LiteralPath $outputFile -Raw
        Assert-Policy ($written -match "(?m)^sdk_evidence_required=$Expected\s*$") "classify '$Name' expected $Expected, got: $written"
    }
    Assert-Classification 'default-flip' @{ EventName = 'pull_request'; ChangedFile = 'src/GxMcp.Gateway/EngineBackendSettings.cs,docs/x.md' } 'true'
    Assert-Classification 'registry' @{ EventName = 'pull_request'; ChangedFile = 'src/GxMcp.Gateway/EngineCapabilityRegistry.cs' } 'true'
    Assert-Classification 'client' @{ EventName = 'pull_request'; ChangedFile = 'src/GxMcp.Gateway/GxEngineClient.cs' } 'true'
    Assert-Classification 'configuration' @{ EventName = 'pull_request'; ChangedFile = 'src/GxMcp.Gateway/Configuration.cs' } 'true'
    Assert-Classification 'backslash-path' @{ EventName = 'pull_request'; ChangedFile = 'src\GxMcp.Gateway\EngineRoutedOperations.cs' } 'true'
    Assert-Classification 'unrelated' @{ EventName = 'pull_request'; ChangedFile = 'README.md,src/GxMcp.Worker/Services/PropertyService.cs,src/GxMcp.Gateway.Tests/EngineBackendTests.cs' } 'false'
    Assert-Classification 'no-event' @{ EventName = 'workflow_dispatch'; BaseSha = 'a'; HeadSha = 'b' } 'true'
    Assert-Classification 'missing-shas' @{ EventName = 'pull_request' } 'true'
    Assert-Classification 'diff-failure' @{ EventName = 'pull_request'; BaseSha = ('0' * 40); HeadSha = ('1' * 40) } 'true'

    # classify-lanes.ps1: expected lanes are the ones that must run; every other lane is skipped.
    function Assert-LaneClassification([string]$Name, [hashtable]$Arguments, [string[]]$Expected, [string]$ExpectedReason = '') {
        $outputFile = Join-Path $work "lanes_$($Name -replace '\W', '_').out"
        $result = Invoke-ScriptInProcess (Join-Path $ciScripts 'classify-lanes.ps1') (ConvertTo-ArrayParameters $Arguments $outputFile)
        Assert-Policy ($result.ExitCode -eq 0) "lanes '$Name' exited $($result.ExitCode): $($result.Output)"
        $written = Get-Content -LiteralPath $outputFile -Raw
        $runAll = $Expected -contains 'all'
        foreach ($lane in $laneOutputs.Keys) {
            $want = ($runAll -or $Expected -contains $lane).ToString().ToLowerInvariant()
            Assert-Policy ($written -match "(?m)^$($laneOutputs[$lane])=$want\s*$") "lanes '$Name' expected $($laneOutputs[$lane])=$want, got: $written"
        }
        if ($ExpectedReason) { Assert-Policy ($written.Contains($ExpectedReason)) "lanes '$Name' reason lacks '$ExpectedReason': $written" }
    }
    $pr = @{ EventName = 'pull_request' }
    function With-Files([string]$Files) { @{ EventName = 'pull_request'; ChangedFile = $Files } }
    Assert-LaneClassification 'docs-only' (With-Files 'docs/agent_playbook.md,docs/superpowers/specs/x.md') @()
    Assert-LaneClassification 'docs-unskippable-skip' (With-Files 'README.md,CHANGELOG.md,docs/README.md') @()
    Assert-LaneClassification 'environment-variables-doc' (With-Files 'docs/environment_variables.md') @('dotnet', 'dotnet-release')
    Assert-LaneClassification 'plans-only' (With-Files 'plans/001-index-flush-count-regression-test.md') @()
    Assert-LaneClassification 'cli-only' (With-Files 'cli/run.js,cli/run.test.js') @('dotnet', 'dotnet-release', 'toolchain')
    Assert-LaneClassification 'nexus-ide-only' (With-Files 'src/nexus-ide/src/extension.ts') @('toolchain')
    Assert-LaneClassification 'nexus-ide-csharp' (With-Files 'src/nexus-ide/src/Interop.cs') @('dotnet', 'dotnet-release', 'toolchain')
    Assert-LaneClassification 'gxwire-only' (With-Files 'src/gxwire/src/main.rs,src/gxwire/Cargo.lock') @('rust', 'dotnet', 'dotnet-release')
    Assert-LaneClassification 'gx-engine-only' (With-Files 'src/gx-engine/src/lib.rs') @('rust-engine', 'rust-engine-tests', 'dotnet', 'dotnet-release')
    Assert-LaneClassification 'gx-engine-readme' (With-Files 'src/gx-engine/README.md') @('rust-engine', 'rust-engine-tests', 'dotnet', 'dotnet-release')
    Assert-LaneClassification 'gx-engine-python-scripts' (With-Files 'src/gx-engine/scripts/test_artifact_diff.py') @('rust-engine', 'rust-engine-tests', 'dotnet', 'dotnet-release')
    Assert-LaneClassification 'csharp-only' (With-Files 'src/GxMcp.Worker/Services/PropertyService.cs,src/GxMcp.Gateway.Tests/EngineBackendTests.cs') @('dotnet', 'dotnet-release')
    foreach ($paritySource in @('docs/operation-contract-inventory.json', 'src/GxMcp.Gateway/OperationClassifier.cs', 'src/GxMcp.Gateway.Tests/OperationInventoryClassifierParityTests.cs')) {
        Assert-LaneClassification "classifier-parity $paritySource" (With-Files $paritySource) @('dotnet', 'dotnet-release')
    }
    Assert-LaneClassification 'benchmarks-only' (With-Files 'src/GxMcp.Benchmarks/Program.cs') @('dotnet', 'dotnet-release')
    Assert-LaneClassification 'tool-definitions' (With-Files 'src/GxMcp.Gateway/tool_definitions.json') @('dotnet', 'dotnet-release', 'toolchain')
    Assert-LaneClassification 'backslash-path' (With-Files 'src\gxwire\src\main.rs') @('rust', 'dotnet', 'dotnet-release')
    Assert-LaneClassification 'workflow-change' (With-Files 'docs/agent_playbook.md,.github/workflows/ci.yml') @('all') 'changes how every lane runs'
    Assert-LaneClassification 'ci-script-change' (With-Files 'scripts/ci/assert-ci-gate.ps1') @('all') 'changes how every lane runs'
    Assert-LaneClassification 'lane-map-change' (With-Files 'scripts/ci/lane-paths.json') @('all')
    Assert-LaneClassification 'unmapped-path' (With-Files 'plans/001-index-flush-count-regression-test.md,brand-new/file.txt') @('all') "no lane rule maps 'brand-new/file.txt'"
    Assert-LaneClassification 'empty-diff' (With-Files '') @('all') 'lists no changed files'
    Assert-LaneClassification 'lanes-no-event' @{ EventName = 'workflow_dispatch'; BaseSha = 'a'; HeadSha = 'b' } @('all') 'no pull-request diff'
    Assert-LaneClassification 'lanes-missing-shas' $pr @('all') 'SHA is unavailable'
    Assert-LaneClassification 'lanes-diff-failure' @{ EventName = 'pull_request'; BaseSha = ('0' * 40); HeadSha = ('1' * 40) } @('all') 'failed'

    # A move must classify both sides: rename detection would list only the new, unrelated path.
    $renameRepo = Join-Path $work 'rename-repo'
    New-Item -ItemType Directory -Path (Join-Path $renameRepo 'src/GxMcp.Gateway') -Force | Out-Null
    function Invoke-RenameGit([string[]]$Arguments) {
        $output = & git -C $renameRepo -c user.name=policy -c user.email=policy@example.invalid @Arguments 2>&1 | Out-String
        if ($LASTEXITCODE -ne 0) { throw "git $($Arguments -join ' ') failed: $output" }
        return $output.Trim()
    }
    Invoke-RenameGit @('init', '-q', '-b', 'main') | Out-Null
    (1..40 | ForEach-Object { "internal static class EngineRouting$_ { }" }) | Set-Content -LiteralPath (Join-Path $renameRepo 'src/GxMcp.Gateway/EngineRouting.cs')
    Invoke-RenameGit @('add', '.') | Out-Null
    Invoke-RenameGit @('commit', '-q', '-m', 'base') | Out-Null
    $renameBase = Invoke-RenameGit @('rev-parse', 'HEAD')
    New-Item -ItemType Directory -Path (Join-Path $renameRepo 'plans') -Force | Out-Null
    Invoke-RenameGit @('mv', 'src/GxMcp.Gateway/EngineRouting.cs', 'plans/engine-routing.md') | Out-Null
    Invoke-RenameGit @('commit', '-q', '-m', 'move') | Out-Null
    $renameHead = Invoke-RenameGit @('rev-parse', 'HEAD')
    Assert-Policy ((Invoke-RenameGit @('diff', '--name-only', "$renameBase...$renameHead")) -eq 'plans/engine-routing.md') 'mutation setup: git must detect the move as a rename.'
    $renameArguments = @{ EventName = 'pull_request'; BaseSha = $renameBase; HeadSha = $renameHead; Repository = $renameRepo }
    Assert-LaneClassification 'rename-out-of-dotnet' $renameArguments @('dotnet', 'dotnet-release')
    Assert-Classification 'rename-out-of-engine-routing' $renameArguments 'true'

    # assert-ci-gate.ps1
    $commit = 'a' * 40
    function New-NeedsJson([hashtable]$Overrides = @{}, [string]$SdkResult = 'skipped', [string]$SdkState = '', [string]$SdkCommit = '', [hashtable]$Decisions = @{}) {
        $needs = [ordered]@{}
        foreach ($lane in @('changes', 'dotnet', 'dotnet-release', 'toolchain', 'rust', 'rust-engine', 'rust-engine-tests', 'contracts')) {
            $needs[$lane] = @{ result = $(if ($Overrides.ContainsKey($lane)) { $Overrides[$lane] } else { 'success' }); outputs = @{} }
        }
        foreach ($lane in $laneOutputs.Keys) {
            $output = $laneOutputs[$lane]
            $needs['changes'].outputs[$output] = 'true'
        }
        foreach ($output in $Decisions.Keys) { $needs['changes'].outputs[$output] = $Decisions[$output] }
        $needs['changes'].outputs['lanes_reason'] = 'test classification'
        $needs['sdk-validation'] = @{ result = $SdkResult; outputs = @{ state = $SdkState; commit = $SdkCommit } }
        $needs | ConvertTo-Json -Depth 5 -Compress
    }
    function Assert-Gate([string]$Name, [string]$NeedsJson, [hashtable]$Arguments, [int]$ExpectedExit, [string]$ExpectedText = '') {
        $summary = Join-Path $work "$($Name -replace '\W', '_').summary"
        $all = @{ NeedsJson = $NeedsJson; EventName = 'pull_request'; Repository = 'owner/repo'; HeadRepository = 'owner/repo'; ExpectedCommit = $commit; SummaryPath = $summary }
        foreach ($key in $Arguments.Keys) { $all[$key] = $Arguments[$key] }
        $result = Invoke-CiScript 'assert-ci-gate.ps1' $all
        Assert-Policy ($result.ExitCode -eq $ExpectedExit) "gate '$Name' expected exit $ExpectedExit, got $($result.ExitCode): $($result.Output)"
        if ($ExpectedText) { Assert-Policy ($result.Output.Contains($ExpectedText)) "gate '$Name' output lacks '$ExpectedText': $($result.Output)" }
    }
    $passLane = New-NeedsJson -SdkResult 'success' -SdkState 'pass' -SdkCommit $commit
    Assert-Gate 'unrelated-optional-lane-skipped' (New-NeedsJson) @{ SdkEvidenceRequired = 'false'; SdkEnabled = '' } 0 'not required'
    Assert-Gate 'unrelated-optional-lane-failed' (New-NeedsJson -SdkResult 'failure' -SdkState 'fail') @{ SdkEvidenceRequired = 'false'; SdkEnabled = 'true' } 0
    Assert-Gate 'rust-engine-failed' (New-NeedsJson @{ 'rust-engine' = 'failure' }) @{ SdkEvidenceRequired = 'false' } 1 'rust-engine=failure'
    Assert-Gate 'rust-engine-tests-failed' (New-NeedsJson @{ 'rust-engine-tests' = 'failure' }) @{ SdkEvidenceRequired = 'false' } 1 'rust-engine-tests=failure'
    Assert-Gate 'lane-skipped-is-not-success' (New-NeedsJson @{ contracts = 'skipped' }) @{ SdkEvidenceRequired = 'false' } 1 'contracts=skipped'
    Assert-Gate 'contracts-skipped-even-if-classified' (New-NeedsJson @{ contracts = 'skipped' } -Decisions @{ run_contracts = 'false' }) @{ SdkEvidenceRequired = 'false' } 1 'contracts=skipped'
    Assert-Gate 'lane-skipped-by-classifier' (New-NeedsJson @{ 'rust-engine' = 'skipped' } -Decisions @{ run_rust_engine = 'false' }) @{ SdkEvidenceRequired = 'false' } 0 'Lanes skipped because this diff cannot affect them: rust-engine'
    $docsOnly = @{ run_dotnet = 'false'; run_rust = 'false'; run_rust_engine = 'false' }
    Assert-Gate 'docs-only-heavy-lanes-skipped' (New-NeedsJson @{ dotnet = 'skipped'; rust = 'skipped'; 'rust-engine' = 'skipped' } -Decisions $docsOnly) @{ SdkEvidenceRequired = 'false' } 0 'dotnet, rust, rust-engine'
    Assert-Gate 'lane-skipped-but-required' (New-NeedsJson @{ dotnet = 'skipped' } -Decisions @{ run_dotnet = 'true' }) @{ SdkEvidenceRequired = 'false' } 1 "dotnet=skipped although run_dotnet='true'"
    Assert-Gate 'lane-skipped-classification-missing' (New-NeedsJson @{ toolchain = 'skipped' } -Decisions @{ run_toolchain = '' }) @{ SdkEvidenceRequired = 'false' } 1 "toolchain=skipped although run_toolchain=''"
    Assert-Gate 'lane-skipped-classification-garbled' (New-NeedsJson @{ rust = 'skipped' } -Decisions @{ run_rust = 'False ' }) @{ SdkEvidenceRequired = 'false' } 1 'rust=skipped although'
    Assert-Gate 'classified-skip-but-failed' (New-NeedsJson @{ dotnet = 'failure' } -Decisions @{ run_dotnet = 'false' }) @{ SdkEvidenceRequired = 'false' } 1 'dotnet=failure'
    Assert-Gate 'classified-skip-but-cancelled' (New-NeedsJson @{ rust = 'cancelled' } -Decisions @{ run_rust = 'false' }) @{ SdkEvidenceRequired = 'false' } 1 'rust=cancelled'
    Assert-Gate 'classifier-failed' (New-NeedsJson @{ changes = 'failure'; dotnet = 'skipped' } -Decisions @{ run_dotnet = 'false' }) @{ SdkEvidenceRequired = 'false' } 1 'dotnet=skipped'
    Assert-Gate 'classification-missing' (New-NeedsJson) @{ SdkEvidenceRequired = '' } 1 'sdk_evidence_required'
    Assert-Gate 'backend-change-no-runner' (New-NeedsJson) @{ SdkEvidenceRequired = 'true'; SdkEnabled = '' } 0 'GXMCP_SDK_CI_ENABLED'
    Assert-Gate 'backend-change-lane-skipped' (New-NeedsJson) @{ SdkEvidenceRequired = 'true'; SdkEnabled = 'true' } 1 "concluded 'skipped'"
    Assert-Gate 'backend-change-lane-failed' (New-NeedsJson -SdkResult 'failure' -SdkState 'fail') @{ SdkEvidenceRequired = 'true'; SdkEnabled = 'true' } 1 "concluded 'failure'"
    Assert-Gate 'backend-change-skip-state' (New-NeedsJson -SdkResult 'success' -SdkState 'skip' -SdkCommit $commit) @{ SdkEvidenceRequired = 'true'; SdkEnabled = 'true' } 1 "state 'skip'"
    Assert-Gate 'backend-change-wrong-commit' (New-NeedsJson -SdkResult 'success' -SdkState 'pass' -SdkCommit ('b' * 40)) @{ SdkEvidenceRequired = 'true'; SdkEnabled = 'true' } 1 'bound to commit'
    Assert-Gate 'backend-change-unknown-commit' (New-NeedsJson -SdkResult 'success' -SdkState 'pass' -SdkCommit 'unknown') @{ SdkEvidenceRequired = 'true'; SdkEnabled = 'true' } 1 'bound to commit'
    Assert-Gate 'backend-change-fork' $passLane @{ SdkEvidenceRequired = 'true'; SdkEnabled = 'true'; HeadRepository = 'fork/repo' } 1 'fork pull request'
    Assert-Gate 'backend-change-fork-unknown' $passLane @{ SdkEvidenceRequired = 'true'; SdkEnabled = 'true'; HeadRepository = '' } 1 'fork pull request'
    Assert-Gate 'backend-change-proven' $passLane @{ SdkEvidenceRequired = 'true'; SdkEnabled = 'true' } 0 'pass'
    Assert-Gate 'backend-change-other-lane-failed' (New-NeedsJson @{ dotnet = 'failure' } 'success' 'pass' $commit) @{ SdkEvidenceRequired = 'true'; SdkEnabled = 'true' } 1 'dotnet=failure'

    # verify-release-commit.ps1 against a throwaway repository
    $repo = Join-Path $work 'repo'
    New-Item -ItemType Directory -Path $repo -Force | Out-Null
    function Invoke-TestGit([string[]]$Arguments) {
        $output = & git -C $repo -c user.name=policy -c user.email=policy@example.invalid @Arguments 2>&1 | Out-String
        if ($LASTEXITCODE -ne 0) { throw "git $($Arguments -join ' ') failed: $output" }
        return $output.Trim()
    }
    Invoke-TestGit @('init', '-q', '-b', 'main') | Out-Null
    'one' | Set-Content -LiteralPath (Join-Path $repo 'a.txt')
    Invoke-TestGit @('add', '.') | Out-Null
    Invoke-TestGit @('commit', '-q', '-m', 'release') | Out-Null
    $releaseCommit = Invoke-TestGit @('rev-parse', 'HEAD')
    Invoke-TestGit @('tag', 'v1.0.0') | Out-Null
    Invoke-TestGit @('update-ref', 'refs/remotes/origin/main', $releaseCommit) | Out-Null
    Invoke-TestGit @('checkout', '-q', '-b', 'candidate') | Out-Null
    'two' | Set-Content -LiteralPath (Join-Path $repo 'b.txt')
    Invoke-TestGit @('add', '.') | Out-Null
    Invoke-TestGit @('commit', '-q', '-m', 'unmerged') | Out-Null
    $unmergedCommit = Invoke-TestGit @('rev-parse', 'HEAD')
    Invoke-TestGit @('tag', 'v1.0.1') | Out-Null

    function New-CheckRuns([string]$Sha, [object[]]$Runs) {
        $path = Join-Path $work ([guid]::NewGuid().ToString('N') + '.ndjson')
        ($Runs | ForEach-Object { $_ | ConvertTo-Json -Compress -Depth 4 }) | Set-Content -LiteralPath $path -Encoding utf8
        return $path
    }
    function New-Run([string]$Sha, [string]$Name = 'test', [int]$AppId = 15368, [string]$Status = 'completed', [string]$Conclusion = 'success', [string]$Started = '2026-10-21T10:00:00Z') {
        @{ name = $Name; app = @{ id = $AppId }; status = $Status; conclusion = $Conclusion; started_at = $Started; head_sha = $Sha }
    }
    function Assert-Release([string]$Name, [string]$Sha, [string]$Tag, [object[]]$Runs, [int]$ExpectedExit, [string]$ExpectedText = '') {
        $result = Invoke-CiScript 'verify-release-commit.ps1' @{ Commit = $Sha; Tag = $Tag; CheckRunsPath = (New-CheckRuns $Sha $Runs); Repository = $repo }
        Assert-Policy ($result.ExitCode -eq $ExpectedExit) "release '$Name' expected exit $ExpectedExit, got $($result.ExitCode): $($result.Output)"
        if ($ExpectedText) { Assert-Policy ($result.Output.Contains($ExpectedText)) "release '$Name' output lacks '$ExpectedText': $($result.Output)" }
    }
    Assert-Release 'verified' $releaseCommit 'v1.0.0' @(New-Run $releaseCommit) 0 'verified'
    Assert-Release 'no-test-check' $releaseCommit 'v1.0.0' @(New-Run $releaseCommit -Name 'dotnet') 1 "no 'test' check run"
    Assert-Release 'no-checks' $releaseCommit 'v1.0.0' @((New-Run $releaseCommit -Name 'other')) 1 "no 'test' check run"
    Assert-Release 'forged-app' $releaseCommit 'v1.0.0' @(New-Run $releaseCommit -AppId 1) 1 "no 'test' check run"
    Assert-Release 'check-failed' $releaseCommit 'v1.0.0' @(New-Run $releaseCommit -Conclusion 'failure') 1 'completed/success'
    Assert-Release 'check-running' $releaseCommit 'v1.0.0' @(New-Run $releaseCommit -Status 'in_progress' -Conclusion '') 1 'completed/success'
    Assert-Release 'rerun-failed-after-success' $releaseCommit 'v1.0.0' @((New-Run $releaseCommit), (New-Run $releaseCommit -Conclusion 'failure' -Started '2026-10-21T11:00:00Z')) 1 'completed/success'
    Assert-Release 'rerun-passed-after-failure' $releaseCommit 'v1.0.0' @((New-Run $releaseCommit -Conclusion 'failure'), (New-Run $releaseCommit -Started '2026-10-21T11:00:00Z')) 0
    Assert-Release 'check-for-other-sha' $releaseCommit 'v1.0.0' @(New-Run $unmergedCommit) 1 'not'
    Assert-Release 'tag-points-elsewhere' $releaseCommit 'v1.0.1' @(New-Run $releaseCommit) 1 'not the checked-out'
    Assert-Release 'not-on-main' $unmergedCommit 'v1.0.1' @(New-Run $unmergedCommit) 1 'not reachable'
    Assert-Release 'unknown-tag' $releaseCommit 'v9.9.9' @(New-Run $releaseCommit) 1 'does not resolve'
    Assert-Release 'abbreviated-commit' $releaseCommit.Substring(0, 12) 'v1.0.0' @(New-Run $releaseCommit) 1 'full SHA'

    # check-line-endings.ps1
    function New-LineEndingRepo([string]$Name, [string]$Attributes) {
        $dir = Join-Path $work $Name
        New-Item -ItemType Directory -Path $dir -Force | Out-Null
        & git -C $dir init -q -b main
        & git -C $dir config core.autocrlf false
        [IO.File]::WriteAllBytes((Join-Path $dir 'crlf.txt'), [Text.Encoding]::ASCII.GetBytes("a`r`nb`r`n"))
        [IO.File]::WriteAllBytes((Join-Path $dir 'lf.txt'), [Text.Encoding]::ASCII.GetBytes("a`nb`n"))
        & git -C $dir add crlf.txt lf.txt
        if ($Attributes) {
            [IO.File]::WriteAllText((Join-Path $dir '.gitattributes'), $Attributes)
            & git -C $dir add .gitattributes
        }
        return $dir
    }
    $violating = New-LineEndingRepo 'eol-violation' ''
    & git -C $violating -c user.name=policy -c user.email=policy@example.invalid commit -q -m 'crlf in index'
    [IO.File]::WriteAllText((Join-Path $violating '.gitattributes'), "* text=auto eol=lf`n")
    & git -C $violating add .gitattributes
    $result = Invoke-CiScript 'check-line-endings.ps1' @{ Repository = $violating }
    Assert-Policy ($result.ExitCode -eq 1 -and $result.Output.Contains('crlf.txt (i/crlf)')) "CRLF text blob was not rejected: $($result.Output)"
    $exempt = New-LineEndingRepo 'eol-exempt' "* text=auto eol=lf`ncrlf.txt -text`n"
    $result = Invoke-CiScript 'check-line-endings.ps1' @{ Repository = $exempt }
    Assert-Policy ($result.ExitCode -eq 0) "A -text CRLF file must be exempt: $($result.Output)"
    $clean = New-LineEndingRepo 'eol-clean' "* text=auto eol=lf`n"
    & git -C $clean rm -q -f crlf.txt
    $result = Invoke-CiScript 'check-line-endings.ps1' @{ Repository = $clean }
    Assert-Policy ($result.ExitCode -eq 0) "LF-only repository must pass: $($result.Output)"
    # Working tree: a modified or untracked eol=lf file with CRLF bytes passes the index check
    # because Git normalizes on add, so the check must read the working-tree EOL column.
    function New-CommittedLfRepo([string]$Name, [string]$Attributes) {
        $dir = New-LineEndingRepo $Name $Attributes
        & git -C $dir rm -q -f crlf.txt
        & git -C $dir -c user.name=policy -c user.email=policy@example.invalid commit -q -m 'lf only'
        return $dir
    }
    $crlfBytes = [Text.Encoding]::ASCII.GetBytes("a`r`nb`r`n")
    $patched = New-CommittedLfRepo 'eol-worktree-modified' "* text=auto eol=lf`n"
    [IO.File]::WriteAllBytes((Join-Path $patched 'lf.txt'), $crlfBytes)
    $result = Invoke-CiScript 'check-line-endings.ps1' @{ Repository = $patched }
    Assert-Policy ($result.ExitCode -eq 1 -and $result.Output.Contains('lf.txt (w/crlf)')) "A modified eol=lf file with CRLF bytes was not rejected: $($result.Output)"
    $untracked = New-CommittedLfRepo 'eol-worktree-untracked' "* text=auto eol=lf`n"
    [IO.File]::WriteAllBytes((Join-Path $untracked 'new.txt'), $crlfBytes)
    $result = Invoke-CiScript 'check-line-endings.ps1' @{ Repository = $untracked }
    Assert-Policy ($result.ExitCode -eq 1 -and $result.Output.Contains('new.txt (w/crlf)')) "An untracked eol=lf file with CRLF bytes was not rejected: $($result.Output)"
    $mixed = New-CommittedLfRepo 'eol-worktree-mixed' "* text=auto eol=lf`n"
    [IO.File]::WriteAllBytes((Join-Path $mixed 'lf.txt'), [Text.Encoding]::ASCII.GetBytes("a`r`nb`n"))
    $result = Invoke-CiScript 'check-line-endings.ps1' @{ Repository = $mixed }
    Assert-Policy ($result.ExitCode -eq 1 -and $result.Output.Contains('lf.txt (w/mixed)')) "A modified eol=lf file with mixed endings was not rejected: $($result.Output)"
    $worktreeExempt = New-CommittedLfRepo 'eol-worktree-exempt' "* text=auto eol=lf`nlf.txt -text`nnew.txt -text`n"
    [IO.File]::WriteAllBytes((Join-Path $worktreeExempt 'lf.txt'), $crlfBytes)
    [IO.File]::WriteAllBytes((Join-Path $worktreeExempt 'new.txt'), $crlfBytes)
    $result = Invoke-CiScript 'check-line-endings.ps1' @{ Repository = $worktreeExempt }
    Assert-Policy ($result.ExitCode -eq 0) "-text CRLF files in the working tree must be exempt: $($result.Output)"
    $worktreeLf = New-CommittedLfRepo 'eol-worktree-lf' "* text=auto eol=lf`n"
    [IO.File]::WriteAllBytes((Join-Path $worktreeLf 'lf.txt'), [Text.Encoding]::ASCII.GetBytes("c`nd`n"))
    [IO.File]::WriteAllBytes((Join-Path $worktreeLf 'new.txt'), [Text.Encoding]::ASCII.GetBytes("e`n"))
    $result = Invoke-CiScript 'check-line-endings.ps1' @{ Repository = $worktreeLf }
    Assert-Policy ($result.ExitCode -eq 0) "LF-only modified and untracked files must pass: $($result.Output)"
    $result = Invoke-CiScript 'check-line-endings.ps1' @{}
    Assert-Policy ($result.ExitCode -eq 0) "This repository must have no CRLF text blobs or CRLF changed files: $($result.Output)"
}
finally {
    Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
}

Write-Host 'ci-workflow-policy: gate dependencies, backend-change evidence, fork/skip refusal, release commit verification and line endings passed' -ForegroundColor Green
