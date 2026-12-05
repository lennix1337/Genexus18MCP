# Documentation index

Every Markdown document directly under `docs/` is listed here, grouped by what
you are trying to do. `scripts/tests/docs.test.js` fails when a new document is added
without an entry, or when an entry points to a file that no longer exists.

Start with the [project README](../README.md). Contributors and AI agents should
also read [`AGENTS.md`](../AGENTS.md).

## Getting started and operating the server

- [Guia de início (português)](GETTING_STARTED.pt-br.md) and
  [Guía de inicio (español)](GETTING_STARTED.es.md) — install and first KB edit in 5–10 minutes.
- [Troubleshooting](../TROUBLESHOOTING.md) — common install, launcher and Worker failures.
- [Supported GeneXus versions](generated/supported-versions.md) — generated from `config/gx-versions.json`.
- [SDK compatibility](sdk-compatibility.md) — how the Worker binds to each GeneXus major.
- [Environment variables](environment_variables.md) — every runtime variable read by the Gateway, Worker and GxMcpHub.
- [KB change history](kb-history.md) — opt-in git history of what agents changed in a KB (`git log`, `git diff`, `git blame` per object).
- [Engine backend switch (gx-engine)](engine_backend.md) — experimental SDK↔engine routing gate, capability registry and `genexus_doctor` reporting.
- [UDM physical storage notes](udm_storage_notes.md) — entity types, `ModelEntityVersion`/composition/blob layout, `sqlcmd` behavior and the live-write gap, verified against a real GeneXus 18 KB.
- [Enumerated domains](udm_enumerated_domains.md) — stored-domain type evidence, conservative mapping and unresolved SDK generation cases.
- [Stored type codes](udm_type_codes.md) — SDK type-name evidence and which C# mappings remain unverified.
- [Pinning the write destination](write-destination-pin.md) — fixing the target KB across restarts.
- [Human-in-the-loop elicitation](elicitation.md) — client-side KB picker and human approval for irreversible calls.
- [Migração para MCP 3.0](migration-3.0.md) — the 3.0 migration contract.
- [Nexus-IDE sharing guide](SHARING_GUIDE.md) — installing the VS Code extension and pointing clients at it.

## Using the tools

- [Capabilities inventory](mcp_capabilities_inventory.md) — the published MCP surface, tool by tool.
- [LLM playbook: AXI CLI + MCP](llm_cli_mcp_playbook.md) — how agents should combine the CLI and MCP calls.
- [AXI CLI contract](axi_cli_contract.md) — machine-facing contract of the `genexus-mcp` commands.
- [Object canonical JSON schema](object_json_schema.md) — the JSON view used by `mode:patch`.
- [Linter rules](linter_rules.md) — GeneXus linter rules and their documentation.

### Authoring guides

- [Textual Variables edits](variables-text-integrity.md) — validation and verification scope of Variables writes.
- [External Object methods](external-object-method-authoring.md) — `genexus_authoring action=add_external_method`.
- [Native Data View authoring](genexus_data_view.md) — `genexus_data_view`.
- [Typed Transaction records](transaction-records.md) — `genexus_db` record actions.
- [Moving a Transaction attribute](transaction_move_attribute.md) — `genexus_structure action=move_attribute`.
- [Reading and writing one SDT member property](sdt_member_properties.md) — `genexus_structure action=get_item_property|set_item_property`.
- [Removing a Transaction attribute](transaction_remove_attribute.md) — `genexus_edit mode=ops`.
- [Moving objects safely](object_move.md) — `genexus_properties action=move`.

### WorkWithPlus, patterns and K2B

- [Buttons and variable grids on an Empty WebPanel](wwp-empty-webpanel.md) — typed WorkWithPlus operations.
- [Native WebPanel layout authoring](wwp-webpanel-authoring.md) — typed `add_layout` for WorkWithPlus panels.
- [WorkWithPlus template objects](wwp-template-objects.md) — templates stored outside `PatternSettingsPart`.
- [Raw pattern XML property edits](pattern-xml-property-edits.md) — what raw `PatternInstance` edits may change.
- [K2B WebPanel Designer bridge](k2b-ide-bridge.md) — the opt-in `genexus_k2b_designer` IDE bridge.
- [K2BTools for Agents compatibility](k2btools-for-agents-compatibility.md) — existing pattern operations, vendor BL gaps and reproducible licensed acceptance flow.

## Contracts

- [Response envelope](envelope.md) and [envelope coverage](envelope-coverage.md).
- [Mutation and change-set contract](change-set-contract.md) — idempotency and logical operations.
- [KB isolation and local authorization](kb-isolation-contract.md).
- [Worker ownership and orphan cleanup](worker-ownership.md).
- [Capability release states](capability-release-states.md).
- [Tool identity registry](tool-identity-registry.md) and the generated
  [operation contract inventory](operation-contract-inventory.json).
- [Required Events save isolation](events-object-save-isolation.md) (audited SDK
  bundles, their manifests and the sanitized native-proof results of
  [U11](evidence/events-u11-wwp16.1-native-proof.json) and of the U16 builds
  [189158](evidence/events-u16-wwp16.2-189158-native-proof.json),
  [189513](evidence/events-u16-wwp16.2-189513-native-proof.json),
  [189552](evidence/events-u16-wwp16.2-189552-native-proof.json),
  [189647](evidence/events-u16-wwp16.2-189647-native-proof.json),
  [189647 with WorkWithPlus 16.2.1](evidence/events-u16-wwp16.2.1-189647-native-proof.json) and
  [189647 with WorkWithPlus 16.2.2](evidence/events-u16-wwp16.2.2-189647-native-proof.json))
  and the [restricted U16 Events save candidate](events-save-u16-candidate.md).
- [Snapshot canônico de Events](events-canonical-snapshot.md) — captura de Rules, verificação de Save e rollback.

## Architecture and debugging

- [npm dependency audit](dependency-audit.md) — weekly reports, accepted advisories and the optional enforcement gate.

- [Technical architecture](technical_architecture.md) — the Gateway/Worker runtime.
- [Optional GxMcpHub](../src/GxMcpHub/README.md) — isolated per-KB profile, write policy, shared Gateway lifecycle, and Windows process supervision ([#1093](https://github.com/lennix1337/Genexus18MCP/issues/1093)).
- [MCP debugging guide](mcp_debugging_guide.md).
- [GeneXus 18 SDK discovery](sdk_gx18_discovery.md) — SDK bootstrapping and performance findings.
- [Performance baseline and targets](metrics-baseline.md) and the [benchmark reports](benchmarks/).
- [Shell-out security audit](security-audit-shell-outs-2026-05-24.md).

## Testing and validation

- [Live KB test harness](live-kb-test-harness.md) and the [live-KB validation matrix](live-kb-validation-matrix.md).
- [Local SDK build outside the MCP](sdk-local-msbuild.md): specify, generate and compile a test KB with the SDK's MSBuild tasks, without `BuildOne`/`BuildAll` or Cloud.
- [SDK CI validation lane](ci-sdk-validation.md).
- [Agent evaluation corpus](agent-evals.md).
- [Agent evaluation scoreboard](agent-eval-scoreboard.md).
- [Release build warning baseline](build_warning_baseline.md).
- [Record safety and performance evidence](transaction-records-benchmarks.md).

## Contributing, agents and releases

- [Agent playbook](agent_playbook.md) — SDK authoring order, placement and Windows gotchas.
- [Agent operations reference](agent-operations.md) — KB selection contracts, test KB table, runtime iteration and the install/update decision matrix moved out of `AGENTS.md`.
- [Agent coordination](agent-coordination.md) — delegating implementation and review lanes.
- [Multi-PR review playbook](pr-review-playbook.md).
- [Release protocol](release_protocol.md) and the [release recovery pointer](RELEASE.md).

## Status and roadmaps

- [Limitations tracking](mcp_limitations_tracking.md) — evidence-backed status of each capability.
- [Execution backlog](mcp_execution_backlog.md).
- [IDE parity roadmap](mcp-roadmap-ide-parity.md), [SDK coverage-gap matrix](sdk_coverage_gap_matrix.md),
  [SDK endpoints roadmap](sdk_endpoints_roadmap.md) and
  [uncovered SDK endpoints](sdk_uncovered_endpoints_2026-07-20.md).
- [Nexus IDE roadmap](nexus-ide-roadmap.md) and [recon map](nexus-ide-recon.md).

## Design spikes (not shipping capabilities)

- [Typed visual authoring](typed-visual-authoring.md).
- [Deterministic conversion bundle](conversion-bundle.md).
- [Business Component adapter](business-component-adapter.md).

## Investigations and historical records

- [WWP PatternInstance investigation](wwp_pattern_investigation.md).
- [WorkWith PatternInstance default materialization investigation](workwith-default-materialization.md).
- [Pattern Settings SDK save audit](pattern-settings-sdk-audit.md) and
  [Pattern Settings templates (3.2.2 record)](pattern-settings-templates.md).
- [Team Development ignored objects](teamdev_commit_ignore_505.md).
- [Friction report 2026-05-22](mcp-improvements-2026-05-22.md).
- [3.0 integration evidence 2026-09-06](v3-integration-evidence-2026-09-06.md).
- [SDK probe artifacts](sdk-probe/README.md) — generated SDK surface maps and feasibility notes.

## Other directories

- [`plans/`](plans/) and [`superpowers/`](superpowers/) — dated implementation plans and design specs.
- [`issues/`](issues/) — issue investigation notes.
- [`schemas/`](schemas/) and [`examples/`](examples/) — JSON schemas and example payloads.
