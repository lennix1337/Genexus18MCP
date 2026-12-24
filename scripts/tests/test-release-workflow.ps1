$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$workflowPath = Join-Path $root '.github/workflows/release.yml'
$workflow = Get-Content -LiteralPath $workflowPath -Raw

function Assert-Workflow([bool]$Condition, [string]$Message) {
    if (-not $Condition) { throw "Release workflow contract failed: $Message" }
}

function Test-PublishJobSafeguards([string]$WorkflowText) {
    $errors = @()
    $publishMatch = [regex]::Match($WorkflowText, '(?ms)^  publish:\r?\n(?<body>.*?)(?=^  [A-Za-z0-9_-]+:\r?\n|\z)')
    if (-not $publishMatch.Success) {
        return @('publish job is missing from release.yml.')
    }

    $publishJob = $publishMatch.Groups['body'].Value
    $checkoutStep = [regex]::Match($publishJob, '(?ms)^      - [^\r\n]*\r?\n(?:        [^\r\n]*\r?\n)*?        uses:\s*actions/checkout@[^\r\n]+\r?\n(?<rest>(?:        [^\r\n]*\r?\n|\r?\n)*?)(?=^      - |\z)')
    if (-not $checkoutStep.Success) {
        $errors += 'publish job must check out the repository with actions/checkout.'
    } elseif ($checkoutStep.Value -notmatch '(?m)^          persist-credentials:\s*false\s*$') {
        $errors += 'publish job actions/checkout must set persist-credentials: false.'
    }

    if ($publishJob -match '(?i)\bnpm\s+install\s+--force\b') {
        $errors += 'publish job must not run npm install --force.'
    }

    return $errors
}

$publishErrors = @(Test-PublishJobSafeguards $workflow)
Assert-Workflow ($publishErrors.Count -eq 0) ($publishErrors -join ' ')

# Mutation checks: reverting either safeguard must fail the contract test.
$withoutPersistFalse = $workflow -replace '(?m)^          persist-credentials:\s*false\r?\n', ''
Assert-Workflow ($withoutPersistFalse -ne $workflow) 'mutation setup: persist-credentials: false was not removed.'
Assert-Workflow (@(Test-PublishJobSafeguards $withoutPersistFalse) -contains 'publish job actions/checkout must set persist-credentials: false.') 'removing persist-credentials: false from publish checkout was not detected.'

$withNpmInstallForce = $workflow -replace '(?m)^(      - name: Enforce OIDC-only npm auth)', "      - name: Install dependencies`n        run: npm install --force --no-audit --no-fund`n`n`$1"
Assert-Workflow ($withNpmInstallForce -ne $workflow) 'mutation setup: npm install --force was not reintroduced.'
Assert-Workflow (@(Test-PublishJobSafeguards $withNpmInstallForce) -contains 'publish job must not run npm install --force.') 'reintroducing npm install --force in publish job was not detected.'
Assert-Workflow ($workflow -match '--fetch-retries=0') 'npm registry probes must not hide retries inside one probe.'
Assert-Workflow ($workflow -match '--fetch-timeout=5000') 'npm registry probes must have a bounded request timeout.'
Assert-Workflow ($workflow -match 'if \[ "\$i" -lt "\$MAX_ATTEMPTS" \]; then') 'polling must not sleep after its final attempt.'
Assert-Workflow ($workflow -match 'GITHUB_STEP_SUMMARY') 'npm publication timing must be visible in the workflow summary.'
Assert-Workflow ($workflow -match 'PROPAGATION_SECONDS') 'registry propagation duration must be measured.'
Assert-Workflow ($workflow -match 'PUBLISH_ACCEPTED_EPOCH') 'publish acceptance timestamp must be captured.'
Assert-Workflow ($workflow -match 'REGISTRY_VISIBLE_EPOCH') 'registry visibility timestamp must be captured.'
Assert-Workflow ($workflow -match 'types: \[published\]') 'normal publication must use the single published event.'
Assert-Workflow ($workflow -notmatch 'types: \[[^\]]*edited') 'edited release events must not enqueue duplicate publication runs.'
Assert-Workflow ($workflow -match 'workflow_dispatch:') 'asset repair must retain an explicit manual workflow path.'
Assert-Workflow ($workflow -match 'Verify published release') 'manual dispatch must verify the release state before npm publication.'
Assert-Workflow ($workflow -match 'gh api "repos/\$\{GITHUB_REPOSITORY\}/releases/tags/\$\{TAG\}"') 'the workflow must read the target release state.'
Assert-Workflow ($workflow -match '\.draft == false') 'the workflow must reject draft releases.'
Assert-Workflow ($workflow -match 'nexus-ide-\$\{VERSION\}\.vsix') 'the workflow must require the versioned VSIX asset.'
Assert-Workflow (([regex]::Matches($workflow, 'OBSERVED_VERSION')).Count -ge 2) 'both npm publication probes must capture the observed version.'

Assert-Workflow ($workflow -notmatch '== 3\.\*') 'strict release assets must apply to every major from 3 up, not only 3.x.'
Assert-Workflow ($workflow -match 'MODERN_RELEASE') 'the workflow must derive strict-release policy from the numeric major.'

$exactQueryCount = ([regex]::Matches($workflow, 'npm view "\$\{TARGET_SPEC\}" version')).Count
Assert-Workflow ($exactQueryCount -ge 1) 'the verification query must use the exact package@version spec.'

Write-Host 'release-workflow: bounded npm probes, no final sleep and propagation telemetry passed' -ForegroundColor Green
