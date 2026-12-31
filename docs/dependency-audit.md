# npm dependency audit

The dedicated workflow runs every Monday and on demand. Full-tree and
`--omit=dev` JSON reports and exit codes are attached to the run, and severity
totals appear in the job summary. Gate enforcement runs by default on scheduled
and manual runs: each tree has a separate `scripts/npm-audit-gate.js` check that
fails CI on high/critical vulnerabilities, unlisted moderates, or expired/absent
allowlist entries. To run a manual report-only pass without failing on audit
findings, dispatch the workflow with `enforce: false`. Failures of the packaging
checks always make the run red. Review the weekly summary and artifact in GitHub
Actions; no issue or external notification is sent. The `--omit=dev` reports
track the runtime invariant separately.

The gate checks the versioned allowlist, rejects expired or absent entries and
unlisted moderates, and rejects all high/critical findings. After dependency
bumps rerun `npm audit --json` in both trees and review the reports and
allowlist; don't copy a fixed vulnerability count. `fixAvailable` may change.
Entries below describe direct advisory nodes, not their indirect parents.

## Accepted development-only moderates

Measured 2026-12-30 from the Nexus lockfile; root had no advisories. npm
reported four moderate package nodes in Nexus, arising from these four direct
moderate advisories:

| Advisory | Package | Tree | Version | fixAvailable | Decision |
| --- | --- | --- | --- | --- | --- |
| [GHSA-qxr8-q827-836c](https://github.com/advisories/GHSA-qxr8-q827-836c) | glob | nexus | 13.0.7 | `{name: mocha, version: 11.4.0, isSemVerMajor: true}` | Accept temporarily: dev-only Mocha dependency; npm proposes a major downgrade. |
| [GHSA-ph72-6qx5-m2gq](https://github.com/advisories/GHSA-ph72-6qx5-m2gq) | glob | nexus | 13.0.7 | `{name: mocha, version: 11.4.0, isSemVerMajor: true}` | Accept temporarily: dev-only Mocha dependency; npm proposes a major downgrade. |
| [GHSA-g3hv-75wg-m249](https://github.com/advisories/GHSA-g3hv-75wg-m249) | minimatch | nexus | 10.2.6 | `{name: @vscode/vsce, version: 3.9.1, isSemVerMajor: true}` | Accept temporarily: dev-only; npm proposes a major downgrade. |
| [GHSA-c859-jr93-m5j4](https://github.com/advisories/GHSA-c859-jr93-m5j4) | minimatch | nexus | 10.2.6 | `{name: @vscode/vsce, version: 3.9.1, isSemVerMajor: true}` | Accept temporarily: dev-only; npm proposes a major downgrade. |

Owner and review expiry are in `scripts/npm-audit-allowlist.json`. The low-severity
[GHSA-w4g8-mp59-hhc3](https://github.com/advisories/GHSA-w4g8-mp59-hhc3) also applies
to Mocha's `glob` 13.0.7. The audit reports it, but the gate does not require a
low-severity allowlist entry. Neither `glob` 13 nor `minimatch` 10 has a patched
release for these remaining findings.

The extension is packaged with `--no-dependencies`: the committed structural
test forbids runtime dependencies and the VSIX smoke checks the actual archive
contents. `npm audit --omit=dev` does not inspect the standalone Mermaid file
that ships in the VSIX. Review its provenance and advisory scope separately in
[`mermaid.vendor.json`](../src/nexus-ide/vendor/mermaid.vendor.json).
