# Human-in-the-loop elicitation

The Gateway can ask the **human** a question through the MCP client, using the
`elicitation/create` request from MCP revision 2025-06-18, instead of returning
an error the agent has to work around. Two situations use it today:

| Situation | Without elicitation | With elicitation |
|-----------|---------------------|------------------|
| A KB-bound tool call fails with `KB_AMBIGUOUS` or `KB_CONTEXT_REQUIRED` and no `kb` argument was passed | The agent gets the error and has to guess an alias or call `genexus_kb` first | The client shows a picker with the open and declared KBs. The choice is applied with `genexus_kb action=select` (session only, config untouched) and the original call is replayed once. The replayed result carries `_meta["gxmcp/humanSelectedKb"]`. |
| A call requires human confirmation under the configured mode | The Worker's existing confirmation and validation rules apply | The client asks the human to approve the described effect. Approval forwards the call with `confirm=true`; a refusal returns `HUMAN_DECLINED`, `HUMAN_CANCELLED` or `HUMAN_CONFIRMATION_TIMEOUT` and nothing reaches the Worker. |

## Confirmation policy

Deletion, database reorganization and deployment ask even with `confirm=true`
in every enabled mode:

- `genexus_delete_object` unless `dryRun=true`;
- `genexus_data_view action=delete` unless `dryRun=true`;
- `genexus_io action=delete_kb_objects` unless `dryRun=true`;
- `genexus_lifecycle action=reorg` and its legacy `genexus_build` equivalent;
- `genexus_deploy action=deploy`, or `genexus_lifecycle action=build|build_all|rebuild`
  with `deploy=true` when not previewing.

In the default `auto` mode, boolean `confirm:true` skips the dialog for full-part
edits (including `PatternInstance`, batches and change-set apply), XPZ/text/part
imports, and ordinary Build All/Rebuild calls. Without that flag these calls
still ask. `strict` always asks for these confirmation candidates;
`destructive-only` never asks for them. Neither mode injects consent into an
unprompted request: imports still need the Worker's required `confirm:true` and
`dryRun:false`, and all version checks and explicit-KB rules remain in force.

Exports, reads and supported previews never ask for operation confirmation.
This includes `genexus_edit dryRun:true`, full-part `validate:"only"`,
`changeSet.action=preview|validate` (omitted action defaults to preview), and
transfer import's default dry run. Batch previews follow the routed semantics:
top-level `dryRun:true` previews the whole batch; top-level `validate:"only"`
does not preview `targets[]` or `parts[]`.

Only flags honored by the execution route count as previews. For reorganization,
use `reorg_preview`: `reorg` ignores `dryRun`. Legacy `genexus_build` and
`genexus_write_object` also ignore it. A change-set `apply` ignores top-level
`dryRun` and `validate`. Decline or cancel stops a prompted call before dispatch.

`genexus_lifecycle action=reorg_script` generates the script of the pending
reorganization and never runs it: like a directed `build`, it is not a
confirmation candidate in any mode.

## When it is active

Elicitation is used only when all of these hold:

1. the client declared form support in `capabilities.elicitation`: `{}` (legacy),
   `{"form":{}}`, or a declaration containing both `form` and `url`. A URL-only
   client cannot answer the Gateway's forms and keeps the non-interactive path;
2. the session uses the stdio transport. HTTP sessions and the legacy HTTP proxy
   keep the non-interactive behaviour;
3. `GXMCP_ELICITATION` is not `off`.

Without the capability, a registered transport sender, or with elicitation off,
the Gateway uses its existing non-interactive path. Once it asks for approval,
it does not dispatch on a timeout, client error, or unrecognised answer. The KB
picker still returns the original context error if it cannot get a selection.

## Configuration

| Variable | Values | Default |
|----------|--------|---------|
| `GXMCP_ELICITATION` | `auto`: honor boolean `confirm:true` for ordinary edits/imports/builds; always confirm deletion/reorg/deploy. `destructive-only`: only confirm deletion/reorg/deploy. `strict`: confirm all candidates even with `confirm:true`. `off`: never elicit. | `auto` |
| `GXMCP_ELICITATION_TIMEOUT_SECONDS` | How long to wait for the human. An unanswered confirmation is treated as a refusal; an unanswered KB picker returns the original error. | `300` |

For a trusted local client, set `GXMCP_ELICITATION=destructive-only` in the
environment used to launch its Gateway process, then restart that process.
The variable is spelled **GXMCP_ELICITATION**, without an underscore between
`GX` and `MCP`. Unknown values fall back to `auto`; names are case-insensitive.

The KB picker is independent of operation confirmation and remains enabled in
`auto`, `strict` and `destructive-only`. A read or export without a resolvable KB
can still need that selection; pass an explicit `kb` or select one for the session.
`off` disables both kinds of elicitation.

Capability negotiation follows the [MCP form/URL capability contract](https://modelcontextprotocol.io/specification/2025-11-25/client/elicitation#capabilities).
Malformed or unknown-only capability objects do not enable form requests.

## Implementation

- `src/GxMcp.Gateway/ElicitationBroker.cs` tracks client capabilities for each
  session, sends `elicitation/create` through the sender the transport registered,
  and correlates the client's response by its `gxmcp-elicit-<n>` id.
- `src/GxMcp.Gateway/Program.Elicitation.cs` holds the destructive-operation policy
  (`DescribeDestructiveOperation`), the confirmation step that runs before dispatch,
  and the KB recovery step that runs after it. The multi-action subset of this policy
  is also published to clients in `tools/list` (profile `all`) under `_meta["gxmcp/actionEffects"]`
  (`src/GxMcp.Gateway/ActionEffectCatalog.cs`).
- Tests: `src/GxMcp.Gateway.Tests/ElicitationTests.cs`, `ElicitationPolicyTests.cs`
  and `ElicitationWriteTests.cs`.
