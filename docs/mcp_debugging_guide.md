# GeneXus MCP Debugging Guide

This guide documents how to debug the current MCP-first runtime.

## Runtime shape

- Client or extension talks MCP to the gateway.
- Gateway talks to the worker.
- Worker talks to the GeneXus SDK and KB.

## Primary checks

### Worker sharing and transport diagnostics

`genexus_whoami` reports Worker ownership separately from the client transport:

| Field | Values | Meaning |
| --- | --- | --- |
| `worker.sharingMode`, running `workerHealth.sharingMode` | `isolated`, `shared-host` | Dedicated Worker or attachment to a shared WorkerHost. |
| `worker.diagnostics.mode` | `stdio-isolated`, `shared-host` | Existing Worker attachment diagnostic vocabulary; `stdio-isolated` denotes the direct Worker path, including an HTTP Gateway. |
| Configuration `GatewayMode` | `stdio-isolated`, `http-shared` | Client-facing Gateway transport/deployment mode. |

An isolated Worker can serve either Gateway mode. A shared WorkerHost is
configured with `GatewayMode=stdio-isolated`. Do not infer the Gateway's HTTP
or stdio transport from `worker.diagnostics.mode`.

Issue #257 corrects the running health envelope's previous `stdio-isolated`
sharing value to the canonical `isolated`, matching `worker.sharingMode`.
Consumers matching the old health value should accept `isolated`; field names,
envelope shape and `worker.diagnostics.mode` remain unchanged.

### HTTP MCP sanity

Validate against `/mcp`.

For legacy, session-oriented MCP `2025-11-25`:

- `MCP-Protocol-Version: 2025-11-25`
- POST `Content-Type: application/json` and `Accept: application/json, text/event-stream`
- SSE `GET` requests must include `Accept: text/event-stream`
- `initialize` before other MCP requests
- `MCP-Session-Id` reused after initialization

Typical flow:

1. `initialize`
2. `tools/list`
3. `resources/list`
4. `tools/call`

### stdio sanity

When launching the gateway as a stdio MCP server:

- stdout must remain reserved for protocol messages
- logs belong on stderr
- the process must stay idle without printing banner text
- the npm wrapper persists failed stdio launches at `%LOCALAPPDATA%\GenexusMCP\logs\last-stdio-error.txt`

### Recover after a closed client transport

If a client-owned STDIO process exits, the agent can self-heal without any
script or client restart: call `genexus_connection_recover`. It probes every
open worker, kills and respawns only the unhealthy ones (force=true targets
all), confirms each replacement is SDK-ready, and clears the semantic cache.
For out-of-band HTTP access from a terminal, any MCP client pointed at
`http://127.0.0.1:<HttpPort>/mcp` works, but only when the gateway serves HTTP:
the shared gateway (`GatewayMode: http-shared` with `McpStdio: false`, or
`Server.SharedGateway: true` / `GXMCP_SHARED_GATEWAY=1`). With `McpStdio: true`
and no shared gateway, `HttpPort` (default 5000) is not bound and nothing answers
on it; the gateway logs `HttpPort … is not bound` at startup. The gateway must
already be running; process supervision remains the deployment's responsibility.

### Reading job output

No HTTP endpoint serves job output. Read it with the MCP tool, which is read-only:
`genexus_lifecycle action=result target=op:<id>` returns the completion payload of a
finished operation, and `status` with the same target reports progress. When the
full log is kept on disk, the response carries `fullLogPath`.

### MCP extension negotiation and validation

As checked on 2026-12-01, the [official extension registry](https://modelcontextprotocol.io/extensions/overview)
lists Tasks as **Beta, to Core**, Skills as **Beta**, and File Uploads as
**Experimental**. The [Claude product announcement](https://claude.com/resources/articles/skills-over-mcp-tasks-and-more)
calls Tasks and Elicitation generally available in Claude; that product status
does not change the protocol extension stage. The Gateway's modern wire contract
targets MCP `2026-07-28`.

| Feature | Current Gateway contract | Validation boundary |
| --- | --- | --- |
| Skills | `server/discover`, `skills/list`, `skills/get`, and `resources/read` expose the catalog, `skill://` files, Nexa references, sizes, and SHA-256 digests. Existing `genexus://kb/skills/*` resources remain available. | Contract tests verify every advertised file and digest. Client discovery needs an interactive client that supports Skills. |
| Tasks | A modern `tools/call` that declares the initial Tasks extension may return a flat `resultType: task` handle. `tasks/get` returns the current state and terminal tool result; `tasks/update` and `tasks/cancel` return `resultType: complete`. | Gateway tests exercise HTTP polling, ownership, queue states, outcomes, cancellation, and expiry. Real build/rebuild progress and cancellation through a client and licensed Worker remain a separate live test. |
| Write elicitation | The existing stdio broker uses the capability declared at `initialize`. See [elicitation](elicitation.md) for the policy and configuration. | Modern per-request MRTR elicitation and task `input_required` are not implemented. Confirmation-policy work is tracked separately in [#1131](https://github.com/lennix1337/Genexus18MCP/issues/1131). |
| File uploads | The experimental inline upload path accepts `.xpz` packages up to 1 MiB for `genexus_transfer`. | This is not a completed stable upload standard or support for out-of-band uploads/XML. A real client-to-Worker import needs a disposable KB test. |

The [Tasks specification](https://tasks.extensions.modelcontextprotocol.io/specification/2026-07-28/tasks)
requires the client capability on **each request**. In `params._meta`, declare:

```json
{
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientCapabilities": {
    "extensions": {
      "io.modelcontextprotocol/tasks": {}
    }
  }
}
```

The empty settings object selects the initial extension. An explicit unknown or
malformed `revision`, including `null`, does not enable Tasks. Such tool calls
retain ordinary tool responses; task methods return `-32021` with
`requiredCapabilities`. A modern HTTP request also needs the same stable
`Mcp-Client-Id` throughout creation, polling, updates, and cancellation. Without
it, the Gateway returns `-32602` before dispatch. The formerly used `-32023` is
unassigned in the [reserved protocol error range](https://modelcontextprotocol.io/specification/2026-07-28/basic).

Modern HTTP calls do not share a selected KB. Pass `kb` explicitly when creating
KB-bound work; subsequent task requests use the task's recorded KB and retain
session, owner, generation, and epoch checks. Another client's handle returns
`Invalid taskId` and cannot cancel its job. Legacy clients retain their selected
KB checks and existing response envelopes.

`ttlMs` measures time from task creation, not from the last poll. Live and queued
modern tasks report `null` because the registry does not expire unfinished work.
Once terminal, the value includes execution time plus the registry's configured
retention interval; a build lasting over ten minutes therefore remains pollable.
The legacy TTL field is unchanged. `tasks/update` acknowledges and ignores
unknown input-response keys because this Gateway currently emits no pending
task input requests.

For [#1100](https://github.com/lennix1337/Genexus18MCP/issues/1100), keep contract
coverage separate from a completed client acceptance test. Before closing the
issue, validate interactive Skill loading, build/rebuild progress and cancellation,
and an inline import on a disposable `C:\KBs\*teste*` KB with Cloud disabled.
Also cover equivalent lifecycle requests from different clients: the existing
coalescing path can return the canonical operation's handle to a non-owner, which
the task polling ownership checks then reject. Modern MRTR, task notifications,
and future upload mechanisms must not be inferred from polling or inline-upload
coverage. The [Claude Code MCP documentation](https://code.claude.com/docs/en/mcp)
explicitly excludes Skills over MCP from `claude -p` and the Agent SDK; a headless
tool call is not evidence of interactive Skill discovery.

## Common failure modes

### Invalid JSON-RPC id handling

Preserve the original JSON type of `id` in responses. Converting a numeric `id` into a string breaks clients even when the payload looks correct.

### Session misuse

For legacy `/mcp` sessions, verify reuse of the correct `MCP-Session-Id`. For modern task requests, verify `Mcp-Client-Id` and the per-request capability metadata described above.

### Protocol-version mismatch

For the legacy initialization flow, verify `MCP-Protocol-Version: 2025-11-25`. Modern requests use `2026-07-28` and matching protocol metadata; do not mix the two request models.

### Worker startup failure

If discovery works but `tools/call` fails, inspect worker startup and GeneXus SDK loading. The gateway can initialize without a healthy worker, but execution calls cannot succeed.

### Native index recovery

After an idle timeout, the Gateway starts a warm-cache refresh when the Worker
is acquired again. It does not eagerly respawn an intentionally idle Worker.
`Ready` alone does not mean reads are available: wait for `freshness=current`.
If `Ready/stale/Idle` persists with no index thread active, use `action=index
force=false` to refresh the existing snapshot rather than discard it.
`index.workerAlive` describes the indexing thread, not the SDK process;
`Ready/current/Idle` with `index.workerAlive=false` is a normal completed scan.

The native index reports build activity separately from index availability. A
status of `Building` means the worker is alive and making progress; `Stalled`
means the worker is alive but has exceeded the no-progress window; `Starting`
means startup or a bounded retry backoff is still pending; `WorkerExited`
means a worker that had started is no longer alive. `Recovering` means an
explicit force recovery is still waiting for the previous STA index thread to
exit; no new generation is started while it remains alive. If the bounded stop
window expires, the response is `IndexRecoveryPending`; retry the explicit
force after `workerAlive=false`. Stalled or exited operations are reported as
`recoverable=true` with an `operationId`.

Use the read-only status call first:

```json
{"action":"status","wait":30,"freshness":"current"}
```

Only an explicit recovery request may stop a stalled generation:

```json
{"action":"index","force":true}
```

Repeated `index` requests while a healthy operation is active reuse its
`operationId`; they do not cancel or start a second worker. Recovery only
rebuilds the MCP index cache. It does not invoke Specify, Generate, Build,
Rebuild, Reorg, publication, or execution, and it does not write GeneXus
objects.

### Long-running tool timeout with operation tracking

When a tool exceeds the gateway timeout budget, the request may continue in the worker.

The timeout error now includes:

- `operationId`
- `correlationId`

Use:

- `genexus_lifecycle(action='status', target='op:<operationId>')`
- `genexus_lifecycle(action='result', target='op:<operationId>')`

Automated smoke script:

- `powershell -ExecutionPolicy Bypass -File scripts/mcp_smoke.ps1`
- `python scripts/mcp-wire-conformance.py` exercises legacy HTTP, sessionless
  2026 HTTP/SSE and stdio with request-id and Host/origin isolation checks.

You can also stream status via SSE (`GET /mcp`) and listen for `notifications/message` entries emitted by the gateway.

### Patch ambiguity and no-match diagnostics

For `genexus_edit(mode='patch')`, the worker now emits explicit patch statuses:

- `Applied`
- `NoChange`
- `NoMatch`
- `Ambiguous`
- `Error`

Prefer checking `patchStatus` and `details` before retrying with larger payload changes.

### AXI-style MCP tool payload metadata

`tools/call` responses may now include additive gateway metadata inside the JSON text payload:

- `_meta.schemaVersion` (current: `mcp-axi/2`, bumped in v2.0.0; field is underscore-prefixed per MCP convention)
- `_meta.tool`
- list helpers (`returned`, `total`, `empty`, `hasMore`, `nextOffset`) when inferable
- truncation signal (`_meta.truncated=true`) and contextual `help` hints
- v2.0.0 fields: `_meta.idempotent`, `_meta.batched`, `_meta.dryRun`, `_meta.removedTools` (see `docs/llm_cli_mcp_playbook.md`)

If a response from `genexus_query` or `genexus_list_objects` is missing fields such as `description`, `parent`, or other metadata, the most likely cause is the compact projection being applied. `axiCompact` defaults to **`true`** for both tools, returning only `name`, `type`, and `path` (plus `parentPath` for `genexus_list_objects`).

### Field projection and compact mode

`genexus_query` and `genexus_list_objects` apply compact projection by default:

- To get the full payload (description, parent, metadata, etc.), pass `axiCompact: false` explicitly.
- To receive a custom subset of fields, use the `fields` parameter (array or comma-separated string).

These options keep token volume low while preserving protocol compatibility. If you are here because a field is missing, adding `axiCompact: false` to the call is the first thing to try.

### Save fallback diagnostics

When source-part saves use fallback strategy (`object_save_only`), this is surfaced in response metadata (`retryStrategy`) and gateway metrics.

Fetch aggregate metrics with:

- `genexus_lifecycle(action='status', target='gateway:metrics')`

## What changed from the old model

- HTTP MCP is active and official.
- The gateway HTTP surface is `/mcp` only.
- Nexus-IDE and current clients should be debugged through the MCP session flow.
