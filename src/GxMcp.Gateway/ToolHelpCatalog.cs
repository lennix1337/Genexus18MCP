using System.Collections.Generic;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;

namespace GxMcp.Gateway
{
    internal static class ToolHelpCatalog
    {
        private const string ContextLeaseContract =
            "\n\n## KB context, ownership, and compatibility\n" +
            "- Default local workflow: `GatewayMode=stdio-isolated`, `ResolutionPolicy=strict`. An explicit valid local KB path is sufficient for `genexus_kb action=open`; hardened deployments add OS/root/network controls outside client registration.\n" +
            "- Strict resolution is explicit `kb` → session `select`/`set_session_default` → strict rules. Persisted defaults do not seed a strict session and declared KBs are not auto-opened. `ResolutionPolicy=legacy` preserves `config-default` → `single-open` → `declared-first` and legacy persistent `set_default`.\n" +
            "- `open` creates an owner-scoped lease; `select` changes only in-memory session state; `close` releases only the caller's lease. A `kb` selector identifies a target but does not transfer ownership.\n" +
            "- Stateful KB-bound calls without the caller's active lease fail with `KB_NOT_OWNED`; invalid/mismatched and expired leases use `KB_LEASE_INVALID`/`KB_LEASE_EXPIRED`. Duplicate worker startup is `KB_LOCKED` (internal marker `WORKER_HANDSHAKE_REJECT_BUSY`).\n" +
            "- Neutral gateway operations and explicitly lease-free reads must not be used to infer a KB. Sessionless HTTP cannot use `select` and returns `KB_SESSION_UNAVAILABLE`.\n" +
            "- `GXMCP_HTTP_TOKEN` is an environment secret: when set, send it on every `/mcp` request in an Authorization header using Bearer TOKEN or in X-GXMCP-Token; never put it in config, registration, MCP output, leases, journals, or logs. Loopback without a token remains local-friendly; non-loopback without one is refused.\\n";

        private static readonly Dictionary<string, string> _helpTexts = new(System.StringComparer.OrdinalIgnoreCase)
        {
            ["genexus_wire"] =
                "# genexus_wire\n\n" +
                "High-performance native Rust call graph and impact engine (sub-10ms) for exported text source trees.\n" +
                "Use it when you have an exported source tree (`dir`); on a native KB start with `genexus_whoami` and use `genexus_impact` / `genexus_object_context`.\n\n" +
                "## Requires a text source tree, not a native KB (except pack_task)\n" +
                "genexus_wire reads GeneXus sources **from files**. A native GeneXus 18 Knowledge Base keeps its object sources in the KB database, not on disk, so every action except `pack_task` refuses it with `GXWIRE_REQUIRES_TEXT_SOURCE_TREE` before any process starts: indexing that folder would walk gigabytes of generated output (environment, build, obj, UserControls, Locks, OutputLogs...) and report it as a graph.\n" +
                "Export the text tree first: `genexus_io action=export_kb_to_text format=native part=all outputPath=<folder>` writes the SDK text tree under `<folder>\\src`; then `genexus_wire action=index dir=<folder>` once and query with the same `dir`. The refusal carries this as `textTreeExport`. `action=doctor` still runs on a native root and answers `textSourceTreeRequired: true` with the same guidance.\n" +
                "`pack_task` works on the native KB the session has open, without any export: the Worker resolves the objects through the SDK-backed index and returns them with their direct callers and callees. It is read-only and runs no Specify, Generate, Build, Rebuild, reorganization or execution (see below).\n" +
                "To work on a native KB itself, use the SDK-backed tools instead: `genexus_impact` and `genexus_object_context` (the equivalents of `callers`/`impact` and `pack_task`), `genexus_read`, `genexus_query`, `genexus_search_source`, `genexus_analyze`, `genexus_inspect`.\n" +
                "genexus_wire writes nothing into the directory it analyses: the index lives under `%LOCALAPPDATA%\\GxMcp\\Cache\\gxwire`.\n\n" +
                "## Index first, then query\n" +
                "`action=status` answers from the index and returns `GxwireCacheMissing` (with the exact `action=index` call) when there is none, instead of parsing the tree on the fly. The other queries parse on the fly when no index exists, which on a large tree ends in `GxwireTimeout` pointing at `action=index`. `index` has a 900 s budget (`GXMCP_GXWIRE_TIMEOUT_SECONDS` raises it; queries get 30 s) and reports `cachePath`, `cacheExists`, `nodes` and `elapsedMs`. gxwire has no folder exclusions yet, so `dir` must be a text source tree, never a KB root.\n\n" +
                "## Error codes\n" +
                "Every failure is an envelope with `code`, `message`, `hint` and a `diagnosticContext` (action, kbRoot, cachePath, cacheExists, exitCode, elapsedMs, timeoutSeconds, bounded stderrTail/stdoutHead, exceptionType); none surfaces as a bare `Internal error`.\n" +
                "- `GxwireNotFound`: gxwire.exe is not next to the Gateway, under publish/, src/gxwire/target/release/ or on PATH.\n" +
                "- `KB_CONTEXT_REQUIRED`: no `dir`/`kb` resolved to an existing directory.\n" +
                "- `GXWIRE_REQUIRES_TEXT_SOURCE_TREE`: `dir` is a native KB root (see above).\n" +
                "- `GxwireCacheMissing`: `status` without an index; run `action=index`.\n" +
                "- `GxwireTimeout`: the budget expired and the child was killed; the hint says whether to index first, raise the budget, or run `gxwire.exe --index` manually.\n" +
                "- `GxwireExecutionFailed`: non-zero exit, with `exitCode`, the engine's own code when it printed one (`engineCode`, e.g. SymbolNotFound) and a bounded stderr tail.\n" +
                "- `GxwireOutputUnparsable`: exit 0 but empty output, or non-JSON output for `format=json`.\n" +
                "- `ProcessStartFailed` / `GxwireException`: the process could not be started, or the gateway failed before gxwire answered; `exceptionType` and a bounded message are in the context.\n\n" +
                "## pack_task on a native KB\n" +
                "Pass `targets` (object names, `Type:Name` or `Module.Name` to disambiguate) for the exact objects to pack; whole identifiers in `task` that match an indexed object are resolved as well and marked `via: task-text`. Plain words in `task` are never looked up, and a bare word that only matches an attribute, table, folder or module is skipped (listed under `skipped`) unless it is passed in `targets`.\n" +
                "The result carries: `anchors` (the resolved objects: type, path, module, guid, parm rule, direct `callers`/`callees` with `_total`/`_truncated`/`_read` flags and per-side `trust`, `parts_listed`), `links` (calls among the requested objects), `unresolved` (name, reason and near matches), `ambiguous` (every candidate, none picked), `skipped`, `omittedTargets` (objects left out by `token_budget`, the time budget or the anchor cap, by name), `consulted` (sources read; `partBodiesRead` is always empty), and `limitations` (partial index coverage, names taken from free text, parts that could not be listed).\n" +
                "`token_budget` (default 1200) bounds the anchors; `full=true` lifts it (at most 25 anchors). No part body is read: use `genexus_read name=<object> part=<part>` for the code. If every explicit target fails to resolve the call returns `TargetsNotResolved` with the same details; with the index still building it returns `IndexNotReady`.\n\n" +
                "## Actions\n" +
                "- `pack_task` (default): Complete orientation bundle for a task description (ranked symbols, callers, signatures, variables) bounded under token_budget (default 1200). On a native KB it is built through the SDK from `targets`/names in `task` (see above).\n" +
                "- `status`: Live KB graph status, node/edge counts, and top PageRank-central architectural hubs (content first).\n" +
                "- `for`: Intent-based ranking of GeneXus symbols for a natural language task with domain synonym expansion (e.g. fat->faturamento, ped->pedido, cli->cliente).\n" +
                "- `callers`: 1-hop and transitive callers of a symbol.\n" +
                "- `impact`: Blast radius calculation and downstream dependencies of an object or attribute.\n" +
                "- `path`: Shortest call and data dependency chain between two symbols (requires `from` and `to`).\n" +
                "- `slice`: Intra-object data-flow definition-use chain for a variable (e.g. `ProcName:VarName`).\n" +
                "- `safe_delete`: Verifies if a symbol can be deleted without breaking callers or schemas.\n" +
                "- `index`: Pre-indexes source files for instant subsequent queries.\n" +
                "- `doctor`: Diagnostic check of the gxwire binary, index cache, and CPU threads.\n\n" +
                "## Formats\n" +
                "- `xml` (default): Compact, token-efficient XML structured specifically for LLMs.\n" +
                "- `toon`: Tabular Object-Oriented Notation (~40% token savings over JSON, structured tables with clean schema).\n" +
                "- `mermaid`: Generates ready-to-render Mermaid diagram (graph LR / graph TD) for markdown artifacts.\n" +
                "- `json`: Standard JSON payload.\n\n" +
                "## Flags\n" +
                "- `full`: Set to true to bypass token budget clipping and output exhaustive graph results.\n\n" +
                "## Performance\n" +
                "- Zero-allocation lexing and CSR compressed graph traversal in sub-10ms.\n" +
                "- Incremental cache freshness: automatically checks file mtimes and selectively rebuilds on changes.\n" +
                "- Independent of the GeneXus STA thread / worker pool, except `pack_task` on a native KB, which runs in that KB's Worker.\n",

            ["genexus_compare"] =
                "# genexus_compare\n\n" +
                "Read-only comparison of objectA and objectB. The SDK remains authoritative for equal and differences (SDK part descriptor names); mode=properties is unchanged.\n\n" +
                "When content differs, diffs describes shared parts: part is the genexus_read alias, partType is the SDK descriptor, and unified is an A-to-B unified diff with three context lines. Each diff uses a/part and b/part headers; use its enclosing part field to identify the source. One contiguous replacement hunk is emitted, not necessarily the shortest edit script.\n" +
                "CRLF and bare CR normalize to LF. Final-newline differences are preserved with standard no-newline markers. SDK equality is not overridden: normalizedTextEqual means the SDK differs but normalized text does not.\n" +
                "Input bodies are capped at 1,048,576 UTF-16 code units; unified output at 16,384 units per part, with a 131,072-byte serialized JSON evidence budget across parts (metadata is retained). Over-limit evidence is omitted entirely with omittedReason=truncated, truncated=true and limit/maxChars or maxBytes; no incomplete patch is returned.\n" +
                "Other per-part omittedReason values: nonTextualPart, readFailed, compareFailed. Comparison failures do not assert a difference; enumeration failure sets diffsOmittedReason=readFailed. Other parts and the top-level SDK verdict survive. Parts absent from either object are not compared. No writes, merge, build or execution.\n",

            ["genexus_query"] =
                "# genexus_query\n\n" +
                "Search objects in the active Knowledge Base.\n\n" +
                "## Query prefixes\n" +
                "- `usedby:<name>` — objects that reference <name>\n" +
                "- `type:<ObjectType>` — filter by Transaction, Procedure, WebPanel, etc.\n" +
                "- `description:<text>` — search inside object descriptions\n" +
                "- `parent:<folder>` — filter by direct parent folder\n" +
                "- `parentPath:<a/b/c>` — filter by full folder path\n\n" +
                "## Index behaviour\n" +
                "- The first call on a fresh install triggers the KB index build.\n" +
                "- `_meta.partial=true` means more results are still being indexed.\n" +
                "- Literal-name queries (no prefix) skip the index entirely.\n" +
                "- `genexus_read`, `genexus_edit`, `genexus_list_objects`, and `genexus_lifecycle` are index-independent.\n\n" +
                "## Defaults\n" +
                "- `axiCompact: true` — pass `false` to get the full payload.\n" +
                "- `limit: 50`, `offset: 0`.\n" +
                "- `exactMatch: true` restricts results to the exact object name after the query is normalized.\n\n" +
                "## Federated discovery (issue #356)\n" +
                "- `kbs: ['KbAlpha','KbBeta']` runs the same read-only search over an explicit KB set in one call. Same-named objects in different KBs keep their own GUID, path and KB attribution; a flat name across KBs means nothing, so there is no top-level `count`.\n" +
                "- **Read `coverage` first.** `coverage.complete` is true only when every requested KB was searched to completion. `coverage.searched` lists the KBs that actually ran; `coverage.incomplete` lists the ones that did not finish. An entry with `status != 'ok'` or `complete: false` is **not** evidence of zero matches.\n" +
                "- Per-KB `status`: `ok`, `notOpen` (declared but no open Worker), `unknownAlias`, `warming` (Worker still starting), `error`, `timeout`, `budgetExceeded`, `canceled`.\n" +
                "- It **never opens a KB**. The Worker pool has finite capacity and opening one can evict the KB you are working in, so a `notOpen` KB is reported with the command that opens it (`genexus_kb action=open`) rather than silently started. Same for `warming`: repeat once `genexus_whoami` reports it ready.\n" +
                "- Bounds: max 16 aliases; `maxConcurrency` (default 4, max 8); `perKbTimeoutMs` (default 30000, max 120000); `maxTotalResults` across all KBs (default 500, max 5000). A budget cut marks that KB `budgetExceeded` with `complete: false` and leaves its `nextCursor` intact, so the answer is short rather than silently truncated.\n" +
                "- Continue per KB with `cursors: { KbAlpha: '<nextCursor>' }`. A cursor for an alias outside `kbs` is rejected (`MultiKbCursorInvalid`), never dropped - a silently discarded cursor is how a resumed page repeats its first page. Mutually exclusive with `kb`; `kbs` bypasses session selection entirely.\n" +
                "- No second search engine: each KB runs the same `Search -> Query` route, so a match means the same thing federated as alone. This does not imply a cross-KB call graph.\n\n" +
                "## Examples\n" +
                "- `{ query: 'type:Procedure', limit: 20 }`\n" +
                "- `{ query: 'usedby:InvoiceProc' }`\n" +
                "- `{ query: 'OrderTrn', fields: 'name,type,path,description' }`\n" +
                "- `{ query: 'name:\"Customer\"', kbs: ['KbAlpha','KbBeta'] }`\n",

            ["genexus_lifecycle"] =
                "# genexus_lifecycle\n\n" +
                "Build, validate, index, or poll the active Knowledge Base.\n\n" +
                "With GXMCP_ELICITATION=auto, confirm:true skips confirmation for ordinary build_all/rebuild. destructive-only skips those dialogs; strict retains them. Reorg and builds with deploy:true still ask in every enabled mode. Supported dryRun previews never ask; reorg requires reorg_preview instead.\n\n" +
                "## Actions\n" +
                "- `build` — non-blocking when `estimated_seconds >= 20`; returns `{ operationId, job_id, status: 'running', pollTarget: 'op:<id>' }` and surfaces `_meta.background_jobs` on the next call. Pass `wait_until_done: true` to block until terminal (single turn instead of polling); the same terminal wait is available for `specify`, `specify_only`, `reorg_script`, `validate-kb`, `reorg`, and forced `index`.\n" +
                "- `build_all` — incremental Build All for the entire selected KB (`ForceRebuild=false`). It is global and rejects `target`; if the SDK reports a required reorganization it returns `status: 'ReorgRequired'` without applying the reorg. SDK builds allow configured pre/post-build commands, under the SDK's conditions; these commands can have external effects. `buildEvents.executionVerified` stays null: `buildAllDone` confirms the build task, not those commands. Inspect command output in `fullLogPath` and verify their intended effects.\n" +
                "- `rebuild` — forced Rebuild All (`ForceRebuild=true`) for the entire selected KB. Like `build_all` it is global and rejects `target` with `TargetNotSupported`; use `build` with `target` for a directed build. Unlike `build_all`, it runs the SDK task with SDK events suspended, which also keeps the configured pre/post-build commands from being dispatched; use `build_all` when they must run.\n" +
                "- `validate` — inline validation/specifier check. Returns the result in the same call; it does not currently use the background-job path.\n" +
                "- `index` — rebuilds the search index. Pass `force=true` to ignore the on-disk cache.\n" +
                "- `status` — accepts a Gateway operation id (`op:<id>` or the bare id) and a legacy Worker `taskId`; pass `wait_seconds > 0` to long-poll up to 600s. Use `until=change|terminal` (`wait_until_done=true` implies `terminal`). Status warning output is cursor-based (`newWarnings` plus totals); use `action=result` for the full warning list. A positive lifecycle status wait is not cut to the generic 50s no-progress cap; without `target`, `wait` blocks on the search index and `freshness` sets the target state: `freshness='current'` waits for a warm-start delta refresh to finish (a snapshot restored from the warm cache is `Ready` but `stale`, so a status-only wait returns immediately). The reply carries `waitSatisfied` so a timeout is distinguishable from success.\n" +
                "- `specify` — Spec+Gen only (no compile, no deploy) for `target`. GeneXus specifies the environment's copy of an object, which only a build refreshes, so a target edited since its last build is refused with `SpecifyStaleEnvironmentCopy` (`failureOrigin: 'stale_environment_copy'`, nothing specified) rather than reporting the last build's diagnostics as current. Run `build` with `skipFullDeploy: true` for diagnostics on the current source.\n" +
                "- `specify_only` — Specify for ONE object, identified by `targetGuid`, and nothing else: no Generate, compile, reorganization, deploy, execution or test. `dryRun: true` returns the plan under `result.specifyOnly` (`steps`, `wouldPersist`), with `result.outcome` `WouldSpecify` or `WouldRefuse`, and changes nothing. `expectedVersion` (the `versionToken` of an earlier read) refuses with `SpecifyOnlyVersionConflict` when the object has a different version. GeneXus specifies the environment's copy of an object, so a copy that does not exist yet (a never-built object) or is stale is created or refreshed first (step `copy-to-environment`, reported under `persisted` with `verified`); this is done only for Procedure, WebPanel and API, whose copy cannot change what a reorganization would do (a Data Provider can populate tables during one). Any other type that needs a copy is refused with `SpecifyOnlyEnvironmentCopyUnsafe` (run `build`, which checks the reorganization first). It runs as a lifecycle task, sharing the per-Worker FIFO and the KB lock with builds, and, like `build`, returns an `operationId` at once; pass `wait_until_done: true` to block for the receipt in the same call (up to `wait_seconds`, default 600), or poll it with `action=status` or `action=result`. It never falls back to an external full build: with the in-process pipeline unavailable it ends `SpecifyOnlyInProcessDisabled`. The reply carries `outcome` and `specified` (true only for `Specified`: the specifier reached the object, completed without errors, and the object did not change meanwhile) and the receipt `specifyOnly`: `version`, `environmentCopy`, `stepsExecuted`, `stepsNotExecuted` (generate, compile, reorganize, deploy, execute, test), `persisted[]`, `rollback` (the design object is never written and the SDK has no operation to remove one object's copy, so it reports `applicable` and `performed: false` with the reason), `diagnostics[]` and `evidence` (`generationSuppressed`, `sdkSectionsObserved`, `generatorOutputTouched`, `noGenerationObserved`: observations, not a proof). Other outcomes: `SpecificationFailed`, `Unreachable` (no Main program reaches the object, spc0217: GeneXus skips it), `SpecificationNotObserved` (the specifier returned success but nothing shows it analyzed the object), `GenerationObserved`, `VersionUnverified` (the version could not be read after the run), `ConcurrentChange`, `Refused`, `ExecutionFailed`. The named object is always (re)specified even when the SDK considers it up to date (`evidence.rebuildApplied`). A Smart Devices panel (SDPanel) is refused with `SpecifyOnlyTypeNotSupported`: specifying it makes the SDK write the object itself and an offline database object.\n" +
                "- `reorg_script` — generate the script of the pending database reorganization and stop before running it, for review or for a change request. It runs the SDK's `Reorganize` task with `FailIfReorg` and `DoNotExecuteReorg` in its own MSBuild process: impact analysis, then generation and compilation of the reorganization programs and their script. The reorganization stays pending and the database is not touched. It is global (rejects `target` with `TargetNotSupported`) and answers for the environment that is active in the Knowledge Base (`environment` naming another one is refused with `ReorgScriptEnvironmentNotSupported`). It runs as a lifecycle task like `build`: an `operationId` at once, then `action=status` or `action=result`, or `wait_until_done: true` to block for the report. `outputDir` (an absolute folder outside the Knowledge Base) receives a byte-for-byte copy of the script (`<kb>_<environment>_<yyyyMMdd-HHmmss>_reorganization.sql`) and the complete impact report (`..._impact.json`, with every statement the analysis listed per table); with no script to copy, only the impact report is written. Existing files are never overwritten, and an export that cannot be completed leaves nothing in the folder. `dryRun: true` returns the plan and changes nothing. The finished task carries `reorgScript`: `status` (`ScriptGenerated`; `NoReorganizationNeeded` when the analysis listed no table: the Knowledge Base matches the schema GeneXus has on record for the environment (the database itself is not read); `ImpactWithoutReorganization` when it listed tables but asked for no reorganization program, so there is no script and GeneXus took the change as applied, as a build does; `Refused`; `Failed`), `reorganizationExecuted: false`, `reorganizationPending`, `stoppedBy`, `programCompiled`, `environment` (the one the run analysed; `sessionEnvironment` is added when this session has another one active), `reorganizationGenerator`, `script` (`path`, `bytes`, `sha256`, `lines`, `statements` counted by kind and the first 8000 characters in `text`), one line per table in `tables` (`code`, `message`, `needsConversionProgram` and counts; the first 50, with `tablesTotal`, `tablesTruncated`, and `tablesIncomplete` when an impact file of the run could not be read), `conversionProgramTables`, `tableMessages` (errors first), `outputErrors` (the SDK's own error lines, when the run did not end in the expected stop) and `export`. The task status follows that verdict, not the exit code of MSBuild, which `FailIfReorg` makes non-zero by design (`msBuildExitCode`). Only files the run itself wrote are reported: a script or an impact file left by an earlier run, or by another analysis, is never taken as this run's. A table with `needsConversionProgram: true` is converted by a generated program, so the script alone does not describe its reorganization. The script is the difference between the Knowledge Base and what its last reorganization recorded for this environment; a database that was not kept in step with it needs its own analysis. Refusals and failures: `ReorgScriptDeployToCloud` (Deploy to cloud is enabled for the environment, so the SDK would contact the cloud service before the analysis), `ReorgScriptGeneratorNotSupported` (the generator that runs the environment's reorganization does not declare Deploy to cloud; RPG and COBOL, for instance, run the reorganization whatever the flags say), `ReorgScriptNotSupported` (GeneXus X Evolution 3), `ReorgScriptOutputInvalid`, `ReorgScriptBusy` (a deep impact analysis, `reorg_preview` or `genexus_db action=reorg_impact` with `deep=true`, is running in the same Worker, so the task is not started; while `reorg_script` runs, those answer the retryable error `ImpactAnalysisBusy` instead of analysing, because both write the same analysis files), `ReorgScriptNotStarted`, `ReorgScriptInterrupted` (MSBuild ended before the `Reorganize` task returned, as when the IDE analyses the same Knowledge Base at the same time), `ReorgScriptNotGenerated`, `ReorgScriptUnverified`, `ReorgScriptTimedOut` and `ReorgScriptExportFailed` (the script is at `script.path` but the copy failed). It writes the impact files and the generated reorganization programs in the environment's folder, as a build that stops at the reorganization does; when nothing needs reorganizing, the environment's copy of the model is refreshed as at the start of a build.\n" +
                "- `result` — fetch the completion payload of a finished operation. The envelope names the job it answers (`jobId`, `workerTaskId`) and refuses a stored payload stamped with another task (`ResultJobMismatch`). A finished build reports the compact shape by default (`compact=false` returns the raw Worker payload): `errorCount`, `totalErrors`, `shownErrors`, `omittedErrors` and `truncated`, then an `errors` list placed first, each line capped at 300 characters. The omitted errors are only in `fullLogPath`: pass `log_offset` and `log_limit` (default 40 lines, max 200) to page that log, or the lines the task kept when the file is unavailable. The page reports `totalLines` and `nextOffset`.\n" +
                "- `inspect` — read the redacted durable mutation journal for an operation key after a lost response; it never replays the write.\n" +
                "- `reconcile` — close an unknown mutation fence only after an independent read and explicit `confirmed: true` verification; use a fresh key for any later write.\n" +
                "Worker restart is handled by `genexus_worker_reload`; use that dedicated tool instead of a lifecycle action.\n\n" +
                "## target format\n" +
                "- Build/validate: object name(s), comma- or semicolon-separated.\n" +
                "- compile_check: use a unique object name, `Type:Name`, or GUID. Folder paths and textual EntityKey values are unsupported build identifiers.\n" +
                "- `specify_only`: `targetGuid` (a GUID); names and `Type:Name` are not accepted.\n" +
                "- Build All / Rebuild All (`build_all`, `rebuild`): omit `target`; both actions always cover the selected KB.\n" +
                "- `reorg_script`: omit `target`; the script covers every table of the pending reorganization.\n" +
                "- Status/result on a background op: `op:<operationId>` or just `<job_id>`.\n\n" +
                "## Build-evidence checklist (issue #42)\n" +
                "A GeneXus build can report `Status: Succeeded` (0 errors/0 warnings) without the generated `.cs` actually landing on disk. Do NOT treat `Succeeded` alone as proof your edit was compiled. On every build result:\n" +
                "1. **Check `effective_status`.** `SucceededWithGaps` means the build reported success but the evidence gate found no fresh generated `.cs` for one or more targets — the code you edited may NOT be regenerated. Treat it as a soft failure and investigate before moving on.\n" +
                "2. **Read `generateEvidence`.** `{ ok, objectsChecked, objectsBuilt, filesWritten[], staleOrMissing[], referencedButNotBuilt[]? }`. `staleOrMissing` lists targets whose `.cs` is older than the build start (or absent). `referencedButNotBuilt` appears when `includeCallees: none` dropped objects your target calls — rebuild with `includeCallees: direct|transitive` to regenerate them. `generateEvidence` is an OUTPUT field of the terminal build result, not a request parameter: there is no `generateEvidence: true` input (it is ignored), and it is absent from the immediate `queued`/`running` reply — read it from the finished result (`wait_until_done=true`, or `action=status`/`result` on the operationId). Each `filesWritten[]`/`upToDate[]` entry carries `files[]`: every generated `.cs/.aspx/.js/.html` of the object (a Main procedure with Call protocol HTTP has both the stub `name.cs` and the real program `aname.cs`) plus `bin\\name.dll`/`bin\\aname.dll`, each with `lastWriteUtc` and `writtenDuringBuild` (last write at or after the build start).\n" +
                "3. **Check `staleGenerated`.** Objects edited via the MCP this session that have not been successfully rebuilt since. Build them (or a full build) before you rely on the generated output.\n" +
                "4. **Build/specify requests use a per-Worker FIFO.** A second request returns `status: queued` with `queuePosition`, `queuedMs`, and an `operationId`; identical normalized requests coalesce to one operation. Poll the returned id, use `wait_until_done=true`, or cancel it. Set `GXMCP_ALLOW_CONCURRENT_BUILDS=1` only when concurrent SDK builds are explicitly safe.\n" +
                "5. A build that stops making progress (phase/counts frozen) is force-failed after `GXMCP_BUILD_NOPROGRESS_SEC` (default 180s; 0 disables) instead of sitting `Running` for the full timeout.\n\n" +
                "## Examples\n" +
                "- `{ action: 'build', target: 'InvoiceProc' }`\n" +
                "- `{ action: 'status', target: 'op:abc123', wait_seconds: 600 }`\n" +
                "- `{ action: 'build', target: 'InvoiceProc', wait_until_done: true }`\n" +
                "- `{ action: 'result', target: 'op:abc123', log_offset: 200, log_limit: 40 }`  # next page of a failed build's log\n" +
                "- `{ action: 'status', wait: 30, freshness: 'current' }`  # block until the index is current\n" +
                "- `{ action: 'index', force: true }`\n" +
                "- `{ action: 'specify_only', targetGuid: '<object GUID>', dryRun: true }`  # plan only, nothing changes\n" +
                "- `{ action: 'specify_only', targetGuid: '<object GUID>', expectedVersion: '<versionToken>' }`\n" +
                "- `{ action: 'reorg_script', dryRun: true }`  # plan only, nothing changes\n" +
                "- `{ action: 'reorg_script', outputDir: 'D:\\\\releases\\\\2026-12', wait_until_done: true }`  # script and impact report exported, reorganization not run\n",

            ["genexus_worker_reload"] =
                "# genexus_worker_reload\n\n" +
                "Restart the gateway-managed Worker for an open Knowledge Base. This is a gateway operation, not a `genexus_lifecycle` action.\n\n" +
                "## Modes\n" +
                "- `mode=soft` — drain the selected worker, replace it, and wait for SDK readiness. This is the normal restart path.\n" +
                "- `mode=hard` — copy Worker binaries from `sourceDir` during the drain window, then replace the worker.\n" +
                "- `force=true` — kill and respawn directly when the worker is wedged and cannot acknowledge a graceful drain. It is only valid with `mode=soft`; `force=true` + `mode=hard` is rejected before any Worker is stopped.\n\n" +
                "## Selection and safety\n" +
                "- With one open KB, `mode=soft` is sufficient. With multiple workers, pass `alias=<alias>` (or its `kb` alias) to select the target explicitly.\n" +
                "- `mode=hard` requires a valid `sourceDir`; use the repository's Worker `bin/Debug` directory when hot-swapping a local build.\n" +
                "- A graceful response means the replacement signalled SDK-ready. A forced reload abandons in-flight Worker jobs; inspect `scope`, `affectedAliases`, and returned worker state before retrying.\n" +
                "- `force=true` with `alias`/`kb` recycles only that selected Worker and returns `scope=alias`; without a selector it is an explicit global reset and returns all affected aliases. The global path abandons in-flight jobs.\n",

            ["genexus_edit"] =
                "# genexus_edit\n\n" +
                "Edit the source or metadata of a GeneXus object.\n\n" +
                "With GXMCP_ELICITATION=auto, confirm:true skips full-part confirmation, including PatternInstance and batches. destructive-only skips these dialogs; strict retains them. Supported dryRun, validate=only and changeSet preview/validate calls never ask for operation confirmation. Top-level dryRun/validate do not preview changeSet apply; top-level validate does not preview batches.\n\n" +
                "## Required\n" +
                "- Either `name` (single object) **or** `targets` (array) — never both.\n" +
                "- `mode`: `full` (replace whole part) or `patch` (Replace/Insert_After/Append over a context anchor).\n" +
                "- Sending `patch` or `operation` without `mode` implies `mode=patch`; combining them with `mode=full` is a `usage_error`. A full write without `content` is rejected with `ContentRequired` (`content=\"\"` clears the part on purpose).\n" +
                "- `contentPath` (mode=full, in place of `content`) is the fully qualified absolute path of a UTF-8 file whose text replaces the part, for text too large for a command line (a 290 KB Design System style source does not fit in one). The file is read as it is - line endings and a final newline stay, a UTF-8 byte order mark is dropped - up to 1 MiB (the routed command carries the text twice, and a shared-host Worker takes one 4 MiB frame); for a larger part use `genexus_io action=import_part` with `inputPath`, which the Worker reads itself. It cannot be combined with `content` (`ContentConflict`) or with `patch`, `operation`, `context`, `ops`, `targets`, `parts` or `changeSet`, nor sit inside a `targets[]`/`parts[]`/`changeSet` item (`ContentPathNotAWholePartWrite`). A bad file is refused with `ContentPathInvalid` (also for a named pipe, a device or anything else that is not a regular file; those are never opened), `ContentPathNotAbsolute`, `ContentPathNotFound` (also for a directory), `ContentPathUnreadable`, `ContentPathTooLarge`, `ContentPathEmpty` (clear a part on purpose with `content=\"\"`) or `ContentPathNotUtf8`, and every refusal says no write was attempted. With an `idempotencyKey`, the file's SHA-256 is part of the request: the same key over a rewritten file is an `IdempotencyConflict`, as it is for a different inline `content`.\n" +
                "- `mode: 'ops'` applies semantic operations; for modular objects pass `module` to select the Transaction module.\n" +
                "- `dryRun: true` first for either mode. A preview is synchronous, never calls Save, and never starts a lifecycle action.\n" +
                "- `patch={find,replace}` is the abbreviated textual replace form; it is also the only form that accepts the two opt-in protections below. Combining either protection with `operation`, `mode=ops`, `targets[]`, `parts[]`, `Insert_After` or `Append` is rejected before anything is normalized (`ScopeUnsupportedPatchForm` / `IndentationUnsupportedPatchForm`) — a protection is never silently ignored.\n\n" +
                "## Opt-in patch protections\n" +
                "- `patch.scope={start,end}` bounds where `find` may match. The editable region is the complete lines between the anchors (after `start`'s last line, before `end`'s first line; to EOF when `end` is omitted) and the anchors themselves are never edited. Each anchor must be a unique complete line of the part — only CRLF/LF are normalized, so a tab/space difference is still a miss. Codes: `ScopeStartRequired`, `ScopeAnchorNotFound`, `ScopeAnchorAmbiguous`, `ScopeAnchorNotComparable`. Use it when a similar block repeats elsewhere in the part (e.g. one branch per database).\n" +
                "- `patch.indentation={mode:'validate'}` compares the replacement's base indentation against the matched line's before persisting (tabs and spaces are distinct; nothing is reformatted, `replace` is inserted literally). A match starting mid-content or mid-indent, or a blank first line in `replace`, is `IndentationNotComparable`; a differing base indent is `IndentationMismatch` and nothing is written. With `replaceAll=true` every match is validated.\n" +
                "- Both protections report line evidence (1-based, exclusive end): `result.scope.editableStartLine`/`editableEndLineExclusive`/`scopeEndsAtEof`/`matchStartLine`, and `result.indentation.sites[].expectedPrefix`/`preservedPrefix`/`receivedPrefix`. A `dryRun` reports the verdict without failing so it can be reviewed first.\n\n" +
                "## Output\n" +
                "- Returns `post_state.diff` (unified diff) by default.\n" +
                "- `verbose: true` adds slices with ±15 lines of context.\n" +
                "- `return_post_state: false` opts out of the post-state block to save tokens.\n" +
                "- `validationMode: 'native'` (opt-in): after a successful save, gx-engine parses the saved Procedure `Source` within a 2 s budget and adds `nativeDiagnostics` = `{status: ok|errors|unavailable, scope: 'syntax', reason?, errors?: [{line, column, message}]}`. Syntax only (the engine parser covers a GeneXus subset and stops at its first error), so `ok` is not a build result; use `validationMode: 'specify'` for the SDK Specify pass. Other object types, a missing engine, a timeout or an engine refusal give `unavailable` with a reason and never fail or delay the edit beyond the budget.\n" +
                "- `async: true` returns immediately with one `operationId` / `job_id`; the same ID is used by Worker busy telemetry and lifecycle status/result/cancel. Cancellation terminalizes the operation and recycles a blocked non-preemptible Worker.\n" +
                "- Successful writes omit full persisted `source`/`content` by default; `return_post_state` only controls `post_state`. Pass `includePersistedText: true` to restore full text. Otherwise use `genexus_read` when the complete part is needed. Oversized `post_state.diff` is capped at 40 lines with `diffTruncated: true`. Full Source receipts retain `postSaveVerification.versionToken`, `persisted`, and `implicitLifecycleActions`; after timeout/cancellation, a fresh `genexus_read` still gates another write.\n\n" +
                "## Patch persistence verification\n" +
                "Full Source and Rules use the same public-read representation after save. Full Source supports requireObjectSave. sdkSaveCompleted/saved describe physical save independently of persistedStateKnown and postSaveVerification.matches; inspect mutation.diff for bounded expected/read lines and lineEndings, moduleQualification or contentMismatch. Never retry automatically. Without requireObjectSave (the default), edits to logical source parts (Source/Events/Code) persist via standard SDK object-level save (object_save_only_fast_path) and confirm the write via post-save re-read. This default path is safe for pure source changes across all supported versions (including U15), but because a full object save can execute SDK/pattern event handlers on objects with active patterns, agents modifying pattern-managed objects outside audited bundles should inspect sibling parts or pattern instances when side-effect isolation must be verified. For `part=Events`, `requireObjectSave: true` requests the complete-save contract. Dry runs check the patch match and the isolation preflight only: they return `patchMatch`, `isolationEligible`, `validationExecuted: false`, `semanticValidation: {performed: false}`, `saveExecuted: false` and `persistabilityVerified: false`, so a clean preview does not prove the save will succeed; the SDK validates the Events source (unknown functions, syntax) inside the part save. A preview keeps `status: ok` / `code: Applied` because only the textual simulation succeeded; read `canApply` (can this exact request be applied), `applyBlockers[]` (every independent reason it cannot, each with code, layer, message and remediation: missing pins, an unaudited SDK bundle, a missing `baseVersion`, no match) and `previewSummary`, and note `writeAttempted: false`. A preview never has follow-up actions: there is nothing to build, preview or undo. A failed isolated save returns `ObjectSaveIncomplete` with `savePhase` (the stage it stopped at: `part-save` for the Events source validation, `object-save`, `pre-commit-verification`, `commit`, ...), `diagnostics` (the SDK's errors: `code` such as `src0294`, `message`, `object`, `part`, `rawLine` as the SDK reports it (it can be negative for Pattern-generated source), `column`), `sdkMessages`, `sourceValidationErrors`, `exceptionType` and `innerMessages`; a bare SDK `Erro` is replaced by the SDK's own message and kept in `originalError`, and rollback evidence stays in `transactionRolledBack` and `rollbackVerified`. Another process saving a different object does not fail the save when the SDK stamp proves it happened outside the save's transaction: those objects are listed in `concurrentChanges`. Any other change to another object fails the save with `reasonCode: OtherObjectsChangedDuringSave`, `writeVerifiedForTarget` and `unexpectedChangedObjectDetails`. A refusal before the commit rolls the transaction back; when the rollback undid the other object's change the final fields omit `unexpectedChangedObjectDetails` and the object that caused the refusal stays named in `preCommitUnexpectedChangedObjects` and `preCommitUnexpectedChangedObjectDetails`, with the window used before the commit in `preCommitSaveWindow` and the changes another process made outside it in `preCommitConcurrentChanges` (at most 10 are described; `preCommitConcurrentChangeCount` is the full count and `preCommitConcurrentChangesTruncated` marks more). The target's stamp read inside the transaction is `freshStampAtPreCommit` (with `freshStampAtPreCommitKind`), or `freshStampError` when that read failed. A reading that is neither the save's stamp nor the stamp the target carried before the save, and a failed reading, make the pre-commit window unavailable with `preCommitSaveWindow.reason` `PreCommitStampRepresentationMismatch` or `PreCommitStampNotRead`; a rollback keeps that reason in `saveWindow`. `saveWindow` says whether the window was calibrated (its `reason` otherwise) and carries the stamps it was made from (`anchorStampUtc`, `writeStartUtc`, `objectSavedUtc`); when the window is not calibrated, an other-object change is reported as not classified, never as outside its window. Saves require both profile-owned KB/version pins, an audited SDK bundle, unchanged sibling parts, and fresh in-transaction concurrency checks. There is no override. The pins do not substitute for the bundle audit: another SDK/WorkWithPlus bundle (for example GeneXus 18 U11 or U12) is refused with `SdkBundleNotAudited` even with both pins set, and the refusal lists every independent blocker at once so fixing the pins is not how the bundle limit is first discovered. This mode requires `baseVersion` or its alias `expectedVersion` for a non-dry-run write; conflicting aliases return `VersionAliasesConflict` before dispatch. Failed preflight returns requiredPins, effectivePins (the state of each pin variable, the KB path only as an identity hash and the pinned version by name), profileRevision (the Gateway configuration file) and phase with saved=false/persisted=false, plus `reasonCode` and `blockers[]` (code, layer, message, remediation, sanitized evidence). If only part of that contract is confirmed, the response is `ObjectSaveIncomplete`, includes `partPersisted`, `objectSaved`, `metadataStampPersisted`, `metadataUpdated`, `revisionBefore`, `revisionAfter`, and sibling-part evidence, and warns against a blind retry; rollback is never implicit. When `verifyMode` is omitted the default depends on the part: `Structure` is verified as `semantic`, `WebForm`/`Layout` as `semantic` (XML layout equivalence, so the SDK's canonical forms such as a Conditions/`ControlWhere` stored as a token list still verify), and text parts (Source/Rules/Events/Conditions/...) as `normalized`; pass a value only to override. A WebForm/Layout write (full, patch or dry run) that leaves a control's `PATTERN_ELEMENT_CUSTOM_PROPERTIES` and `WebUserControlProperties` holding different `ControlWhere` expressions, after changing either, is refused with `ControlConditionCarriersDiverge` before anything is saved; `divergences[]` names the control and both values. The custom-properties bag is canonical (it is what the IDE's Conditions and `genexus_properties` read): set both to the same expression or drop the `WebUserControlProperties` entry. `normalized` tolerates EOL, encoding marker, trailing-whitespace, and repeated-blank-line rendering by the SDK; full `exact` compares text verbatim including EOL; patch `exact` retains logical CRLF/LF equivalence; `semantic` also tolerates harmless SDK casing/spacing changes and, on `Structure`, the attribute description the SDK derives from the attribute name. An explicit `normalized`/`exact` on `Structure` that fails only on that description reports `error.mismatchKind: 'sdk-generated-description'`. In `mode=patch`, `sdkSaveCompleted` reports the physical SDK save while `saved` is the fail-closed claim that stays `false` until the fresh re-read confirms the content; a `WriteNotPersisted` receipt sets `mismatchKind` to `normalization` (same content under normalized/semantic canonicalization: re-read or verify with a tolerant `verifyMode`) or `content` (re-read and compare; never retry blindly). Comment-only Replace writes require `baseVersion`, are verified against the requested comment, report active old-statement presence, and return `CommentOnlyWriteNotPersisted` if the SDK re-read diverges. A mismatch is never reported as Applied. Rollback requires `rollbackOnFailure: true` and a valid snapshot. Full Source returns `AtomicRollbackUnavailable` without a restore write until atomic conditional restore is supported; it never overwrites a newer edit through best-effort rollback. Pass the prior read's `versionToken` as `baseVersion` to reject concurrent edits. No Specify, Generate, Build, Rebuild, compilation, reorganization, execution, or tests are invoked by a patch write.\n\n" +
                "## A WebForm the SDK trims, and refusals that name their cause\n" +
                "With `mode=full` and the default strict verification, a WebForm write with a child node or an attribute outside the SDK's schema (for example a `<condition>` child of a grid) commits the layout the SDK kept and then fails verification: `saved` and `persisted` report that commit, `persistedVerified: false` says the object does not hold what was requested, and `verifyDiff` names what was dropped (`rejectedAttributes` and/or `rejectedChildren`, next to `persistedChildren` and `requestedChildren`; the child lists are capped at 20, with a `...Total` beside a list that was cut). `mode=patch` and `validate: 'best-effort'` build their receipts elsewhere and are not covered by this explanation. A refusal by the SDK validator (`WebFormValidationFailed`) lists what it rejected in `validationDiagnostics` (`code` when the SDK gives one, `message`, `source`, `positions`); the terse error keeps the first 20 and `verbose_errors=true` returns all. A write of the `Conditions` part that the SDK refuses with a bare `Erro` carries a hint: each condition ends with `;`, and the lines that do not are the likely cause. What binds that part to a grid is not verified by these tools.\n\n" +
                "## Disambiguation\n" +
                "If `name` matches multiple objects, the error includes `suggestion` and `availableTypes`. Pass `type=<ObjectType>` or use `parentPath` to disambiguate.\n\n" +
                "## Examples (source code)\n" +
                "- `{ name: 'InvoiceProc', part: 'Source', mode: 'patch', operation: 'Replace', context: '<old block>', content: '<new block>', dryRun: true }`\n" +
                "- `{ name: 'OrderTrn', part: 'Rules', mode: 'full', content: '<rules text>' }`\n\n" +
                "## Editing pattern parts (PatternInstance / PatternVirtual)\n" +
                "Any installed pattern's instance can be edited (WorkWithPlus, K2BTools `K2BEntityServices<Trn>`, ...). Name the instance object, or its parent: a parent resolves to its WorkWithPlus instance when it has one (historical behaviour), otherwise to its single pattern instance; a parent with several non-WorkWithPlus instances returns `PatternInstanceAmbiguous` with `candidates`. Editing a non-WorkWithPlus instance does **not** report whether the generated objects were regenerated - the result carries `derivedObjectRegeneration` with the recorded evidence and its provenance instead of a verdict, because the write path does not measure it. Measured separately, a standard WorkWith instance save on GX18 U10 regenerated the derived objects; on GX18 U15 and GX17 U4 + K2BTools 13.1 headless saves persisted without updating derived panels. If your objects did not follow, apply the pattern in the GeneXus IDE. The WorkWithPlus-specific notes below (apply-on-save, projection, typed actions) apply only to WorkWithPlus.\n\n" +
                "Pattern XML is the IDE's structural model — containers, controls, actions, grids, orders, filters all live there. `PatternVirtual` continues to support structural full/patch edits through the SDK. Raw `PatternInstance` XML edits accept property changes on existing elements plus narrow leaf-level structure: one leaf element (`textBlock`, `attribute`, `variable`, `userAction`, `image`, `userControl`, `actionGroup`, `errorViewer`, `data`) added per container, several leaf removals in one edit, a leaf moved between containers, siblings reordered by identity inside a `table`/`actionGroup`/`tabs`/`tab` (every sibling needs a `name`, `controlName`, `attribute` or `variable`; an unnamed group `<table>` may use a unique `title`), and a `<prompt>` added to or removed from an `<attribute>`. Identity attributes, defaults, templates and `childrenOrderedList` are rejected as `PatternMetadataChangeUnsupported`; container-valued or nested additions, a second addition in the same container, and a reorder next to a sibling without identity are rejected as `PatternStructureChangeUnsupported`. Use the typed WorkWithPlus actions or SDK pattern operations for anything else. A `PatternInstance` write ends with an independent read of the saved instance (`persistenceState`, `versionToken`). `validate=best-effort` skips only the early comparison with the request, not that read: a saved instance that differs from the request returns `status: partial` with `PatternVerificationMismatch` instead of `WriteApplied`. A WorkWithPlus edit is verified together with its parent WebForm before its commit whatever `validate` says.\n\n" +
                "### Element kinds (XML node → IDE control)\n" +
                "- `<textBlock controlName=\"...\" caption=\"...\" themeClass=\"BigTitle|LinkText|...\" format=\"HTML\" />`\n" +
                "- `<errorViewer defaultThemeClass=\"ErrorViewer\" />`\n" +
                "- `<attribute attribute=\"<guid>-<FieldName>\" themeClass=\"Attribute\" isRequired=\"True\" NoAccept=\"True\" />`\n" +
                "- `<attribute ...><prompt prompt=\"<guid>-<Trn>\"><parameters><parameter name=\"TrnMode.Insert\" /></parameters></prompt></attribute>` — the DVelop Combo insert prompt. Raw `PatternInstance` XML (`genexus_edit` / `genexus_io import_part`) may add, replace or remove this one `<prompt>` child of an existing `<attribute>`, including its `<parameter>` list; the preview reports it as an `Insert`/`Update`/`Remove` of `prompt`. No `genexus_wwp` action exists for it.\n" +
                "- Attribute names are checked against the pattern specification: an XML attribute the specification does not declare is discarded by the SDK on save, so the preview and the write refuse it (`PatternAttributeNotInSdkSpecification`, naming the declared attribute it most resembles) instead of saving and failing the verification. The DVelop combo properties are `controlInputDPParameters`, `controlLoadDynamically` and `conditionDynAtts` (`genexus_wwp action=set_combo_properties` writes them with a verified rollback).\n" +
                "- `<gridAttribute>` / `<filterAttribute>` / `<descriptionAttribute>`\n" +
                "- `<standardAction name=\"Trn_Enter|Trn_Cancel|Trn_Delete|Insert|Update|Delete|Export|...\" caption=\"...\" buttonClass=\"btn ButtonGreen\" />` — only these registered names; **the SDK rejects unknown standardAction names**.\n" +
                "- `<userAction name=\"AnyName\" caption=\"...\" buttonClass=\"btn ButtonBlue\" confirm=\"False\" />` — use this for custom buttons like Duplicate, Audit, Export, etc.\n" +
                "- `<table name=\"...\" isGroup=\"True\" title=\"Section title\" groupThemeClass=\"GroupTela|GroupTelaResp|GroupFiltro\">...</table>` — groups (named sections).\n" +
                "- `<order name=\"...\"><attribute attribute=\"<guid>-Field\" /></order>` inside `<orders>` (Selection view).\n" +
                "- `<rule Name=\"...\" Rule=\"<SDK rule text>\" />` inside `<rules>`.\n" +
                "- `<eventBlock BlockName=\"...\" />` inside `<events>`.\n\n" +
                "### Transaction vs Selection views (XPath split)\n" +
                "- Transaction (form view, `/instance/transaction/...`): TableMain → TableContent (attributes) → TableActions (Trn_Enter/Cancel/Delete buttons).\n" +
                "- Selection (list view, `/instance/level/selection/...`): TableSearch (filters) → `<orders>` → TableGridHeader → `<grid>` (gridAttributes).\n" +
                "- Edit one without touching the other.\n\n" +
                "### Theme classes\n" +
                "Run `genexus_list_objects --typeFilter ThemeClass --nameFilter <Button|TextBlock|Title|...>` to discover the actual class names in this KB (they vary per design system). Common patterns: `themeClass=\"BigTitle\"`, `themeClass=\"LinkText\"`, `groupThemeClass=\"GroupTelaResp\"`, `cellThemeClass=\"TableTitleCell\"`. Buttons use `buttonClass=\"btn <ColorClass>\"` (e.g. `btn ButtonGreen`, `btn ButtonRed`).\n\n" +
                "### \"Apply this pattern on save\" override\n" +
                "When that checkbox is on (the default), WorkWithPlus recomputes some attributes after every save — notably `title` on top-level groups. Toggle it via `genexus_properties --action set --name WorkWithPlus<Object> --propertyName SDPlus_Editor_Apply_On_Save --value False` to keep hard overrides.\n\n" +
                // Issue #352: both examples below were structural raw-XML edits
                // (insert a userAction, wrap attributes in a group) presented as
                // supported, while the preflight two paragraphs above says the same
                // route rejects structure changes. They now name the published typed
                // action for WorkWithPlus, and the one raw-XML example is a supported
                // property change.
                "### Pattern examples\n" +
                "- Change an existing property: `{ name: 'WorkWithPlusAcao', part: 'PatternInstance', mode: 'patch', operation: 'Replace', context: '<existing line>', content: '<same line with one supported property value changed>', dryRun: true }`\n" +
                "- Add a custom button (structural): use `genexus_wwp { action: 'add_user_action', name: 'WorkWithPlusAcao', containerName: 'TableActions', actionName: 'Auditar', caption: 'Auditar' }`. Raw `PatternInstance` XML also accepts a single leaf `<userAction name=\"...\" caption=\"...\" />` added to an existing container; a second node in the same container, or a node that brings children, is rejected as `PatternStructureChangeUnsupported`.\n" +
                "- Wrap attributes in a styled group (structural): no `genexus_wwp` action exists for inserting a `<table isGroup=\"True\">` group, and raw `PatternInstance` edits reject it. Do it in the GeneXus IDE.\n" +
                "- Add a Selection ordering: no typed MCP action currently exposes Selection ordering, and raw PatternInstance edits cannot modify it — `childrenOrderedList` is SDK-owned metadata that raw edits reject as `PatternMetadataChangeUnsupported`. Configure Selection orders in the GeneXus IDE.\n" +
                "- Saving a `PatternInstance` reports `derivedObjectRegeneration` rather than a verdict: the write path does not measure whether the generated objects followed, and the recorded evidence varies by environment (GX18 U10 regenerated, while on GX18 U15 and GX17 U4 headless saves persist without updating derived panels). If they did not follow, apply the pattern in the GeneXus IDE.\n",

            ["genexus_analyze"] =
                "# genexus_analyze\n\n" +
                "Semantic analysis across one or more objects.\n\n" +
                "## Modes\n" +
                "- `context` (alias `deep_context`) — 360° task context in one call.\n" +
                "- `impact` — callers, callees, blast radius, risk level, affected entry points.\n" +
                "- `linter` — static analysis; pass `fix: true` only when the automatic fix should be applied to the KB.\n" +
                "- `code_metrics` — KB-wide source metrics; `top` limits the returned results (default 25).\n" +
                "- `dependencies` — typed dependency graph.\n" +
                "- `complexity` — line/cyclomatic counts.\n" +
                "- `naming` — naming-convention audit.\n" +
                "- `summary` — LLM-oriented summary of the object.\n" +
                "- `theme_classes` — the KB's theme classes, so you can pick one by name instead of guessing. Returns `name` + `objectGuid`, sorted, with `truncated` marking a cut; `limit` caps the result (default 200).\n" +
                "- `explain` - legacy compatibility route; returns a typed NotImplemented envelope instead of inventing an explanation.\n" +
                "- `callers` - per-call-site detail for every recorded caller of `target`, with line text and surrounding context.\n\n" +
                "## When to use what\n" +
                "- Raw source: `genexus_read`.\n" +
                "- Single-object metadata: `genexus_inspect`.\n" +
                "- Cross-object reasoning: `genexus_analyze`.\n\n" +
                "## Notes\n" +
                "- `impact` waits up to 30s for the index to be ready unless `waitForIndex: false`; set `waitTimeoutMs` to override that wait bound.\n" +
                "- Returns `callersTruncated: true` and `_meta.partial` when the graph is incomplete.\n" +
                "- `callers` is budgeted: `maxCallers` (default 50) and `maxSourceBytes` (default 4194304) bound one page. When a page stops early, `scan.nextCursor` is the resume offset - send it back as `cursor` (an integer for this mode) and the scan continues where it left off. A caller whose source alone exceeds `maxSourceBytes` is listed in `scan.skippedCallers` with a reason rather than silently dropped, so a skipped caller is never confused with one that has no call sites. A page always makes progress: it either advances `nextCursor` or reports `scan.complete: true`. A partial scan never reports a verified zero.\n" +
                "- `theme_classes` returns `objectGuid`, which is the class KB object's GUID and is **not** the value a layout `class` attribute takes — a measured layout class attribute (`<guid>-<suffix>`) matched none of the KB's class GUIDs. There is no `class=<name>` shorthand, and authoring a layout class stays on the layout-document path. A wrong class value silently loses styling. `controlTypesAvailable` is false because the index does not carry it. A KB whose index has no ThemeClass objects answers `ThemeClassesUnavailable` with a reason rather than a partial list.\n\n" +
                "## Examples\n" +
                "- `{ mode: 'impact', target: 'InvoiceProc' }`\n" +
                "- `{ mode: 'summary', target: 'OrderTrn' }`\n",

            ["genexus_variable"] =
                "# genexus_variable\n\n" +
                "Add, delete, or modify variables in an object's Variables part.\n\n" +
                "## Required\n" +
                "- `action` — `add`, `delete`, or `modify`\n" +
                "- `name` — object that owns the variable\n" +
                "- `varName` — variable name, including `&` when that is how the KB stores it\n" +
                "- `typeName` or `newTypeName` — type for `add`; replacement type for `modify` (`dataType` is also accepted as a legacy alias). Optional on `modify` when `description` is passed.\n\n" +
                "## Optional\n" +
                "- `basedOn` — domain name for compatible typed variables (`Attribute:<name>` also binds an attribute)\n" +
                "- `basedOnAttribute` — attribute name (or `Attribute:<name>`) binding the variable by native SDK identity, preserving picture/semantics (e.g. `9999999999` vs `ZZZZZZZZZ9`)\n" +
                "- `typeName: 'Attribute:<name>'` — same attribute binding via the type slot; `variables[]` items accept `basedOn`/`basedOnAttribute` too\n" +
                "- `dimensions: 1|2` plus `dimensionSizes: [size]` or `[rows, columns]` declares a fixed-size vector/matrix; the SDK persists the native ATT dimension properties. `collection=true` and dimensions are mutually exclusive.\n" +
                "- `description` — `modify` only: new variable Description (empty string clears it). Without a type the variable keeps its current type and only the description changes; `modify` with neither a type nor `description` returns `MissingParameter`.\n" +
                "- `async: true` returns immediately with `operationId` / `job_id`; poll `genexus_lifecycle action=status|result target=op:<id>` for completion.\n\n" +
                "## Notes\n" +
                "- GAM / WWP+ framework-managed variables are protected and return a refusal instead of mutating them.\n" +
                "- `modify` preserves the variable name and description while changing the type atomically.\n" +
                "- `modify` refuses to silently drop an `Attribute:` binding (`AttributeBindingWouldBeLost`); pass `basedOnAttribute` to preserve or retarget it.\n" +
                "- Untyped `add` inherits a same-named attribute *with its binding*; reads (`genexus_read part=Variables`, `genexus_inspect include=[\"variables\"]`) surface `basedOn`/`basedOnAttribute` and `dimensions`/`dimensionSizes` for fixed-size arrays.\n\n" +
                "## Examples\n" +
                "- `{ action: 'add', name: 'InvoiceProc', varName: '&Total', typeName: 'Numeric(10.2)' }`\n" +
                "- `{ action: 'modify', name: 'InvoiceProc', varName: '&State', newTypeName: 'Character(20)', async: true }`\n" +
                "- `{ action: 'modify', name: 'InvoiceProc', varName: '&State', description: 'Customer state' }`\n" +
                "- `{ action: 'delete', name: 'InvoiceProc', varName: '&ScratchFlag' }`\n",

            ["genexus_read"] =
                "# genexus_read\n\n" +
                "Read source or metadata parts of one or more GeneXus objects.\n\n" +
                "## Required\n" +
                "- Either `name` (single) **or** `targets` (array). Never both.\n" +
                "- `objectName` is accepted as an alias of `name`; `name` wins when both are present. A call that supplies no object identity at all (`name`/`objectName`/`targets`/`guid`/`entityKey`/`path`) is rejected as a `usage_error` and performs no lookup.\n" +
                "- `parts`: array of part names. Common: `Source`, `Variables`, `Rules`, `Events`, `Structure`, `Layout`. Omitting `parts` returns the canonical default set for the object type.\n\n" +
                "## Data Selectors\n" +
                "- Use `type: 'DataSelector'` with `parameters`, `conditions`, `orders`, `definedBy`, `baseTransaction`, `baseTable`, or `structure`. The SDK order and complete expressions are preserved.\n" +
                "- `projection` and resolved `joins` are not exposed by the GeneXus 18 U16 public SDK. Requests return a technical reason in `unsupportedParts`, never a misleading empty value.\n" +
                "- Base table and Transaction are returned only when attribute coverage resolves them unambiguously. Declared indexes may be listed, but this read never runs Specify to claim which index is used.\n\n" +
                "- `structure.expressionKind: 'semanticProjection'` means the complete view was composed from typed SDK elements; U16's raw structure `ToString()` is not returned because it leaks internal collection type names.\n\n" +
                "## File objects\n" +
                "- For `type: 'File'`, `parts.WikiBlob` holds the property XML only (FileName, IsDefault...), not the stored content. The read carries `_meta.blobContentHint` and `_meta.suggested_next` pointing at `genexus_io action=read_blob`; use `outputPath` for large files, since inline output is capped.\n\n" +
                "## Pagination\n" +
                "- `offset` and `limit` apply to the **source** part for large objects.\n" +
                "- `_meta.partial: true` and `_meta.nextOffset` signal more content available.\n\n" +
                "## External edits and refresh (issue #439)\n" +
                "- Ordinary reads may reuse Gateway (30-minute absolute TTL), ObjectReader (60 seconds), or ObjectService (GXMCP_READ_CACHE_TTL_SEC) responses. MCP writes invalidate caches; an external IDE Save is not guaranteed to send a notification. A GUID alone is not a refresh.\n" +
                "- Use `refresh: true` after an IDE Save to bypass response caches, invalidate/evict the SDK object, and resolve an independent instance of the same identity. Unsupported refresh returns `FreshReadUnavailable`, never cached success. Supports single/full/multi-part and batch reads. No KB close/reopen is needed.\n" +
                "- `readFreshness.origin` identifies `sdk-object-state`, `worker-object-service-cache`, `worker-object-reader-cache`, or `sdk-refresh`. `readFreshness.textSource` says which copy of the text came back: `in-memory-buffer` (the SDK object this Worker holds, which can carry text assigned but not saved yet), `persisted-model` (reloaded from the KB by `refresh=true`), or, on a cache hit, the textSource of the read it replays (`unknown` when none was recorded). `observedAtUtc` and `ageMs` report age since the Worker observation, not the age of persisted KB state. On Gateway replay, `ageMs` includes both Worker and Gateway age; `_meta.cacheSource`, `cacheAgeMs`, and `readFreshnessAgeMs` expose the Gateway layer and combined age (`cacheOutcome: hit`). `sdkCacheRefreshConfirmed` is true only after independent SDK reload. Ordinary reads do not confirm external changes. Refresh is not an atomic snapshot against concurrent IDE saves, and cannot observe unsaved IDE buffers.\n\n" +
                "## Conditional reads (issue #357)\n" +
                "- A single-part read (one object, one `part`, one `offset`/`limit` window) returns a `contentToken`. Echo it back as `ifUnchangedSince` on the next read of the same object/part/window.\n" +
                "- Unchanged: the response is `notModified: true` with `identity`, `versionToken` and `conditional.reason: 'matched'`, and **no `source`**. The `versionToken` stays usable as a write's `baseVersion` because the revision that gated the suppression has not advanced.\n" +
                "- Changed, or the token no longer applies: the full body returns, with a fresh `contentToken` and `conditional.reason` naming the failed check (`revisionAdvanced`, `objectReplaced`, `partChanged`, `paginationChanged`, `kbChanged`, `modelChanged`, `workerRestarted`, `revisionUnknown`, `tokenMalformed`, `authoritativeReadRequired`).\n" +
                "- `ifUnchangedSince` is rejected with `ConditionalReadUnsupportedForm` on `targets[]`, `parts[]` and full-object reads — those have no single representation to bind. Omitting it preserves the unconditional behavior exactly.\n" +
                "- Freshness is an SDK object revision stamp observed before the body is read, not a TTL and not a cache hit. A missed signal degrades to a full read; it never returns `notModified`. An outstanding post-write recovery fence forces an authoritative read (`authoritativeReadRequired`).\n" +
                "- This is a transfer/context saving, not a verification shortcut: it is never a substitute for the mandatory post-write or post-timeout re-read, which always returns a body. A fence-covered read forces refresh=true. A complete page clears a fence only with confirmed SDK-refresh provenance; an in-memory or replayed page cannot replace a failed recovery certificate. Native routing observes this requirement and retains Engine.Fallback=sdk|error.\n\n" +
                "## Examples\n" +
                "- `{ name: 'InvoiceProc', parts: ['Source', 'Variables'] }`\n" +
                "- `{ name: 'OrderTrn', parts: ['Rules'], offset: 0, limit: 200 }`\n" +
                "- `{ name: 'OrderFilter', type: 'DataSelector', parts: ['parameters', 'conditions', 'orders', 'definedBy', 'baseTable'] }`\n" +
                "- `{ targets: [{ name: 'A' }, { name: 'B' }], parts: ['Source'] }`\n" +
                "- `{ name: 'OrderTrn', part: 'Source', limit: 0, ifUnchangedSince: '<contentToken>' }`\n",

            ["genexus_apply_pattern"] =
                "# genexus_apply_pattern\n\n" +
                "Apply a GeneXus pattern to a KBObject — equivalent to the IDE's `Right-click → Apply Pattern` menu. " +
                "Registered patterns are discovered from the installation's `Packages\\Patterns\\*\\*.Pattern` manifests (for example `WorkWithPlus`, alias `WWP`, or K2BTools `K2BEntityServices`); an unknown key returns `availablePatterns`. `pattern` is required for apply/diagnose (`MissingPatternKey`); only `reapply` can infer it from the existing instance, and that route is refused for non-WorkWithPlus patterns. " +
                "WorkWithPlus keeps its dedicated route below. Other patterns use the generic pattern-engine route: the manifest's `ParentObjects` gate the target type, `reapply=true` takes the pattern from the existing instance (a different `pattern` is `PatternMismatch`, several instances without `pattern` are `PatternInstanceAmbiguous`), and a route that is not supported returns `PatternRouteUnsupported` (`mode=diagnose` reports it as a critical `routeUnsupported` finding). First apply generates the instance and its objects; headless reapply of a non-WorkWithPlus pattern does not regenerate its objects, so it returns `PatternRouteUnsupported` - apply the pattern in the GeneXus IDE to regenerate. " +
                "Existing instances of any pattern are read and edited with `genexus_read` / `genexus_edit part=PatternInstance`.\n\n" +
                "## When to use this — and when NOT to\n" +
                "**Use this** any time the user asks for a WorkWithPlus / Work With Plus / WWP screen on a new or existing object. " +
                "`apply_pattern` is the *only* path that creates a real `PatternInstance` — once that exists, `genexus_edit part=PatternInstance` can shape columns, actions, filters, orders, grids, themes, etc.\n\n" +
                "**Do NOT** try to recreate a WWP screen by editing `WebForm` / `Layout` directly. The HTML generator will compile fine, but the result is a hand-built page that lacks WWP's grid/filter/action infrastructure. " +
                "If a target object already has `PatternInstance`, edit *that* part instead of `WebForm` — see `EditingWebFormUnderPattern` warning surfaced by `genexus_edit`.\n\n" +
                "## Two real target shapes — both work\n\n" +
                "### A) Transaction target — generates the WW family\n" +
                "Classic CRUD-around-an-entity flow. The engine emits:\n\n" +
                "- `WorkWithPlus<Trn>` — pattern host (edit `PatternInstance` here to shape the screen)\n" +
                "- `WW<Trn>` — Selection WebPanel (list view)\n" +
                "- `View<Trn>` — detail WebPanel\n" +
                "- `ExportWW<Trn>` / `ExportReportWW<Trn>` — export procedures\n\n" +
                "```jsonc\n" +
                "{ \"name\": \"Invoice\", \"pattern\": \"WorkWithPlus\" }\n" +
                "// Generates: WorkWithPlusInvoice + WWInvoice + ViewInvoice + ExportWWInvoice + ExportReportWWInvoice\n" +
                "```\n\n" +
                "### B) WebPanel, WebComponent or SDPanel target — in-place attach + auto-project (SOTA path)\n" +
                "For custom WWP screens that aren't pure CRUD (queries, dashboards, hybrid lists and reusable components). The MCP attaches a `WorkWithPlus<ObjectName>` host bound to the original object via the SDK's `PatternInstancePackageInterface.CreatePatternInstanceWithTemplate`, then immediately runs `IPatternBuildProcess.UpdateParentObject` so its WebForm reflects the pattern projection. The original object keeps its type and name.\n\n" +
                "Required: `settings.template` matching a `WorkWithPlus for Web Template` object in your KB. Common names: `MatIsoTemplate`, `TransactionResp2`, `PopoverEmpty`, `TransactionPopUp`. The MCP auto-discovers one if you omit, but explicit is better.\n\n" +
                "The name is matched against `WorkWithPlus for Web Template` objects only (a folder with the same name, as the standard `Selection`/`Transaction`/`View`/`Prompt` templates have, does not count) and is never replaced: an unregistered name is refused with `PatternTemplateNotFound` before anything changes. Without it the MCP uses `Empty` when the KB registers it, otherwise the first non-Popover template, and `result.templateSource` says which. A Transaction does not take `settings.template` (`PatternTemplateUnsupported`), an existing instance keeps its template (`PatternTemplateChangeUnsupported`), and after the attach the template is confirmed by a fresh read (`PatternTemplateNotPersisted` otherwise).\n\n" +
                "```jsonc\n" +
                "{ \"name\": \"InvoiceQueryPanel\",\n" +
                "  \"pattern\": \"WorkWithPlus\",\n" +
                "  \"settings\": { \"template\": \"MatIsoTemplate\" } }\n" +
                "// → status: Success, directAttach: true, template: \"MatIsoTemplate\"\n" +
                "// → patternHost: \"WorkWithPlusInvoiceQueryPanel\" (host with editable PatternInstance)\n" +
                "// → InvoiceQueryPanel.WebForm now contains the template-derived layout\n" +
                "```\n\n" +
                "**Auto-project on edit:** subsequent `genexus_edit name=WorkWithPlus<X> part=PatternInstance` calls automatically run UpdateParentObject too — every PatternInstance edit lands on the parent object's WebForm in the same call. The response's `projection.status` field reports the outcome.\n\n" +
                "**Fail-closed:** the engine's `ApplyPattern` is a no-op on these target types, so this is the only route. Every stage of it can fail, and the response names which one: `failureStage` is one of `wwpAssembly`, `packageInterface`, `createOverload`, `template`, `projection`, `hostConflict`, `validateAndSave`, `attachVerification`, `environment`, and `failureCode` is a stable code for it. A stage that creates the host and then fails (`validateAndSave`, `projection`, `attachVerification`) removes the host again and reports `removedOrphanHost` — a host that is never projected renders but never reaches the server, so it must not be left behind. `hostConflict` means a `WorkWithPlus<X>` already existed that this call did not create; it is reported, not adopted. Run `mode: \"diagnose\"` first: it runs the identical preflight and returns `status: \"blocked\"` with a `critical` finding per blocking stage instead of `All pre-apply checks passed`. When the WorkWithPlus package explains a `validateAndSave` rejection, its own messages are in the error message and in `result.packageErrors`; a KB whose WorkWithPlus Design System was never imported must run the IDE's Design System Wizard once (WorkWithPlus > for Web > Design System Wizard) — no template fixes that.\n\n" +
                "## Typed PatternInstance actions\n" +
                "Use `mode: 'actions'` for structural WWP edits. `action: 'add_user_action'` inserts a form-level UserAction directly under `containerName` (normally `TableActions`) and derives the event as `Do<actionName>`. Example: `{ name: 'WorkWithPlusImpressaoConfiguracao', pattern: 'WorkWithPlus', mode: 'actions', action: 'add_user_action', containerName: 'TableActions', actionName: 'BaixarConfiguracao', caption: 'Baixar Configuração', dryRun: true }`. The typed path persists and re-reads the PatternInstance when `dryRun` is false, verifies the projected state, attempts rollback when `rollbackOnFailure` is true, and never runs Specify, Generate, Build, Rebuild, compilation, publication, execution, or tests.\n\n" +
                "## Response\n" +
                "- `{ status: \"Success\", wasFirstApply: true|false, generatedObjects: [...] }` on the happy path.\n" +
                "- `{ status: \"pattern_unavailable\", message: ... }` if `Artech.Packages.Patterns.dll` / license is missing — the call is **non-fatal**, treat as \"feature unavailable on this install\" and surface the message.\n" +
                "- `{ status: \"Error\", error: ... }` on SDK exceptions.\n\n" +
                "## validate=true\n" +
                "With `validate=true` the apply also builds the generated host and reports that build in `validation`. `validation.status` is `ok` only when the build ends `Succeeded` with no errors. A build that ends `Failed`, `Cancelled`, `Error` or `ReorgRequired` is `failed`: `validation.buildStatus` names the end state, and `validation.reorgRequired` is true when a reorganization stopped it. A build that is still `Queued` or `Running` is awaited. A build the Worker does not accept (no task id) is `error`; a build that reports no end state, or does not finish within 180 seconds, is `timeout`; `skipped` means the response names no host to build. Any status other than `ok` and `skipped` marks the apply response as an error.\n\n" +
                "## Re-apply\n" +
                "Pass `reapply: true` to re-run over an existing WorkWithPlus instance. On any other pattern the route is refused with `PatternRouteUnsupported`, because headless reapply does not regenerate its derived objects - read and edit the instance with `genexus_read` / `genexus_edit part=PatternInstance` instead, or apply the pattern in the GeneXus IDE to regenerate. If no instance exists at all, it falls back to first-time apply automatically.\n\n" +
                "## Settings\n" +
                "The `settings` JObject is **best-effort-projected** onto the SDK's `ApplySettings` instance on re-apply (case-insensitive property match, recursive on nested objects). Mismatched keys are silently dropped and logged — they don't fail the call.\n\n" +
                "Caveats: (a) projection only fires on `reapply: true`; first-time apply uses the SDK's void overload which has no settings slot. (b) the canonical names of `ApplySettings` properties are pattern-internal; if your projection doesn't take effect, fall back to shaping the result via `genexus_edit part=PatternInstance` after apply.\n",

            ["genexus_create"] =
                "# genexus_create\n\n" +
                "Create a new empty GeneXus object in the active KB (`action: object`, the default). The action may be omitted when the payload contains `name` + `type`/`objectType`; source/rules/variables/parms infer `object_atomic`. The tool covers every KBObject the IDE can create — both objects with a typed wrapper (Transaction, Procedure, WebPanel, SDT, DataProvider, DataSelector, Domain, Attribute, Table, Index, ExternalObject, Theme, Image, Menu, Menubar, Stencil, UserControl, WorkPanel, Report, API, URLRewrite, MiniApp, SuperApp, DesignSystem, ColorPalette, OfflineDatabase, DataView, Group, Language) and Guid-only types (SDPanel, Dashboard, Query, QueryDashboard, WorkflowDiagram, ConversationalFlows, TestSuite, ThemeClass, ThemeColor, ThemeTransformation, DesignSystemClass, WorkWithDevices, WorkWithWeb, WikiPageKBObject, TranslationMessage, DataStoreCategory, GeneratorCategory, DeploymentUnitCategory).\n\n" +
                "Aliases accepted: `StructuredDataType`→SDT, `BusinessProcessDiagram`/`BPD`→WorkflowDiagram, `PanelForSD`→SDPanel.\n\n" +
                "## Not created here: WorkWithPlus templates\n" +
                "A `type` that names a WorkWithPlus template (`WorkWithPlus for Web Template`, or `WorkWithPlusforWebTemplate`, in any case and with any white space) is refused before anything is resolved or saved, in every mode: `action=object` answers `UnsupportedObjectType`, and `object_atomic` answers `AtomicCreateValidationFailed` with the same hint on its `type` error. That covers `mode=create`, `mode=update` and `mode=auto`, so an existing template cannot be updated through `object_atomic` either. Templates are created and edited in the GeneXus IDE (WorkWithPlus Settings Editor); apply one to an object with `genexus_apply_pattern`.\n\n" +
                "After an object Save returns, `saved` and `sdkSaveCompleted` describe SDK completion. `persistedVerified` is true only when a cache-invalidated reload by identity found the object. When verification is unavailable, `durable:false`, `persistedStateKnown:false`, `verification` and `warnings` explicitly report the uncertainty; false here does not prove the write was lost or rolled back. `object_atomic` does not independently verify every field of the complete definition, so it reports that same uncertainty even when folder placement was verified. Inspect the requested parts with `genexus_read refresh=true, limit=0` before another edit. An ordinary in-memory read or a version token alone is not persistence evidence. No flush/commit API or implicit retry is introduced.\n\n" +
                "## Placement in a Module or Folder\n" +
                "`folder`, `module` and `parentPath` place the new object (`action=object` and `action=object_atomic`). Each takes a name, a path (`Root Module/<Module>/<Folder>`, the `Root Module` prefix is optional) or the container's GUID; the last segment of a path is the container, so `Root Module/Stock/Returns` is the Folder `Returns` inside the Module `Stock`. The destination is resolved before anything is created, by the resolver `genexus_properties action=move` uses, and `dryRun` resolves it too. It is refused with nothing created when it does not exist (`DestinationNotFound`: `placement.failedSegment`, `resolvedPrefix` and `availableChildren[]` say where the path stopped), matches several containers (`DestinationAmbiguous`: `placement.candidates[]` with path and guid), is a Module where a Folder was asked for (`DestinationKindMismatch`), or is malformed or contradicts another placement argument (`DestinationInvalid`).\n" +
                "- `object_atomic` gives the new object its parent before its first save, then a fresh read (SDK caches invalidated, resolved by GUID, never the Gateway idempotency cache) must find it in the requested container. If the SDK left it elsewhere it is moved with the `genexus_properties action=move` pipeline; if that fails too, or the fresh read is unavailable, the object is deleted again and a fresh lookup confirms it is gone. The call then returns `AtomicCreatePlacementFailed` with `reasonCode` (`PlacementSdkRefused`, `PlacementNotPersisted`, `PlacementVerificationFailed`), `placement.attempt` (what each fresh read saw and what the move answered) and `compensation` (`rolledBack` is true only when the absence was confirmed). Success carries `identity` (`guid`, `entityKey`, `path`, `parentPath`, `parentGuid`) read back from the SDK and `placement` (`resolved`, `path`, `strategy`: `atCreation` or `move`, `verified`, `freshRead`). An object that already exists is updated where it is: `folder`/`module`/`parentPath` naming another place is refused with `ObjectExistsElsewhere` (move it with `genexus_properties action=move`), and another object with the same name and type in the destination's module is refused with `DestinationNameConflict`, and a destination inside an imported module with `DestinationReadOnly`.\n" +
                "- `object` creates in the Root Module and then moves (version-checked, verified); if the move fails the object stays in the Root Module and `placement.moved` is false, with the move's own error under `placement.detail`. The result then also carries `placementApplied: false` and a `warnings` entry that says where the object really is, and, when the name is a Folder given as `module` (or a Module given as `folder`), names the parameter to use.\n" +
                "Neither action specifies, generates, builds, reorganizes, runs or tests anything on its own (`implicitOperations: []`); `object_atomic` runs the Specify pass only when `validate=true` is passed.\n\n" +
                "## Defaults that get seeded\n" +
                "- `Transaction` — gets a default `<Name>Id : Numeric(4) [Key]` attribute so the SDK accepts the empty save; pass `firstItem`/`firstItemType` to choose the initial key.\n" +
                "- `SDT` — gets a default `Item1 : VARCHAR(40)` item; pass `firstItem`/`firstItemType` (e.g. `Numeric(7)`) to choose it. `_meta.seeded` reports the type and the size the SDK actually kept.\n" +
                "- `Procedure` / `DataProvider` — empty source with a `// Procedure: <Name>` header.\n" +
                "- `Domain` — defaults to `Character(20)` when no `dataType` is supplied.\n" +
                "- `DesignSystem` — created with its parts empty (Documentation, Source, Styles, Tokens).\n" +
                "- `MasterPage` — a WebPanel with `WEB_COMP=Master` and a form holding a `ContentHolder`, given to the object together and saved once: the SDK refuses a Master Page without the place holder, so `WEB_COMP=Master` cannot be set on a plain WebPanel first, and a form with the place holder written first leaves a plain WebPanel that the SDK does not accept. A fresh read confirms it before the answer; one that is proved not to be a Master Page is deleted again (`MasterPageNotPersisted`), and one that cannot be read back is kept, with its persistence unverified. `folder`/`module` place it as for any other type; add controls afterwards with `genexus_edit part=WebForm` and keep the `ContentHolder`. `object_atomic` does not create a Master Page (`UnsupportedObjectType`); it updates an existing one.\n" +
                "- `Attribute` — the SDK default is `Numeric(4)` unless `dataType`/`basedOn` is passed (see below).\n\n" +
                "When the response carries `_meta.seeded`, the caller knows what's already there and can decide whether to overwrite (`genexus_edit part=Structure mode=full`).\n\n" +
                "## Attribute (new)\n" +
                "Pass `dataType` (optionally with an inline size, e.g. `Numeric(12,2)`) plus `length`/`decimals` overrides, or `basedOn=<existingDomain>`. The write is fail-closed: a type that cannot be applied returns `CreateMetadataNotApplied` (unknown Domain: `DomainNotFound`) and nothing is saved, because an Attribute's Type cannot be changed through the MCP afterwards. " +
                "`dryRun` previews the same `dataType`/`length`/`decimals`/`basedOn`; the real response's `_meta.attribute` echoes `requested`, `applied` and `persistedVerified` from a post-save re-read (`CreateMetadataNotPersisted` when the KB kept something else).\n\n" +
                "## Image (new)\n" +
                "The SDK refuses to save an Image without an image, so pass `imagePath` (absolute path of a local PNG/JPG/GIF/SVG…, or a `.zip` of density variants; the file is embedded in the KB) or `imageUrl` (external http(s) image). Without either the create is refused with `ImageSourceRequired` (bad path/URL: `ImageSourceInvalid`), in `dryRun` too, and nothing is saved. " +
                "Example: `{ type: \"Image\", name: \"ImgLogo\", imagePath: \"C:\\\\images\\\\logo.png\" }`. Reference it from a layout/WebForm by name once created.\n\n" +
                "## Domain (new)\n" +
                "Pass either a primitive shape (`dataType` + `length`/`decimals`/`signed`) or `basedOn=<existingDomain>`. For an **enumerated domain**, add `enumValues=[{name,value}...]`.\n" +
                "- The `value` for a Character/VarChar domain must be a quoted literal — e.g. `\"\\\"A\\\"\"` (string `\"A\"`). For Numeric, pass the literal number as a string (`\"1\"`).\n" +
                "- Response `_meta` echoes back `dataType`, `length`, `enumValues` (and `enumError`/`typeError` if any step failed best-effort).\n" +
                "- Replace attributes by the new domain via `genexus_edit name=<Attr> part=Structure` setting `DomainBasedOn=<DomainName>`, then `genexus_delete_object` for the now-redundant attributes.\n\n" +
                "Example — exactly the Edgar `UserStatus` case:\n" +
                "```json\n" +
                "{\n  \"type\": \"Domain\",\n  \"name\": \"UserStatus\",\n  \"dataType\": \"Character\",\n  \"length\": 10,\n  \"enumValues\": [\n    {\"name\":\"Active\",   \"value\":\"\\\"A\\\"\", \"description\":\"Cuenta Normal\"},\n    {\"name\":\"Inactive\", \"value\":\"\\\"I\\\"\", \"description\":\"Cuenta inactiva\"},\n    {\"name\":\"Blocked\",  \"value\":\"\\\"B\\\"\", \"description\":\"Bloqueada por exceso de intentos\"}\n  ]\n}\n```\n\n" +
                "## WebPanel / SDPanel hint\n" +
                "An empty WebPanel is just a blank page — it has **no WorkWithPlus pattern** by default. " +
                "If the goal is a WWP-style screen (list with filters, actions, grid), the next call should be `genexus_apply_pattern name=<X> pattern=WorkWithPlus`, then shape via `genexus_edit part=PatternInstance`. " +
                "The response surfaces this in `_meta.patternHint` so the agent doesn't drift into editing `WebForm` by hand.\n\n" +
                "For popup-style WebPanels with structured inputs/buttons, prefer `genexus_create_popup` — it emits a fully-wired popup in one call.\n\n" +
                "## More examples\n" +
                "- `{ type: \"Transaction\", name: \"Invoice\" }`\n" +
                "- `{ type: \"WebPanel\", name: \"InvoiceList\" }` — then call `genexus_apply_pattern` if WWP is wanted.\n" +
                "- `{ type: \"Procedure\", name: \"BillingCalc\" }`\n" +
                "- `{ type: \"Domain\", name: \"Email\", dataType: \"VarChar\", length: 100 }`\n" +
                "- `{ type: \"Domain\", name: \"Age\", basedOn: \"PositiveInt\" }`\n" +
                "- `{ type: \"WorkflowDiagram\", name: \"ApprovalFlow\" }`\n" +
                "- `{ type: \"Dashboard\", name: \"SalesKpis\" }`\n",

            ["genexus_edit_and_build"] =
                "# genexus_edit_and_build\n\n" +
                "Edit an object and rebuild its callers in one call.\n\n" +
                "## Required\n" +
                "- `name` — object to edit\n" +
                "- `part` — which part (e.g., `Source`, `Rules`)\n" +
                "- `content` — full text or unified diff\n\n" +
                "## Optional\n" +
                "- `mode` — `patch` (default) or `full`\n" +
                "- `type` — disambiguates when name matches multiple objects\n" +
                "- `dryRun` — preview without persisting (default `false`)\n" +
                "- `buildIncludeCallees` — `none` | `direct` (default) | `transitive`; the edit and rebuild use the same selected worker/context.\n" +
                "- `buildPlanCap` — max build-plan size (default 200)\n\n" +
                "## Response\n" +
                "Returns a composite envelope with three blocks. The edit is committed before caller rebuild is queued, so a queue failure is partial/uncertain and must not cause the edit to be replayed:\n" +
                "- `edit` — the diff from genexus_edit\n" +
                "- `impact` — output of genexus_analyze mode=impact (callers, risk, etc.)\n" +
                "- `build` — `{ taskId|TaskId, status: 'Accepted'|'Running', pollTarget }` for async caller rebuild, or `{ status: 'Skipped' }` when no callers\n\n" +
                "Poll the worker build via its returned `taskId`/`pollTarget`; do not assume it is a gateway `op:<id>` job.\n\n" +
                "## Errors\n" +
                "If `name` matches multiple objects, the edit phase aborts and the envelope returns `status=Error` with an `alternatives` array — retry with one of the (`name`, `type`) pairs.\n\n" +
                "## Example\n" +
                "`{ name: 'InvoiceProc', part: 'Source', mode: 'patch', content: '<diff>', buildIncludeCallees: 'direct' }`\n",

            ["genexus_db"] =
                "# genexus_db\n\n" +
                "Umbrella tool for datastore/index/DDL/sample-data actions. This entry covers the static index-advisor actions (`optimize_analyze|optimize_suggest|optimize_report`) — walks every Procedure / WebPanel / DataProvider Source + Events part, regex-parses `For each` blocks, derives (Transaction × where-signature × sort) access patterns, then surfaces concrete optimization opportunities. It also exposes typed Transaction-record reads and guarded writes.\n\n" +
                "## Actions\n" +
                "- `optimize_analyze [target=<Tx>]` — KB-wide pattern scan. Returns `{transactions:[{name, accessPatterns:[{whereSignature, callerCount, sortAttributes, samples:[...]}]}]}` sorted by callerCount desc. `target` is an optional filter.\n" +
                "- `optimize_suggest target=<Tx>` — for one Transaction, proposes covering indexes for the top where-signatures that are NOT covered by an existing index. Returns `{existingIndexes:[...], suggestedIndexes:[{columns, rationale, coveredQueries, estimatedBenefit, confidence, ddl}], redundantIndexes:[{name, reason}]}`. DDL is paste-ready (`CREATE INDEX IX_Tx_A_B ON Tx (A, B);`).\n" +
                "- `optimize_report [format=markdown|json]` — top-10 unindexed hot paths across the whole KB ranked by callerCount. `format=markdown` adds a paste-ready table under `report`.\n\n" +
                "- `records_query` — read typed rows from the Transaction's root table using equality-only `where`, optional root-attribute `fields`, a bounded `limit` (1–1000), and `timeoutSeconds` (1–60). `dataStoreAlias` may select a SQL Server connection alias declared in the active MCP profile; the response includes masked connection metadata, `elapsedMs`, `rowCount`, `rows`, and a configuration health confirmation without credentials.\n" +
                "- `records_insert` / `records_update` — validate typed values and return a complete preview by default. Persistence requires `dryRun=false` plus the matching single-use v2 preview token from the same operation; snapshots and verification use a serializable database transaction.\n\n" +
                "## Record safety boundary\n" +
                "These actions execute parameterized SQL against the existing physical table resolved from SDK metadata. They do not run GeneXus business rules, BC events, Specify, Generate, Build, Reorg, or application triggers beyond what the database itself enforces. A commit timeout is indeterminate: do not repeat the write blindly.\n\n" +
                "## Where-signature canonicalisation\n" +
                "Two queries `Where AluCod = &c` and `Where AluCod = 1` collapse to the same signature `AluCod`. Literals and variables (&...) are stripped; only attribute references survive. Order is alphabetical so `{A,B}` and `{B,A}` collide.\n\n" +
                "## Confidence\n" +
                "Each finding carries `confidence: high|medium|low`. `low` means the For each lacked a Transaction name or a Where clause and the parse fell back to heuristic — treat those as leads, not actions.\n\n" +
                "## Index coverage\n" +
                "A multi-column index `(A, B, C)` covers any where-signature that is a strict prefix — `{A}` and `{A, B}` are covered, `{B}` is not. The advisor never suggests indexes that already exist as a prefix.\n\n" +
                "## Examples\n" +
                "- `{ action: 'optimize_analyze' }` — every transaction with at least one For each in the KB.\n" +
                "- `{ action: 'optimize_suggest', target: 'Aluno' }` — covering DDL for the hottest Where signatures on `Aluno`.\n" +
                "- `{ action: 'optimize_report', format: 'markdown' }` — paste into a code review.\n",

            ["genexus_structure"] =
                "# genexus_structure\n\n" +
                "Read or write the structure/data-model of GeneXus objects.\n\n" +
                "## Actions\n" +
                "- `get_visual` — returns logical hierarchy of Transaction levels/attributes or SDT structure. Use `type` (e.g. `Transaction`) to disambiguate name collisions.\n" +
                "- `update_visual` — replace a Transaction structure, or update an SDT with `payload.mode=replace|add`. For SDTs, `expectedVersion` is required, replace previews all omitted-member removals and requires `allowRemoval=true` to apply them, while add preserves existing SDK items. Saves are re-read and verified; failures trigger rollback from the matching native revision. A Transaction attribute item carries `showInDefaultForms` (boolean: the row's \"Show in Default Forms\"); `get_visual` reports it and `update_visual` changes it only when it differs.\n" +
                "- `move_attribute` — reorder an attribute within a Transaction level using `before`, `after`, or `position`. Nested levels supported via `levelPath`.\n" +
                "- `remove_attribute` — remove an attribute from a Transaction level by name.\n" +
                "- `get_indexes` / `create_index` / `drop_index` — inspect and manage indexes on physical tables or transactions.\n" +
                "- `set_attribute` — modify global attribute metadata (Domain, Formula, Description). Note: does not alter Transaction level composition; use update_visual/move_attribute/remove_attribute for that.\n" +
                "- `set_level` — update Transaction level properties such as descriptionAttribute.\n" +
                "- `set_domain` — define or alter a Domain, including enumValues.\n" +
                "- `get_logic` — extract rules and events summary for a Transaction.\n" +
                "- `update_group` — manage subtype group members and relationships.\n" +
                "- `check_subtypes` — validate subtype consistency and detect circular or misconfigured subtype relations.\n" +
                "- `get_item_property` — read one typed property of one SDT member (leaf item or sub-level) without touching the structure. `itemPath` is the member names from the SDT root down (`[\"debug\"]`, `[\"Items\",\"Id\"]`); `property` is the SDK typed name (`JsonNullSerialization`), the IDE name (`Json Null Serialization`) or the bag key (`idJsonInclude`). It returns the effective `value` (the default is resolved by the SDK, so `isDefault` says whether it was ever set), the stored `rawValue`, the allowed values of an enumeration, `writable` and the `versionToken`. Without `property` it lists every property of the member.\n" +
                "- `set_item_property` — change one property of one SDT member and nothing else. `value` of an enumeration is the typed member (`Empty`, `JsonNull`, `NoProperty`), the IDE name (`JSON null`) or the stored id (`idJsonEmpty`); booleans and numbers go as text. Structural properties (name, type, domain, length, decimals, collection flags) are refused: change them with `update_visual`.\n\n" +
                "## Concurrency & Safety\n" +
                "`set_attribute`, `set_level`, `set_domain`, and `update_group` do not support safe previews: `dryRun: true` returns `StructureDryRunUnsupported` without dispatching a write. Read current state before intentionally applying these actions.\n" +
                "`update_visual` supports `dryRun: true`, `baseVersion` / `expectedVersion` optimistic locking, and `rollbackOnFailure: true`. Other actions have action-specific safety contracts; do not assume preview, locking, or rollback support.\n" +
                "`set_item_property` supports `dryRun: true` (the preview lists exactly one change and writes nothing), requires `expectedVersion` (the `versionToken` of `get_item_property` or `get_visual`; a stale token returns `VersionConflict` before any change, also inside the SDK transaction), keeps every other member, every other property and every other object part (verified by a snapshot comparison), saves inside one SDK transaction, re-reads the object through a fresh SDK instance and, when anything differs from the request, restores the previous value and reports `rollback` (`transaction-verified`, `verified` or `unverified`). A value that already holds returns `SdtItemPropertyUnchanged` without saving. It never runs Specify, Generate, Build, Rebuild, compilation, reorganization, execution or tests (`implicitLifecycleActions` is always empty), so it does not show whether a serialization property changes the generated REST output: that needs a build in a test environment.\n",

            ["genexus_layout"] =
                "# genexus_layout\n\n" +
                "Inspect and modify WebForm and layout control trees.\n\n" +
                "## Actions\n" +
                "- `get_tree` — dump hierarchical control tree for a WebPanel or Transaction WebForm.\n" +
                "- `find_controls` — search controls by name, caption, or query string.\n" +
                "- `list_controls` — list all controls with type and key attributes.\n" +
                "- `set_property` — set single property on a layout control (Caption, Visible, Enabled, Class).\n" +
                "  On a Procedure report control, `Font` takes the get_tree form (`[Font: Name=Arial, Size=12, Units=3, Style=Bold, ...]`) or `Arial, 12pt` / `Arial, 12pt, style=Bold`; the family must be installed. Unspecified size, style and units are preserved. Requested style must be confirmed by the SDK read-back.\n" +
                "- `set_properties` — batch property updates via `changes: [{control, propertyName, value}]`.\n" +
                "- `inspect_surface` — analyze layout structure, grid bindings, and responsive layout rows.\n" +
                "- `get_preview` — get visual representation or HTML mockup preview.\n" +
                "- `scan_mutators` — inspect potential mutations and event-binding risks.\n" +
                "- `add_printblock` / `rename_printblock` / `delete_printblock` — manage Procedure printblocks. They also edit the Procedure Source (add inserts `print <name>` before `print printblock2`/Footer or at the end; rename rewrites the print command; delete removes it); the response reports it as `result.sourceChanged` plus `result.sourceChange` (`line`, `removedLines`, `addedLines`). `add_printblock` accepts `appendPrintToSource=false` to leave Source untouched. Each call confirms the change by re-reading the object with the SDK cache invalidated. When that read completes and does not show the change, the call is refused with `status=error` and `error.code` = `AddPrintBlockVerificationFailed`, `RenamePrintBlockVerificationFailed` or `DeletePrintBlockVerificationFailed`; `message`, `hint` and `nextSteps` describe the refusal, and the error envelope does not carry `saved`, `persistedVerified` or any retry/reconciliation field. If the first read fails, the read error is returned instead; a read error during a retry stops the retries and the refusal follows. `add_printblock` and `rename_printblock` retry for about 10 s and then attempt a best-effort Source repair before refusing; the repair may modify the Procedure Source even when the call is refused, and it is not re-read. `delete_printblock` re-reads once and does not retry. The refusal does not say whether its read was fresh: it may come from a cached object, so it does not prove what the store holds. Printblock names are compared case-insensitively, so a case-only rename can match the old name. After a refusal, re-read the layout and the Source before deciding to retry or reconcile; do not attempt a second write automatically. On success, `saved=true`, and `persistedVerified` is `true` only when the cache-invalidated reload found the change, or `null` (with `verification` saying why) when that reload was unavailable, which is not a confirmation.\n" +
                "- `add_report_control` / `move_report_control` / `remove_report_control` - typed report-band controls with geometry, relative placement, optimistic `baseVersion` (required, including dryRun), dry-run diff and independent reread. Report verification failures (including `set_property`) do not attempt a second write: atomic ownership-proven restore is unavailable. Inspect `recoveryEvidence` and `rollbackUnavailableReason`, read fresh state and make an explicit recovery decision before retrying. `get_tree` includes geometry, authoritative font style/units, and the `versionToken`.\n" +
                "- `design_system` - inspect applied design system tokens and styling.\n",

            ["genexus_versioning"] =
                "# genexus_versioning\n\n" +
                "KB version history, git integration, and rollback umbrella.\n\n" +
                "## Actions\n" +
                "- `history_list` — list SDK versions plus KB-scoped edit snapshots; legacy shared `.history` files are visible but marked non-restorable. Omit `part` to list SDK revisions; passing it lists snapshots of that part.\n" +
                "- `history_get` — retrieve the content of a native SDK revision `versionId` (from `history_list` without `part`) for the requested part, base64-encoded in `source`. `representation` says what it is: `source` (textual part), `variables` (same declaration text as `genexus_read`), `visual-xml` (WebForm/Layout editable XML), `part-xml` (the SDK's serialized XML of any other stored part) or `sdt-structure-json`. `part=SDTStructure` returns the typed structure of an SDT revision. Pattern projection parts the SDK does not store are refused with `VersionPartNotExtractable`.\n" +
                "- `history_diff` — read-only unified diff of one part between native revision `versionId` and `toVersionId` (omit `toVersionId` to compare with the current object). Both sides use the same representation as `history_get`; serialized XML is re-indented before diffing (`normalization: xml-indented`), and on WebForm/Layout XML the GUID `id` attributes the SDK regenerates on every read are masked (`guid-ids-masked`, count in `maskedGuidIds`), so only authored changes show. Returns `from`/`to` revision metadata, `identical` and `diff`; `context` sets unchanged lines per hunk (default 3). Never writes or restores.\n" +
                "- `history_save` — explicitly snapshot the current part under the active KB's isolated snapshot root.\n" +
                "- `history_restore` — restore a prior KB-scoped snapshot or explicit SDK `versionId`. For `part=SDTStructure`, supply `versionId`, `expectedVersion` from `get_visual`, and preview with `dryRun=true`; the native revision is copied and verified after save. Pass `discard: true` for IDE 'Discard changes' parity. Legacy shared snapshots are never selected automatically.\n" +
                "- `undo` — revert the last N edits performed via MCP.\n" +
                "- `time_travel` — recover object bytes from past git commits (`at: '<sha/ISO>'`).\n" +
                "- `blame` — git blame annotations for object parts or files.\n" +
                "- `diff` — compute textual diff between versions or arbitrary text chunks (`mode: textVsText|currentVsText`).\n" +
                "- `diff_generated` — diff generated code against last build or git HEAD.\n" +
                "\n" +
                "## Long reads (async)\n" +
                "A version-store read can outlast the client's synchronous window - a single `history_get` has been measured in minutes of SDK time. Add `async: true` to `history_get`, `history_list`, `history_diff`, `diff`, `diff_generated` or `blame` and the reply is an accepted envelope `{ status: 'running', operationId, job_id, pollTarget: 'op:<id>', estimated_seconds }` returned BEFORE the read starts. The read keeps running when this turn ends, and its envelope is stored: fetch it with `genexus_lifecycle(action='status'|'result', target='op:<id>')` (`wait_seconds`, or `wait_until_done: true` for one blocking call), or stop it with `action='cancel'`. Use it for any read you expect to be slow; it changes nothing about the answer, only when you get the handle. The mutating actions (`history_save`, `history_restore`, `undo`, `time_travel`) never take this path.\n" +
                "\n" +
                "## Reading an operation whose wait expired\n" +
                "`timedOut`, `status` and result availability are three independent signals, reported separately on purpose. `timedOut: true` says the Gateway stopped waiting - it does NOT say the operation failed. `status` is the worker's own outcome once the record is terminal, and `resultAvailable` states whether a payload is stored to read. A terminal record carrying `timedOut: true` with `resultAvailable: true` holds the worker's real result: read it with `action='result'` instead of re-running the call. While a timed-out record is still `Running`, a write may already have persisted - re-read the target with `genexus_read` before issuing another one.\n",

            ["genexus_io"] =
                "# genexus_io\n\n" +
                "Asset management, file I/O, and part exchange umbrella.\n\n" +
                "## Actions\n" +
                "- `asset_find` — search files in KB or target directories matching a glob `pattern`.\n" +
                "- `asset_read` — read asset file content (text or binary bytes up to `maxBytes`).\n" +
                "- `asset_write` — write or update asset files using `contentBase64`.\n" +
                "- `read_blob` — read the real bytes of a `WikiFileKBObject`/`WikiBlobPart`; returns Base64 inline or exports atomically to `outputPath` with byte count and SHA-256. `overwrite=true` replaces an existing file; false returns `FileAlreadyExists`. A post-promotion verification failure returns `BlobVerificationFailed` with reconciliation metadata.\n" +
                "- `export_part` — export a single object part (e.g. Source, Rules) to an external file.\n" +
                "- `import_part` — import object part content from a file.\n" +
                "- `export_kb_to_text` — export selected objects, or the full indexed KB, into deterministic `.gxtext` files plus a manifest.\n" +
                "- `import_text_to_kb` — import that manifest; use `dryRun: true` to validate without creating or saving objects.\n" +
                "- `validate_kb_text_files` — validate manifest files and, when the target exists, exercise the SDK import preflight.\n" +
                "- `list_text_files` / `validate_text_in_memory` — inspect an SDK text tree under `src/`/`ref/` without opening a KB; XML is parsed safely and object headers, duplicates, manifest paths and hashes are reported.\n" +
                "- Set `format: native` on export/import/validate to use the MCP's SDK-backed `src/`/`ref/` tree. `part: all` (or `parts: [...]`) serializes the authored textual parts into one sectioned `.gx` document; `mode: newAndModified|newOnly` avoids rewriting unchanged files using the indexed SDK version token; it does not load any GX4A DLL. Native export can emit `module.toml` with `includeModuleMetadata`, copy matching official `.opc` packages with `includeModulePackages`, and emit official SDK Transaction root-table structures under `#tables` with `includeTableProjections`; `indentString` is opt-in so the default preserves source bytes.\n" +
                "- With `format: native`, a `WorkWithPlus for Web Template` is written with its properties, not with parts: its file has the layout of the official text (the header `WorkWithPlusforWebTemplate <Name>`, then a `#Properties` section with one quoted value per property, in the official order), with tabs for indentation and LF line endings where the official export writes CRLF. A named template is exported like any other object. An object type other than the template that lists no part answers `ObjectHasNoTextParts` for `part: Source` and for `part: all` alike. The hint names `genexus_properties action=get` (read) and `action=set` (change). With any named target, including a module or folder whose children include it, such an object is an error and the reply is `partial`, and the other targets still export. Without named targets (KB-wide, or narrowed only by `type`, `module` or `pathPrefix`) it is counted in `noTextParts` and the reply stays `ok`. Files of deleted objects are removed only by a complete export. In the object list, `status: skipped` also marks such an object (`code: ObjectHasNoTextParts`); the summary `skipped` counts the files an incremental export left unchanged and the objects passed by `skip`. Each object's `code` and `hint` are fields of its entry in `objects[]`, and `message` is plain text.\n" +
                "- With `format: native`, a WorkWithPlus template file of a tree is skipped by `import_text_to_kb` with `WwpTemplateNotImported`: it is counted in `templatesNotImported`, it is not a failure, it does not stop the batch even with `stopOnError`, and nothing is written for it. A template named in `targets` is an error with `WwpTemplateImportRefused`. Change a template with `genexus_properties`.\n" +
                "- With `format: native`, one object per `Type:Name` is written. The index keeps one object per `Type:Name`, so a second object with the same type and name, in another module or folder, is found only by its GUID or EntityKey. When both are chosen, the one the request chose (named, or picked by a filter) is written, and a homonym that came only as a dependency (`includeDependencies`) gives way to it; between two of the same kind, the first by path is written. The other answers `HomonymInSameTree`: an error, with the reply `partial`, and that object is not written. Export it into a separate root (`outputPath`). A table projection does not compete for the name.\n" +
                "- A target the index does not hold is looked up in the SDK by GUID, EntityKey or name, as `genexus_read` does. A name selects an object, and so does a GUID or an EntityKey (`guid:id`, `guid-id` or `EntityKey(guid, id)`) in the native export only: `delete_kb_objects` and the standard export select by name. The GUID or EntityKey of a folder or module selects nothing. An object found in the SDK is exported without its dependencies, even with `includeDependencies`. The import selects by name only, so a GUID or EntityKey target imports nothing. An entry the KB no longer matches answers `IndexEntryStale`: run `genexus_lifecycle action=index`, then export again.\n" +
                "- File-system parity options are available on batch actions: `listOnly` returns the plan without SDK/file writes, `skip` resumes a deterministic batch, `stopOnError` leaves an explicit remainder, `includeChildren` (on by default) expands module/folder trees, so a folder or module name also selects the object of that name and every object under a folder or module with that name (narrow with `module` or `pathPrefix`); a name qualified by its module (`Module.Folder` or `Outer.Inner`) takes only the objects under that folder or module, `ignore` excludes selectors/files (a GUID or EntityKey works there on every path, since it only removes entries; a folder or module GUID or EntityKey excludes nothing, so narrow by folder or module with `pathPrefix` or `module`), `forceSave` forwards import persistence to the official writer, and multi-part native imports roll back prior part writes by default.\n" +
                "- `text_mirror_start` — start a watermark-backed incremental mirror.\n" +
                "- `text_mirror_stop` — stop the mirror idempotently.\n" +
                "- `text_mirror_status` — inspect pending changes, batches, watermark, and errors.\n" +
                "- `text_mirror_catchup` — reconcile queued changes or the full indexed KB.\n" +
                "- `text_mirror_set_references` — enable/disable reference export. Watcher callbacks only enqueue identities; SDK reads happen on the Worker's owning STA.\n" +
                "- `delete_kb_objects` — delete selected objects in a batch; requires `confirm: true`, and supports `dryRun: true`. A name written `Module.Name`, or `Module.Folder` for the objects under a folder, selects only the objects of that module or folder; a bare name selects by name, as before. The index keeps one object per `Type:Name`, so with two homonyms in different modules the batch sees only the one the index holds: a name qualified by the other module answers `NoObjectsMatched` and deletes nothing, and a bare name reaches only the held one. The other homonym is deleted with `genexus_delete_object` and its qualified name (`Module.Name`). An object of the root module has no module: delete it with `genexus_delete_object` by its GUID, or by its bare name when that name is unique. A batch object is refused with `ObjectModuleMismatch` and nothing is deleted when its `Module.Name` resolves to another module, or when the object found has another GUID than the one chosen; the message says which of the two it is. An `ignore` entry spares the objects its last segment names, even when it is written with a folder or an outdated module.\n" +
                "- `export_unified` — export complete object envelope as a portable JSON file.\n" +
                "- `screenshot_publish` — publish screenshot PNG into `.gx/published-screenshots`.\n" +
                "- `ocr` — optical character recognition on image assets.\n\n" +
                "## Version token and file hash\n" +
                "`export_part` reports what it wrote: `bytes`, `sha256` of those exact bytes (UTF-8, no BOM), `lines`, `lineEnding` (`CRLF`, `LF`, `CR`, `mixed` or `none`), `endsWithNewline`, the part's `versionToken` and `tokenFingerprintMatchesFile`. For a text part (a Procedure `Source`, a Design System `Styles`) the `versionToken` is `<last-update UTC ticks>:<parent>:<SHA-256 of the part text's UTF-8 bytes>`, where the text is exactly what the SDK holds: the MCP normalises neither the line endings nor the final newline (the SDK itself keeps the text of the parts checked on GeneXus 18 U16, Procedure Source and Design System Styles, with LF line endings, so a CRLF file written into one reads back, exports and is fingerprinted as LF). The last segment therefore equals the `sha256` of the exported file (`tokenFingerprintMatchesFile` says whether it does: it is false for a part whose token is built another way, such as an External Object, and for a `WebForm` or `Layout` whose ids are GUIDs: their token ignores the GUID ids the SDK regenerates on every load of a form that was never saved and ends with the fingerprint of the canonical XML, which the receipt then gives as `tokenFingerprint`, with `tokenFingerprintBasis` `canonical-visual-xml`); a hash taken after adding or trimming a final newline will not match it, and `lineEnding` and `endsWithNewline` say what the part really holds. `import_part` is the file-based way to write one part (`inputPath`); a large text that does not fit in a command line can also go through `genexus_edit` with `contentPath`.\n",

            ["genexus_kb_version"] =
                "# genexus_kb_version\n\n" +
                "Manage KB model versions and development branches via the SDK's KBVersionHelper. `changed_objects` is a read-only Design-versus-frozen inventory and never uses SQL/internal tables.\n\n" +
                "## Actions\n" +
                "- `list` — enumerate all versions and branches in the KB version tree.\n" +
                "- `changed_objects` — inventory NEW/CHANGED named objects in the active Design model against a frozen `fromVersion`; omit `fromVersion` to use the latest frozen version. Results are stable, paginated with `offset`/`limit`, include GUID/entity-key identity when available, and select candidates by `KBObject.LastUpdate` before confirming content with `IComparerService.AreEqualInContent` (the SDK Compare/IDE Compare family). The response exposes `baselineSource` and `changeDetection`; it does not reuse the optimistic write token or claim that `genexus_compare` compares Design against frozen. This is not the same as `genexus_list_objects since=`; it is the XPZ/Parte N inventory use case. If the installed SDK cannot expose the frozen model or content comparer, the action returns stable `ChangedObjectsNotSupported` rather than falling back to SQL.\n" +
                "- `freeze` — freeze current version into an immutable baseline (`name`, `description`, `parentVersion`).\n" +
                "- `branch` — create a new parallel branch from a parent version (`name`, `includeEnvironments`).\n" +
                "- `set_active` — switch the active development version/branch (`targetVersion`, `autoUpdate`).\n" +
                "- `revert` — revert working model changes back to a baseline version.\n\n" +
                "## Timestamp semantics\n" +
                "Version results expose `lastUpdate` from `KBVersion.LastUpdate`. `createdAt` is null and `createdAtAvailable=false` when the SDK does not expose a reliable creation timestamp; never interpret `lastUpdate` as creation time.\n",

            ["genexus_doc"] =
                "# genexus_doc\n\n" +
                "Generate structured documentation and visual assets for Knowledge Base objects.\n\n" +
                "## Actions\n" +
                "- `wiki` — generate complete Markdown wiki pages for target objects and modules. Writes documentation files to disk under the durable per-KB artifact directory. The response returns `result.file` and `result.outputDirectory`.\n" +
                "- `visualize` — generate dependency and call graphs (Mermaid / visual format) for target objects. Each response writes a unique HTML file and returns its `result.url` plus `result.outputDirectory`.\n" +
                "- `health` — compile a KB-wide or object-specific health report evaluating code metrics, dead code, and documentation coverage from the active KB's canonical IndexCacheService snapshot.\n\n" +
                "## Operational Notes\n" +
                "Generated files are scoped below `%LOCALAPPDATA%\\GxMcp\\Artifacts\\kb-<identity>` by default, with separate `docs` and `html` directories. Set `Server.ArtifactOutputDirectory` in config.json (or `GXMCP_ARTIFACT_OUTPUT_DIR` for a directly launched Worker) to choose another root; the Worker still adds the per-KB scope. The root is outside the installed Worker directory, so package upgrades do not hide prior artifacts.\n" +
                "`action=wiki` writes documentation files to disk; it is not purely in-memory read-only. Object names are validated as single path components; path separators and traversal are rejected rather than sanitized.\n",

            ["genexus_recipe"] =
                "# genexus_recipe\n\n" +
                "Named playbooks, macro discovery, and repeatable workflow automation.\n\n" +
                "## Actions\n" +
                "- `list` — list all available recipes, built-in playbooks, and crystallized user macros.\n" +
                "- `describe` — display detailed step documentation and prerequisites for a named recipe (`name: 'wwp_on_transaction'`).\n" +
                "- `suggest_macro` — analyze recent session command telemetry to detect repeated multi-step patterns worthy of automation.\n" +
                "- `crystallize` — convert an observed or explicit sequence of tool calls (`steps`) into a named, permanent recipe (`macroName`, `description`).\n",

            ["genexus_refactor"] =
                "# genexus_refactor\n\n" +
                "Automated refactoring operations across Knowledge Base objects.\n\n" +
                "## Actions\n" +
                "- `RenameObject` — rename a KBObject and automatically patch references across all calling objects. Use `type` (e.g. `WebPanel`, `Transaction`) when names are shared.\n" +
                "- `RenameAttribute` — rename an attribute and patch occurrences in structures, rules, and sources.\n" +
                "- `RenameVariable` — rename a variable within a specific object (`objectName`).\n" +
                "- `ExtractProcedure` — extract a highlighted code block (`code`) into a newly created Procedure (`procedureName`), wiring parameters automatically.\n" +
                "- `ExtractSubroutine` — extract code into a local Subroutine (`subroutineName`).\n" +
                "- `WWPSetCondition` — set conditions on WorkWithPlus grid or form controls.\n\n" +
                "Always run with `dryRun: true` first to review affected call sites and projected diffs.\n",

            ["genexus_sdk_probe"] =
                "# genexus_sdk_probe\n\n" +
                "Inspect the installed GeneXus SDK without pretending reflection is authoring support.\n\n" +
                "## Modes\n" +
                "- `surface` (default) writes the diagnostic type/method/property dump to `outputDir` (or the default `docs/sdk-probe/`); this is a file-writing, installation/worker-scoped operation.\n" +
                "- `capabilities` is read-only and returns an in-memory capability matrix with signature-probe status and evidence. A reflected type is not proof that an authoring or persistence path is supported.\n" +
                "This tool does not open/select a KB and does not grant a KB lease. Do not use it to infer KB context or to authorize another KB-bound operation.\n\n" +
                "## Example\n" +
                "- `{ mode: 'capabilities' }`\n",

            ["genexus_connection_recover"] =
                "# genexus_connection_recover\n\n" +
                "Recover unhealthy gateway workers after calls hang, the connection closes, or repeated `WorkerBusy` responses occur.\n\n" +
                "This tool is available in every editing profile, including standard, standard+ui and adaptive. Journal actions belong here, not to genexus_kb. Recovery reconciles unknown outcomes; it does not flush or commit staged edits, and closing/reopening a KB does not by itself clear a journal fence.\n\n" +
                "## Contract\n" +
                "- `action: journal_status` inspects the durable mutation journal without touching a Worker.\n" +
                "- `action: journal_repair` defaults to `dryRun: true`; explicitly set false to atomically merge valid journal/candidate fences and verify the committed file. It never discards pending reads or fixes corrupt/foreign entries by deleting them. Do not combine with force.\n" +
                "- `action: recovery_read_complete` clears one `PostTimeoutReadRequired` fence from a certified SDK read that is never returned, so a part larger than the response budget is no longer stuck. Pass `kb` (the alias the fenced write ran under), `name` (or `guid`/`entityKey`/`path`), `part`, and `type`/`guid`/`operationId` when the fence recorded them; the error's `nextSteps` carry them. The Worker re-reads the part fresh from the SDK and answers `{complete, totalLines, versionToken, hash, fenceCleared, persisted, implicitOperations}` plus the identity it read. It clears only the fence of the same object, part, type and guid, and only when the read is whole (offset 0, every line), the version token and hash describe the same text (for a `WebForm` or `Layout` whose ids are GUIDs that is the canonical XML the token ends with, not the raw bytes, and the Worker's certificate says `sha256Basis` `canonical-visual-xml`), nothing wrote the object while it was read, and a second read right before clearing is identical; a fence re-armed meanwhile, a `baseVersion` that moved, or an unusable journal leave it in place. `dryRun` defaults to true and only inspects: it re-reads and reports `wouldClear`, and never touches the journal. `dryRun: false` rewrites the recovery journal only. It performs no Specify, Generate, Build, Rebuild, reorganization, execution or test and writes no object. A client cannot declare a read complete: the evidence is the Worker's certificate, never an argument; for a fence that recorded no type, guid, entity key or path the Worker reads the object by name alone, whatever `type` the caller passes. When no fence matches, the answer lists same-object fences recorded under another KB alias, part or identity instead of reporting nothing; a fence that was cleared by another route meanwhile answers `already-cleared`, not an error.\n" +
                "- `persisted` in that answer says the journal change is durable. It says nothing about the write that timed out: `timedOutWrite` does, as far as the fence knows - `notApplied` when the part is still at the `baseVersion` that write was made against, `changed` when the part moved (the write landed, or someone else wrote), `unknown` when the write carried no `baseVersion`. Clearing a fence never means the write was applied: inspect with `dryRun: true`, verify (for example with paginated reads, which are allowed while the fence stands), then clear. A covered `genexus_read` reports the same per fence in `recoveryFences`.\n" +
                "- Default (`force: false`) probes every open worker and replaces only unhealthy workers.\n" +
                "- `force: true` deliberately recovers all open workers, including responsive ones; use it only as an explicit administrative action.\n" +
                "- This is a gateway/process operation, not an ordinary KB edit. Apart from `recovery_read_complete` (which reads one KB through its Worker) it has no KB selector or per-KB lease input, and worker recovery clears semantic cache afterwards.\n" +
                "- A worker duplicate-lock condition is `KB_LOCKED`; do not retry blindly or expect proxy fallback.\n\n" +
                "## Example\n" +
                "- `{ force: false }`\n" +
                "- `{ force: true }` — recover all workers\n",

            ["genexus_kb"] =
                "# genexus_kb\n\n" +
                "Manage the gateway's multi-KB pool and the startup fallback selected for future sessions.\n\n" +
                "## Read actions\n" +
                "- `list` — show selected, active, default, open, known, and declared KB aliases.\n" +
                "- `list_environments` / `get_environment` — inspect environment metadata.\n" +
                "- `get_startup` — read the persisted startup selection.\n\n" +
                "## Mutating actions\n" +
                "- `create` — create a brand new GeneXus Knowledge Base from scratch using native MSBuild tasks (supports path, name, alias, major, template, dbServer, dbName, openAfterCreate, persist, dryRun).\n" +
                "- `open` / `close` — register or release a Worker and KB lease. `close` takes the KB in `alias` (`kb` is accepted too, as in `select`/`set_*`). `open` accepts per-KB `driver`, `installationPath`, and `major` overrides; use `driver: com-gxpublic` for classic GX8/GX9 KBs.\n" +
                "- `select` / `set_session_default` — select a KB for the current session only without mutating config.json.\n" +
                "- `set_default` / `set_startup` / `set_environment` — change session or persisted selection (set_default with persist: false acts like select).\n\n" +
                "Use an explicit `kb` alias when a call must target a different open KB; do not rely on shared server-side selection between independent clients. In strict mode, `open`/`close` without the caller's lease fail with `KB_NOT_OWNED`; `select` is session-only and sessionless HTTP returns `KB_SESSION_UNAVAILABLE`.\n",

            ["genexus_dfd"] =
                "# genexus_dfd\n\n" +
                "Read-only entity-relationship diagram of a Transaction or Table.\n\n" +
                "`name`, optional `maxDepth` (1-6, default 3). Returns `tables`, `edges` (`from`, `to`, `kind` extends|subordinates, `joinOn`), a Mermaid `mermaid` erDiagram and `stats.truncated`/`truncatedBy` (maxDepth, maxTables).\n" +
                "Built only from the relations the SDK reports; no relation is inferred and normalization is not judged. A Transaction without an associated table gets `NoAssociatedTable`, not an empty diagram.\n",

            ["genexus_impact"] =
                "# genexus_impact\n\n" +
                "Read-only affected set of an object over the caller/callee graph.\n\n" +
                "Select the object with `name` (optionally `type`), `guid`, `entityKey` or `path`; a bare name shared by several objects is refused with each guid/path/type, and the hint names `type` when one type value identifies exactly one candidate. `direction` up (callers, default) | down | both; `maxDepth` 1-6 (2); `maxNodes` 1-2000 (200); `typeFilter` narrows the report without changing the traversal.\n" +
                "Returns `affected` (with depth), `countsByType`, `order` (a topological sort: an object comes after everything it calls), `hasCycle`/`cycleNodes`, `stats.truncated`/`truncatedBy` naming the cap hit, and `fieldTrust`: callers/callees come from index enrichment, so `partial:<pct>` means part of the graph was not read - an empty set is then not a confirmed zero. No risk score.\n\n" +
                "## whatIf=true: what happens if I change this object?\n" +
                "One read-only call, composed by the Gateway from existing reads, cheapest first: callers (index), build history (Gateway memory), schema diff (SDK model walk; the build-heavy deep analysis is never run). Direction is always callers; `maxDepth`/`maxNodes`/`typeFilter` still apply. Total budget 20 s: a section that does not finish is reported `skipped` with the reason, never silently dropped, and a failing section does not fail the call. A target that cannot be resolved returns the refusal of `genexus_impact` itself.\n" +
                "Returns `verdict` (`needs-reorg` | `wide-impact` | `unknown` | `safe`) with `verdictReason`, derived only from the sections: `callers` (`total`, top 10 `shown` by depth, `omitted`, `countsByType`), `regeneration` (`objects` = the object plus the callers reached; a lower bound when `callers` is partial), `database` (Transaction/Table: tables with change kinds and destructive warnings from the model diff, `scope` target; Attribute/Domain: only the KB-wide `reorgPending` heuristic; other types: not applicable) and `build` (`typicalSeconds`, the median of recent builds in this Gateway session, absent without history). Every section has `status` complete | partial | skipped and a `followUp` naming the tool for the detail. `safe` needs every applicable section complete; a missing fact reads as `unknown`.\n" +
                "It reports the state of the KB now, not a proposed edit: `genexus_edit dryRun=true` plans the edit itself.\n",

            ["genexus_object_context"] =
                "# genexus_object_context\n\n" +
                "Read-only context of one object in one call.\n\n" +
                "Selectors as `genexus_impact`. Returns `object` (identity from the index, no SDK open), `references.callers`/`callees` (depth 1, 100 nodes by default; `fieldTrust` partial with an empty list means not read, `read:false`), and `dataModel` (the ER diagram for a Transaction/Table, the index tables otherwise) or the reason it was omitted in `suppressed[]` with the call that unlocks it.\n" +
                "Location fields of `object`: `path` is the full KB Explorer path; `parent` is the immediate container (a Module or a Folder) and `parentPath` its full path (`Root Module/<container>`). `module` is the owning GeneXus **Module**, not a Folder: an object inside a Folder reports the Module that holds the Folder (often `Root Module`), and an object inside a real Module reports that Module. Check write scope with `parentPath`/`path`, never with `module`; `genexus_list_objects pathPrefix` matches the same container path.\n",

            ["genexus_data_view"] =
                "# genexus_data_view\n\n" +
                "Author a root-only Business Component Transaction mapped through a native Data View.\n\n" +
                "## Actions\n" +
                "- `inspect` — read the existing mapping, attributes, keys, and version token.\n" +
                "- `dry_run` — validate a proposed mapping without persistence.\n" +
                "- `create` / `update` — validate, save, re-read, and report the committed mapping.\n" +
                "- `delete` — destructive removal; pass the required confirmation and review incoming references first.\n\n" +
                "Use the returned version token as `baseVersion` for optimistic concurrency. A failed verification rolls back the SDK write; a preview never changes the KB.\n",

            ["genexus_gam"] =
                "# genexus_gam\n\n" +
                "Inspect and provision GeneXus Application Management (GAM) integration through the native security service.\n\n" +
                "## Actions\n" +
                "- `status` — read the current GAM/environment security configuration.\n" +
                "- `define_api` — define or update the API security surface.\n" +
                "- `deploy` — apply the GAM deployment operation; confirm the target environment before using it.\n\n" +
                "Only `status` is read-only. Treat `define_api` and `deploy` as state-changing operations and inspect their response before continuing.\n",

            ["genexus_properties"] =
                "# genexus_properties\n\n" +
                "Read or change object-level GeneXus properties without editing the object source.\n\n" +
                "## Actions\n" +
                "- `get` — read current property values and version information. Filter with `propertyName` (name, comma-separated list, or * wildcard), `propertyNames[]`, `query` (search filter), or `projection` (minimal, standard, full; default full). `targets: [{name, type?}]` reads up to 100 objects in input order; each result has its own status/error.\n" +
                "- `set` — assign one or more named properties and verify the saved values. Object-level `Formula` is not scalar-writable: both writes and previews are rejected. For Attribute formulas use `genexus_structure action=set_attribute payload={formula: <text>}` (no dryRun support).\n" +
                "- `move` — move an object to a Folder or Module: `destination` is a name, a path such as `Root Module/<Module>/<Folder>` or a GUID (`destKind=Folder|Module` picks between same-named containers). See \"Moving an object\".\n\n" +
                "For an independent persisted property read, use `get` with `refresh: true`; this also applies to every target in a batch.\n\n" +
                "After a timed-out `set`, call `get` with `reconcileTimedOutWrite: true` and all affected `propertyNames`. It reads persisted values by native identity, returns `versionToken`, and clears the write fence only after confirming every affected property. On a WebPanel, `MainProgram` reads and writes the SDK's `IsMain` property; the read reports `nativeName`. If neither property is exposed, the response explains the limitation and leaves the fence in place.\n\n" +
                "`set` accepts `dryRun`, `expectedVersion`, and `rollbackOnFailure: true`; batch writes save once and verify every property. An error after the write committed (a batch or a single property) carries `committed` (true), `persisted` (a boolean: whether the requested values are in the object) and `persistenceStateKnown`. When `persistenceStateKnown` is false no read settled the state: `persisted` is then true only because the value may be in the object. Read `persisted` only when `persistenceStateKnown` is not false, and read the object before writing again. The `WorkerTimeout` of a write that arms the mutation fence, a `set` included, carries `persisted: null` and `persistenceStateKnown: false`. When a write cannot be confirmed, the object snapshot is restored and each written property goes back to its previous value; `propertiesRestored` and `propertiesNotRestored` name them (a refused or uncommitted rollback lists them all as not restored); the message names the property that could not be confirmed and says when the source text of a part could not be written back, `changedParts` names the parts that still differ, `notComparedParts` names the WebForm and Documentation parts that are restored but not compared, and Variables when their text cannot be read; a successful batch `set`, or a single `set` with `expectedVersion`, lists `Variables` there when it cannot read the variables. `rollbackVerified` is true only when every compared part, and the variables text when it can be read, matches its snapshot again. A batch `set`, or a single `set` with `expectedVersion`, that deletes a variable or its description is rolled back to its prior state and reported as `PropertyVerificationFailed`. A `dryRun` writes nothing and compares no variables. Standard variables are not compared. The declaration covers only the stored type, length, decimals and collection: SDT, attribute, domain and array-dimension bindings are not compared, so a change to them alone is not detected. Whether the SDK itself rewrites variables on save was not verified against a live Knowledge Base. A plain single `set` saves without checking other parts. No lifecycle operation or test runs implicitly. When the SDK allows it, a property that had no explicit value before the batch goes back to its default, not to its effective value; otherwise it is written back to its previous value and reported as not restored. `verbose_errors=true` also returns `changedLines`, the lines that differ in each changed text part; a property or XML part is named without lines, and `genexus_lifecycle action=result` returns the lines too when its own request passes `verbose_errors=true`. A property write saves the object without the apply-on-save step of the pattern applied to it, on any object whose `Apply:` pattern property is on (WorkWithPlus or another pattern), so the parts that pattern generates keep their current content. A control write, or a batch that changes an `Apply:` property itself, runs the pattern as before. The restoring save of a rollback does not run it either, even when the batch changed an `Apply:` property. Apply the pattern again to regenerate those parts.\n\n" +
                "## WorkWithPlus templates\n" +
                "`WorkWithPlus for Web Template` objects take the official names `TemplateType`, `TemplateCategory`, `TemplateCategoryOrder`, `TemplateXml`, `MainTemplate`, `InstanceType` and `PreviewImage` as aliases of their `WWPTemplate_*` properties, in `get` and `set` (and in `dryRun`). Other object types keep their names. An alias and the property it stands for in one call fail with `PropertyAliasConflict`. The reply shows the SDK property of each alias as `nativeName`, and `nativeNames` when a `set` used an alias (a single `set` has both). `object_atomic` writes of a template take the same check.\n\n" +
                "A `set` that changes the type or the XML is checked before anything is written, also with `dryRun`. The type must be one of the template types found in the test knowledge base for WorkWithPlus 16.2 (Trn.Selection, Trn.Transaction, Trn.View, Trn.Association, Trn.AssociationSelection, Trn.Prompt, Trn.PromptMultiple, Component, Regular, Report, Wizard, WizardStep), and the XML must parse, carry no DTD, and have the root of that type. A newer WorkWithPlus version may add a type this list does not know; the call is refused until the list is updated. A value the call does not send is the stored one. A failed check returns `WwpTemplateInvalid` with a `violations` list (`check` and `message` for each failure) and writes nothing.\n\n" +
                "The `TemplateXml` value can be a find/replace patch instead of the whole XML: `properties: {\"TemplateXml\": {\"find\": \"<exact text>\", \"replace\": \"<new text>\", \"replaceAll\": false, \"expectedCount\": 1}}`. The find text is matched byte for byte against the XML stored when the call runs; the call reads it itself. `expectedVersion` stays optional, as in any batch set, but send the `versionToken` of the `dryRun` (or of the read the patch is based on) as `expectedVersion`: a template that changed after that token is refused with `VersionConflict`, not patched on the XML stored at the call. Without `replaceAll` the find must match once (`expectedCount` states another number). With `replaceAll: true` every match is replaced, and `expectedCount`, when sent, must equal the number of matches. A find with no match fails with `NoMatch`; a count that differs fails with `Ambiguous`. The XML the patch produces is checked as a whole XML, so a result that fails the checks above returns `WwpTemplateInvalid`. `dryRun` returns the `patch` block (`occurrences`, `replaced`, `beforeLength`, `afterLength` and a short `context`) and the same verdict, without the XML. A patch is one value of `properties`; other properties may share the call (a root change and a `TemplateType` change go together). A `propertyName` or `value` sent with it, or a text value for the same property, is refused. Only the template object takes a patch.\n\n" +
                "## Independent read and `FreshReadUnavailable`\n" +
                "A write reads the persisted object from an independent instance inside its transaction, and `get` with `reconcileTimedOutWrite` does the same. `dryRun: true` takes that read too and says so with `independentReadVerified: true`, so a preview never promises a write that cannot be verified. The SDK keeps some types resident in the model (`UserControl`, `Image`, `ThemeClass`, `DesignSystem`): invalidating the cache entry returns the same instance, so the read evicts it first.\n" +
                "When no independent instance can be obtained the call fails with `FreshReadUnavailable` before anything is written, and the end of the message gives the reason (`error.reason` when verbose errors are on): `SameInstanceRetained` (the SDK kept returning the same in-memory instance after invalidation and eviction), `IdentityNotResolved` (the lookup by native identity found no object), `IdentityMismatch` (it returned another object) or `InvalidationUnavailable` (the SDK cache cannot be invalidated).\n" +
                "`FreshReadUnavailable` on a reconciliation read clears nothing. A recovery fence is a record in the Gateway's mutation journal, created only when a write timed out or was cancelled (or an asynchronous operation stalled) and listed by `genexus_connection_recover action=journal_status`; the Worker cannot see it, so the message says only that no pending fence was cleared. A call that failed fast with `FreshReadUnavailable` did not create one.\n\n" +
                "## Web panel flags\n" +
                "`ShowMasterPageWhenPopUp` is a web panel flag. The SDK lists it as `SHOWMASTERPAGE_POPUP`, with or without a master page. At object level on a web panel, `get` and `set` accept either name: the reply names the property as asked and gives the SDK key as `nativeName`; `get` without `propertyName`, a `query` and a wildcard answer under the SDK key, as before. Write `True` or `False`: the value follows the rule of the other boolean properties. A `set` in a batch answers an unknown name with `PropertyNotFound` and a read-only property with `PropertyReadOnly`. A WorkWithPlus instance has a `ShowMasterPageWhenPopUp` attribute on its Transaction and web panel instances, with the default `<Do not update>`; when it is updated, applying the instance rewrites the web panel's flag with that value. Controls and other object types keep their names.\n\n" +
                "## User Control properties and parts\n" +
                "A `UserControl` keeps two kinds of state. Its object properties (`DataTypeFilter`, `BaseControlType`, `IncludeInControlInformation`, `FileReferences`, `BaseStyle`, ...) are not a part: read them with `get`, then change them with `set`, passing that read's `versionToken` as `expectedVersion` with `rollbackOnFailure: true`. The set reports the other parts it preserved in `preservedParts` and `implicitOperations: []`. Its parts are `Documentation`, `UserControlScreenTemplate` and `UserControlProperties`, read with `genexus_read` and written with `genexus_edit` by those names; `Source` is an alias of `UserControlScreenTemplate`, and `availableParts` lists only `Documentation` and `Source`, so name the other two explicitly. Parts use `baseVersion` from the part's own read (a stale one answers `StaleObject`); properties use `expectedVersion` (`VersionConflict`). With the default `<Definition auto=\"true\">` the SDK re-derives `UserControlProperties` from the template's bindings every time the template is saved and replaces any explicit nodes, so write the template first and `UserControlProperties` after it, then read both back (the SDK stores line breaks as CRLF).\n\n" +
                "## Domain enumerated values\n" +
                "The enumerated values of a Domain, which `get` lists as `EnumValues`, are one JSON list of `{name, value, description}`. `set` replaces the whole list, so send every item. A name is an identifier: it starts with a letter and holds letters, digits and underscores. Names and descriptions must each be unique without regard to case, values must be unique, and an empty description takes the name. A list that breaks one of these rules is refused with `InvalidPropertyValue` before anything is written, because the SDK keeps the previous list without an error. The write takes `dryRun`, `expectedVersion` and `rollbackOnFailure: true` like any other property. A fresh read compares the saved list with the request exactly, a change of case or accent included; when the SDK keeps the previous list for another reason (a value longer than the Domain allows, for instance) the check reports it and the rollback restores the list. `get` with `reconcileTimedOutWrite` reads `EnumValues` too. A Domain without enumerated values and every other object keep answering `PropertyNotFound`. `genexus_structure action=set_domain` also defines or alters the `enumValues` of a Domain, with neither a preview nor a version check.\n\n" +
                "## Moving an object\n" +
                "`move` moves one object into a Folder or Module without touching its content. A real move needs `baseVersion`, the `versionToken` of a prior `get`/`genexus_read` or of a `dryRun` (`expectedVersion` is accepted as its alias): without it the move is refused with `BaseVersionRequired` and the current token, and a token that no longer matches returns `VersionConflict` before anything is written and again inside the transaction. `dryRun=true` resolves the destination and runs the same preflight as the write, with the same codes: `DestinationNotFound`, `DestinationAmbiguous`, `DestinationKindMismatch`, `DestinationInsideMovedObject`, `DestinationNameConflict` (the name is already used in the destination's module), `DestinationReadOnly` (the destination is inside an imported module), `ObjectReadOnly` (the object is imported), `ContainerMoveAcrossModules` (a Folder/Module that holds objects cannot change module here), `MoveStrategyUnavailable` and `DestinationRootUnsupported`. A refusal lists every blocker in `blockers[]` and the preview that passes is not refused by the write for those reasons. The preview reports `canApply`, `previewChecked[]` and `previewCannotCheck: [\"sdkPersistResult\"]` with `persisted: false` and `verified: false`, because the SDK only shows whether it persists a new parent by doing it. Moving into another Module changes the object's qualified name; the receipt then carries `moduleChange {from,to}`.\n" +
                "The write snapshots every part, saves the new parent inside one KB transaction, re-checks position and parts there, commits, and re-reads the object freshly (SDK caches invalidated, resolved by GUID). Success is `ObjectMovedAndVerified` with `fromPath`, `toPath`, `identity`, `verification {freshRead, positionVerified, partsIdentical}` and the new `versionToken`; an object already in the destination returns `ObjectAlreadyInDestination` and writes nothing. A failure is `MoveFailed` with `reasonCode` (`SdkPersistRefused`, with the persist paths tried in the message; `ParentNotPersisted`; `ContentChangedInTransaction`, with `propertyDifferences[]`; `TransactionFailed`), `expectedParent`/`actualParent` and `rollback` (`verified` is true only when a fresh read shows the original parent and every part restored). After the commit the codes are `MoveNotPersisted`, `MoveContentNotPreserved` and `MoveVerificationFailed`. The Root Module is not a container to move back to (`DestinationRootUnsupported`; use the IDE). Nothing is specified, generated, built, reorganized, run or tested (`implicitOperations: []`).\n\n" +
                "## Dynamic Combo parameters (`DataProviderParameters`)\n" +
                "For a layout-form control that is a Dynamic Combo Box or Dynamic List Box bound to a Data Provider, address the control with `control` (attribute name, `att:<id>`, control name or GUID). `get` with `propertyName=DataProviderParameters` returns the ordered `expressions[]`, `parameterCount` and a `versionToken`. `set` replaces the whole list with `expressions: [\"AttributeName\", \"&Variable\", \"'literal'\"]` (names, or `att:<id>` for an attribute); it requires `expectedVersion` and `rollbackOnFailure: true`.\n" +
                "`dryRun: true` validates every expression with the SDK's own parameter-list language and the resulting form with the SDK's layout validator, reports `changes[]` and `parameterCount`, and writes nothing. A name or `att:<id>` the KB does not resolve is refused, with the offending index, in the dry run and in the real write. A real write is read back from a fresh instance of the object; if the saved list, the rest of the layout or another part differs, the object is restored and the restore is verified by a fresh read. Nothing is specified, generated, built or reorganized.\n\n" +
                "## Dynamic Combo Conditions (`ControlWhere`)\n" +
                "The same `control` addressing reads and writes the Conditions of a layout-form control. `get` with `propertyName=ControlWhere` (or `Conditions`, or `Condition` where it applies) returns `conditions` and a `versionToken`; `set` with `value` (empty clears) requires `expectedVersion` and `rollbackOnFailure: true`, supports `dryRun`, validates the resulting form with the SDK layout validator, keeps `WebUserControlProperties` in step when it carries the property, and is read back from a fresh instance with a verified restore on any difference. Conditions apply to a Dynamic Combo/List Box whose `DataSourceFrom` is `Attributes` (a Data Provider source uses `DataProviderParameters`) and to a grid (`grid` or `simplegrid`): any control whose property list has `ControlWhere`. For a control whose property list has no `ControlWhere`, `get` returns `applicable: false` and `set` is refused. `Condition`, the singular name the IDE shows, is accepted as `Conditions` is on a control that lists `ControlWhere` and has no property of its own called `Condition`; it reaches this route only as a single `propertyName` (not in `propertyNames[]`, in `query` or in a `targets[]` batch read). Asking for `Where` or another spelling as an ordinary property of such a control answers `PropertyNotFound` with `ControlWhere` offered first. The effect of a grid's `ControlWhere` on the generated page is not verified by these tools (it needs a build). Other properties of a layout control are still refused.\n" +
                "`control` takes the control name, the attribute name behind it, `att:<id>`, the GUID `id` that `genexus_inspect include=controls` lists (bare, or as `<element>:<guid>` with the control's own element) or `&Variable`. The `id` of a control of a layout that a pattern generates (WorkWithPlus) changes on every read: address those controls by name. `projection=minimal` and `standard` list a fixed set of common names, which a control rarely has: a read of a control with no projection lists all its properties, and a projection that leaves them all out says so in `note` and lists `availablePropertyNames`.\n",

            ["genexus_authoring"] =
                "# genexus_authoring\n\n" +
                "Add members that are not covered by the generic object-structure DSL.\n\n" +
                "## Actions\n" +
                "- `add_external_method` — add a method to an External Object.\n" +
                "- `add_external_property` — add a property to an External Object.\n" +
                "- `add_menu_option` — add a menu option and its target.\n" +
                "- `add_condition` — add an authoring condition to the supported object.\n\n" +
                "All actions write object metadata. Resolve the target type first, send a complete typed payload, and use the returned verification details to confirm the SDK persisted the member.\n",

            ["genexus_navigation"] =
                "# genexus_navigation\n\n" +
                "Read the IDE-style navigation report for a GeneXus object.\n\n" +
                "## Action\n" +
                "- `view` — inspect navigation levels, referenced tables, filters, orders, and the report status.\n\n" +
                "The report is read-only with respect to source and generated artifacts, but a fresh result is also written to the per-KB navigation cache. A report with no levels is a valid `NoNavigationBlocks` result; a missing report is an error that should be investigated separately.\n",

            ["genexus_api"] =
                "# genexus_api\n\n" +
                "Inspect HTTP procedure/API endpoints and compare their route shape with a saved baseline.\n\n" +
                "## Actions\n" +
                "- `list`, `describe`, `routes_inspect`, and `diff_baseline` — read endpoint metadata or compare it with a baseline.\n" +
                "- `export_openapi` / `import_openapi` — export the current routes as OpenAPI 3 JSON or parse an OpenAPI document into a typed import blueprint; neither action mutates the KB.\n" +
                "- `snapshot` — persist the current endpoint set as a named baseline.\n" +
                "- `routes_clone` / `routes_update` — change API route metadata.\n\n" +
                "The first group is read-only; `snapshot`, `routes_clone`, and `routes_update` change state. Review the endpoint diff and version token before applying route changes.\n",

            ["genexus_security"] =
                "# genexus_security\n\n" +
                "Run security inspections against the KB, environment properties, and native GeneXus scanner.\n\n" +
                "## Actions\n" +
                "- `audit_gam` — inspect GAM and environment security configuration.\n" +
                "- `scan_secrets` — scan source for credential-like values.\n" +
                "- `scan_native` — invoke the installed native GeneXus Security Scanner when available.\n" +
                "- `audit_object` \u2014 fast in-memory audit of one object (`name`, optional `type`/`guid`/`entityKey`/`path`) against the IDE rules it knows (#100 URL parameter encryption, #108 native code); `rulesNotEvaluated` lists the IDE rules it does not run. Complements `scan_native`, does not replace it.\n\n" +
                "All actions are read-only audits. Findings may contain sensitive locations or snippets; keep them in the current response and do not copy secrets into logs or commits.\n",

            ["genexus_edit_form"] =
                "# genexus_edit_form\n\n" +
                "Apply typed semantic edits to a WebForm control tree.\n\n" +
                "## Actions\n" +
                "- `add_textblock` and `add_button` — create controls with their captions and placement. On legacy `<BODY>` WebForms the writer emits sibling-compatible `CaptionExpression` tokens and normalizes `event`/`'Event'` quoting; pass an explicit `controlId` for stable re-reads.\n" +
                "- `set_visibility` — change a control's visibility expression.\n" +
                "- `remove_control` — remove a named control after checking references.\n" +
                "- `wrap_in_fieldset` — wrap selected controls in a fieldset container.\n\n" +
                "Every action mutates the layout. Prefer a read of the authoritative WebForm/PatternInstance first and verify the persisted tree after the write. Pass `baseVersion` and `rollbackOnFailure` for guarded persistence; a read-back mismatch is reported as persisted-but-unverified rather than silently restored. `dryRun` returns a bounded changed-fragment diff and the same descriptor transformation preview used by the real save.\n" +
                "  The PatternInstance part is a property-edit route only. It never infers a layout reordering: the childrenOrderedList attribute and the other child-order metadata are owned by the pattern, and XML document order is not a reliable description of it, so changing them — or adding, removing or renaming nodes — is rejected as PatternMetadataChangeUnsupported / PatternStructureChangeUnsupported. Use the SDK pattern authoring actions for structural work.\n",

            ["genexus_k2b_designer"] =
                "# genexus_k2b_designer\n\n" +
                "Read and edit an already-active K2B WebPanel Designer in the open GeneXus IDE. " +
                "The IDE extension and MCP Worker must share GXMCP_K2B_IDE_PIPE, and the IDE must be started with GXMCP_K2B_IDE_KB set to the same KB.\n\n" +
                "Use inspect or tree to obtain node paths and a version. Use preview with operation, path, and the fields required by that operation to validate a change. " +
                "Then pass expectedVersion for set_property, add_node, move_node, or remove_node. Removal also requires confirm=true.\n\n" +
                "The target WebPanel must be open with Designer active and free of unsaved changes. " +
                "This tool cannot activate an inactive Designer or convert a legacy HW. " +
                "After a native IDE save, reread the Designer to confirm persistence.\n",

            ["genexus_module"] =
                "# genexus_module\n\n" +
                "Inspect and manage modules through the GeneXus Module Manager.\n\n" +
                "## Actions\n" +
                "- `list` — read installed Module objects from the SDK, deduplicated by GUID/EntityKey and returned with `parent`, `path`, `qualifiedName`, and description so homonymous namespaces remain distinguishable.\n" +
                "- `install` / `install_builtin` - install a local `.opc` (`opcFile`) or resolve `name`/optional exact `version` from the installed SDK's built-in packages. Arbitrary remote named installation is not supported by this route. Both accept `dryRun=true` for a read-only preview (package identity, dependencies, affected modules) without calling the SDK install; a verified repeat install is a safe no-op at the KB level.\n" +
                "  A name/built-in preview reports `dependencies` when the module is present in the KB. Check `dependencySource` before reading an empty list as authoritative: `modulePart` means it came from the module's own `ModuleContentPart.ExportDependencies` (available on GeneXus 16/17/18), `sdk` means it fell back to `IModuleManagerService.GetReferencesFromPackagableObjects` (GeneXus 18 only), and `unavailable` means nothing could be read, so the list is empty because it was never asked. Each entry carries `name`/`version`/`minimumVersion`/`maximumVersion`/`id`/`expose`/`installedInKb`. A `.opc` preview always resolves its own package metadata.\n" +
                "  `install_builtin` refuses rather than guessing: `ModuleBuiltinCheckUnsupported` when the SDK cannot verify the built-in registration (GeneXus 16 has no `IsBuiltInModule`), `ModuleBuiltinVersionUnsupported` when it cannot read the exact version (GeneXus 16/17 have no `GetBuiltinModuleVersion`), then `ModuleBuiltinNotRegistered` / `ModuleBuiltinVersionConflict` / `ModuleBuiltinVersionUnavailable`. An unverifiable module is never installed.\n" +
                "- `update` / `restore` - update or restore an installed module through the SDK. `update` also accepts `dryRun=true` for a read-only preview.\n" +
                "- `list_modules_servers` — list configured module-server metadata without contacting remote catalogs; pass one returned name to `search_modules_in_servers` to bound network work.\n" +
                "- `package` — create an `.opc` package from a Module and its selected environments (`confirm=true`).\n" +
                "- `publish` — publish a package or installed Module to a configured module server (`server`, `confirm=true`).\n" +
                "- `add_modules_server` / `search_modules_in_servers` — manage and query the SDK's configured module servers.\n\n" +
                "## Installation safety\n" +
                "Use `dryRun=true` on install/install_builtin to inspect dependency-first order, package hashes, object identities and exact versions without changing the KB. Other actions reject dryRun. Default is false. Required dependencies must resolve locally; database changes and package hooks are rejected. Existing version/identity conflicts are rejected rather than upgraded.\n\n" +
                "Application rechecks the KB/version and inventory before SDK installation, serializes installs and rejects incompatible active operations. A matching installed inventory is an idempotent no-op. Inspect `persisted`, `persistedStateKnown`, `verifiedByReadback`, `noMutation`, `inventory`, `attemptedModules` and `partialPersistenceDetected`: SDK success alone is not persistence evidence. `rollback.supported=false`; failures report observed state and explicit recovery actions, never an unverified rollback.\n\n" +
                "No implicit Specify, Generate, Build, Rebuild, compilation, reorg, execution or tests. On timeout, persistence is unknown: wait until the Worker is no longer busy, then independently inspect module/dependency/object inventory; never automatically repeat installation. Source reads do not reconcile module installs; no asynchronous result or automatic inventory reconciliation is available.\n\n" +
                "`list`, `list_modules_servers` and `search_modules_in_servers` are read-only. Other non-preview actions can change KB or external state.\n",

            ["genexus_gxserver"] =
                "# genexus_gxserver\n\n" +
                "Inspect GXserver/Team Development state and perform explicit synchronization operations.\n\n" +
                "## Read actions\n" +
                "`status`, `pending`, `ignored`, `conflicts`, `history`, `pipeline_list`, `pipeline_runs`, and `pipeline_output` inspect server or pipeline state.\n\n" +
                "## Mutating actions\n" +
                "`commit`, `update`, `lock`, `resolve`, `pipeline_run`, and `pipeline_abort` contact the server or change team-development state. Confirm the target and inspect conflicts before using them.\n",

            ["genexus_browser"] =
                "# genexus_browser\n\n" +
                "Run browser-based verification against a resolved GeneXus application URL.\n\n" +
                "## Actions\n" +
                "- `smoke` — check that the page loads and basic navigation works.\n" +
                "- `a11y` / `wcag` — run accessibility checks.\n" +
                "- `capture` — collect a screenshot or browser artifact.\n" +
                "- `cross` — exercise cross-browser verification.\n" +
                "- `preview` — inspect a preview surface.\n\n" +
                "The inspection actions are read-only with respect to the KB, but `preview` becomes state-changing when `buildFirst=true`, `updateBaseline=true`, or `capture` includes `screenshot`; those options can build or write browser artifacts. Use the response path and cleanup guidance.\n\n" +
                "## Screenshot as image\n" +
                "`action=preview` with `capture` including `screenshot` returns the PNG path in `captures.screenshot`. Add `inlineImage=true` to also receive it as an MCP image block after the text result (opt-in; default off). The PNG must be at most 300 KB: over that, no image is attached and a text note says so, so capture a smaller viewport (`emulate=desktop1280` or a mobile profile). The bytes are never copied into `structuredContent`. Before/after: capture, edit, build, capture again with the same arguments.\n\n" +
                "## Auth walls\n" +
                "When a target sits behind a login, the call stops at the auth screen and returns `status: \"auth_required\"` with a `code` naming the recovery: `GamLoginRequired` (redirected to a GAM login, no credentials supplied — pass `auth={mode:\"gam\",user,pass}` or set `GXMCP_GAM_USER`/`GXMCP_GAM_PASS`), `GamLoginRejected` (credentials were submitted and refused — fix the account, retrying unchanged will fail again), or `AuthRequired` (an auth wall that is not GAM — GAM credentials will not help; authenticate out of band). `authWall` and `credentialsSupplied` say which wall it is and whether anything was tried. No credential is ever echoed back.\n",

            ["genexus_telemetry"] =
                "# genexus_telemetry\n\n" +
                "Inspect MCP execution telemetry and maintain the explicit friction log.\n\n" +
                "## Actions\n" +
                "`executions`, `watch_event`, `friction_tail`, `learning_report`, `logs`, `profile_analyze`, `profile_hotspots`, and `profile_correlate` read telemetry or profiling data.\n\n" +
                "`friction_append` writes a new observation to the per-KB friction log. Keep the append payload concise and free of credentials or personal data.\n\n" +
                "## `action=logs` reading\n" +
                "`grep`, `filterCorrelation`, `objectFilter` and `since` are applied to each line as the log is read backwards from its end, so a match anywhere in the scanned range is found and retained memory stays bounded by the number of matches returned - they are not restricted to the last `lines` lines. The scan itself is bounded (`GXMCP_LOG_SCAN_MAX_MB`): when that budget stops it the response carries `scanComplete:false` with `scannedBytes` and a hint, and an empty `matched` is NOT evidence that no matching line exists further back. `totalLines` is the file's line count.\n",

            ["genexus_memory"] =
                "# genexus_memory\n\n" +
                "Manage durable agent facts scoped to the active Knowledge Base.\n\n" +
                "## Actions\n" +
                "- `recall` / `list` — read relevant or stored facts.\n" +
                "- `save` — persist a new fact.\n" +
                "- `forget` — remove a fact.\n" +
                "- `promote` / `consolidate` — change fact status or merge related facts.\n\n" +
                "Only `recall` and `list` are read-only. Treat all other actions as persistent writes and avoid storing secrets, tokens, or unnecessary personal data.\n",

            ["genexus_transfer"] =
                "# genexus_transfer\n\n" +
                "Exchange complete GeneXus objects through native XPZ/import-export paths.\n\n" +
                "With GXMCP_ELICITATION=auto, confirm:true skips the import dialog; destructive-only also skips it, while strict still asks. Export, inspect and import previews never ask for operation confirmation. Import still requires dryRun:false and confirm:true at the Worker.\n\n" +
                "## Actions\n" +
                "- `export` — create an XPZ export, optionally including dependency closure.\n" +
                "- `inspect` — inspect an XPZ manifest without importing it.\n" +
                "- `import` — import the package into the active KB after validating its manifest. `dryRun` defaults to true (preview only, nothing imported); to actually import pass `dryRun:false` AND `confirm:true` - `confirm:true` alone only previews.\n\n" +
                "`export` writes the requested XPZ artifact, `inspect` is read-only, and `import` mutates the KB. Review the output path and conflicts, and use a disposable or explicitly selected target KB for untrusted packages.\n\n" +
                "A Design System that refers to an Image object through `gx-image()` needs that image: it must be in the package or already in the KB. When it is neither, the SDK's `ImportFile` returns false and supplies no diagnostic; the `TransferImportDeclined` answer then lists the missing names in `unresolvedImageReferences`. Import or create those images first (`genexus_create` type `Image`), then repeat the import.\n\n" +
                "A refused import (`TransferImportDeclined`, `TransferImportFidelityFailed`, `TransferImportFailed`, `TransferImportVerificationUnavailable`) carries its evidence in the default error, not only with `verbose_errors=true`: `imported` (absent when the outcome is unknown), `sdkDiagnostics` (the SDK's own messages, errors first; an empty list means it said nothing) and, where the refusal has them, `fidelityVerified` and `fidelity` (`mismatches`: the object, the part, the difference found, and how the repair and the rollback ended). The lists are capped (20 messages, 10 mismatches, 500 characters per text) and `sdkDiagnosticsTotal`, `mismatchesTotal` and the matching `...Truncated` flags say what was cut; `verbose_errors=true` returns everything.\n\n" +
                "## Export responses\n" +
                "`export` answers `TransferExported` when the XPZ was written and `TransferExportDeclined` when the SDK declined it; both come as a normal response (`success:false` for the refusal), not as an error. Errors: `OutputDirectoryNotFound` (the directory of `outputFile` does not exist or the Worker cannot access it; create it or pick another path), `ObjectsNotFound` (none of the `targets` exists; when only some exist the export goes on), `BadArgs` (`outputFile` or `targets` missing), `BadAction`, `NoKbOpen`, `KnowledgeManagerServiceUnavailable` and `TransferFailed`. This is the export path plus the shared dispatch codes, not a full catalogue.\n\n" +
                "## Import and inspect responses\n" +
                "Normal responses (`Ok`): `TransferInspected` (`inspect`), `TransferImportPreview` (`import` with `dryRun` true or omitted, the default; nothing is imported) and `TransferImported` (`import` finished). Errors: `ConfirmRequired` (`import` with `dryRun:false` but no `confirm:true`; preview first, then repeat with `confirm:true`), `InvalidTransferOptions` (`import`: the conflict/theme options could not be applied; nothing was imported, so fix the call or omit them), `FileNotFound` (the XPZ path does not exist, in `inspect`, in the `import` preview and in the real `import`; pass an absolute path) and `TransferImportPreviewUnavailable` (the SDK listed package entries without a stable identity, so no preview is possible and no import is attempted; `inspect` and the `import` preview share it). The refusal codes of a real import are described above.\n\n" +
                "## Long exports\n" +
                "`includeDependencies` adds the transitive Calls/Tables closure on top of the objects the SDK's own silent export already pulls in by reference, so a large Design System or Theme can take minutes. The Worker runs one SDK operation at a time: while it runs, other calls answer `WorkerBusy` with `blockingOperation`, `blockingOperationId` and `elapsedMs`. Pass `async: true` (`export` or `inspect` only) to get an `operationId` and `pollTarget` before the SDK call starts, then read the outcome with `genexus_lifecycle action=status` / `action=result target=op:<id>`, which still works when your own call window has expired; `genexus_lifecycle action=cancel` marks the operation cancelled and signals the Worker, but an export already running in the SDK cannot be interrupted: it still finishes and writes its file. `import` is a KB mutation and stays synchronous. The job shares the version-store reads' path, so `genexus_lifecycle` lists it as `versioning/<action>` with a `Read ...` summary. A cheaper first step is to export without `includeDependencies` and `inspect` the package.\n",

            ["genexus_deploy"] =
                "# genexus_deploy\n\n" +
                "Resolve deployment targets and explicitly deploy an application.\n\n" +
                "## Actions\n" +
                "- `list_targets` — read the configured deployment targets and capabilities.\n" +
                "- `deploy` — execute deployment to the selected target; pass the required confirmation for a destructive operation.\n\n" +
                "Only `list_targets` is read-only. Deployment can change external systems and generated output, so verify the target, environment, and final plan before calling it.\n",

            ["genexus_generator_reference"] =
                "# genexus_generator_reference\n\n" +
                "Manage typed .NET generator references on a GeneXus object.\n\n" +
                "## Actions\n" +
                "- `list` — inspect current references.\n" +
                "- `dry_run_add` / `dry_run_remove` — validate a proposed change without saving.\n" +
                "- `add` / `remove` — persist a reference after managed-assembly validation.\n\n" +
                "The list and dry-run actions are read-only. Add/remove writes object metadata, uses optimistic concurrency when supplied, and verifies the complete post-save snapshot.\n",

            ["genexus_sandbox"] =
                "# genexus_sandbox\n\n" +
                "Manage an explicit filesystem sandbox without SDK dispatch.\n\n" +
                "## Actions\n" +
                "- `create` — clone a validated source KB into a sandbox.\n" +
                "- `remove` — remove the named sandbox after path validation.\n\n" +
                "Both actions mutate filesystem state and require an explicit target; no active KB fallback is used.\n",

            ["genexus_doctor"] =
                "# genexus_doctor\n\n" +
                "Health and triage envelope, answered by the Gateway: version, GeneXus SDK, KB, Worker, cache, telemetry, warnings and engine status. It accepts the common `kb` argument.\n\n" +
                "## WorkWithPlus templates (`wwpTemplates`)\n\n" +
                "The doctor reports a WorkWithPlus template as broken when its `WWPTemplate_Type` is empty, or when its `WWPTemplate_TemplateXml` is empty or malformed. The block describes the KB of the current session:\n" +
                "- `available: true`: `read` counts the templates read, `invalid` the broken ones, and `unreadable` the templates whose properties could not be read. `listed` holds up to `listLimit` broken templates, each with `name` and `problem` (`emptyType`, `emptyTemplateXml` or `malformedTemplateXml`). When `invalid` is above zero, `severity` is `high`, `hint` says how to fix them, and the doctor adds one warning.\n" +
                "- `available: false` with `reason`: `KbNotOpen` (no KB is selected for the session, or the Worker that serves it has no KB open); `WorkerNotRunning` (no Worker serves the KB) or `WorkerNotReady` (its SDK is not ready yet): nothing was read, and the doctor does not start a Worker; `WorkerBusy` (the command was refused without running: the Worker's SDK thread stayed busy for about 3.5 seconds, or the Worker's command queue was full); `Timeout` (no answer within `timeoutMs`); `WorkerError`, with `errorCode` when the Worker gave one, or `UnexpectedReply` when its answer is not the block; `ReadFailed`; `UnsupportedDriver` (the KB is open through a driver that does not expose the SDK model); `WorkWithPlusNotInstalled`. None of these is an error, and the other doctor blocks stay as they are.\n" +
                "- `NotProbed` only when the envelope is built without a probe.\n\n" +
                "Fix a listed template with `genexus_properties set` on its `WWPTemplate_*` properties. Delete a WorkWithPlus template only with the WorkWithPlus Settings Editor.\n",

            ["genexus_worker_pool"] =
                "# genexus_worker_pool\n\n" +
                "Manage gateway-side warm spare Workers.\n\n" +
                "## Actions\n" +
                "- `warm_spares` — configure the requested spare count without selecting or mutating a KB.\n\n" +
                "This changes gateway process state and is not a read-only operation.\n",

            ["genexus_wwp"] =
                "# genexus_wwp\n\n" +
                "Inspect and edit WorkWithPlus Action Groups, form-level actions, tabs, and grid attributes through the typed PatternInstance contract.\n\n" +
                "## Actions\n" +
                "- `list` — read the current action groups and ordered actions, plus `variables[]` for the variables the owning object declares: `name`, `type`, `length`/`decimals`, the WorkWithPlus `basicType` it maps to (or `basedOn` the attribute/domain it follows) and `gridColumn` (true when `add_grid_variable` can use it).\n" +
                "- `add_action`, `update_action`, `move_action`, and `remove_action` — change the WWP action model.\n" +
                "- `add_user_action` — add a form-level UserAction under a named container. A missing `TableActions` is created under the unique `TableMain` (Empty WebPanel); other missing/ambiguous containers are errors. `containerName: 'Grid'` targets the unnamed WorkWith grid for a row-level action; `position` is the zero-based index among the container's existing standard and user actions (omitted appends). The event is `Do<actionName>`; do not pass a Procedure.\n" +
                "- `add_tab`, `move_tab`, and `remove_tab` — edit WebPanel and Transaction tabs and typed nested controls. On a form without `<tabs>`, `add_tab` creates the container under the unique `TableContent` (then `TableMain`, or an explicit `containerName`); any other layout is refused as `TabsContainerNotFound`/`TabsContainerAmbiguous`. A child `{type:'attribute', attribute:'Name'}` moves that attribute out of its form table into the tab (`movedAttributes` in the response); an attribute present in two tables is `AttributeAmbiguousOnForm`. Verified on a real WorkWithPlus package (16.2, Transaction host): a tab always holds one `table`, which the engine creates with the tab, so `children` is either one `table` child (it configures that table) or a flat list of controls (placed in a Responsive table), and more than one `table` child is `InvalidWwpChild`; `move_tab` and `remove_tab` find the `tabs` container the form already has.\n" +
                "- `set_table_type` — change only an existing WWP table's native `type` (`Regular` or `Responsive`) by path, preserving child identity and metadata with reread/rollback guards.\n" +
                "- `add_table` — create a loose `<table name=tableName numberOfColumns=N type=Responsive|Regular>` in a WebPanel (Empty template) or Transaction form, under the unique `TableContent` (then `TableMain`) or an explicit `containerName` path; `includeInPanel`/`panelTitle` make it a panel; `position`, `before` or `after` place it among the container's children (siblings are addressed by name, controlName, attribute, `Grid` or `ErrorViewer`); `children[]` takes the `add_tab` vocabulary plus `{type:'textBlock', controlName, caption}` (new controls only; `type:'attribute'` moves the form attribute as in `add_tab`, reported in `movedAttributes`). A container `childrenOrderedList` is maintained entry by entry and verified after the save; one the MCP cannot maintain is `WwpOrderedContainerUnsupported`. The new entry carries the table type code the instance already uses (the container's own entry, then its ancestors'; a WebPanel lists tables as `7;66;`, not the transaction's `2;01;`), and `WwpTableNotPersisted` reports what the re-read container holds. Errors: `TableContainerNotFound`/`TableContainerAmbiguous`, `TableAlreadyExists`, `ControlNameAlreadyExists`, `PlacementSiblingNotFound`, `ConflictingPlacement`.\n" +
                "- `move_control` — move an existing `textBlock` (by `controlName`), `variable` (by name) or `attribute` (by name) from its form table into `tableName` (name or path), element and XML attributes intact, with optional `position`/`before`/`after` (`controlKind` disambiguates a repeated identity); source and target `childrenOrderedList` are maintained and verified. Reported in `movedControls`. Errors: `ControlNotFound` (with `availableControls`), `ControlAmbiguous`, `WwpTableNotFound`/`WwpTableAmbiguous`, `MoveTargetNotTable`, `ControlAlreadyInTable`. Verified on a real WorkWithPlus package (16.2, Transaction host) for new tables, panels, text-block, variable and attribute children, and for moving text blocks, variables and attributes between tables. Both actions fail closed and roll back when the re-read does not confirm the requested state.\n" +
                "- `add_grid_attribute` — add one typed Attribute column without changing unrelated children; pass the PatternInstance `baseVersion` even for dryRun.\n" +
                "- `add_layout` — add native nested form controls at `tablePath` with `children`; variables must already exist. Preview first, pass `expectedVersion`, and verify PatternInstance plus parent WebForm. Existing content, bindings and metadata are preserved; no lifecycle runs implicitly. See docs/wwp-webpanel-authoring.md.\n" +
                "- `move_grid_column` — move an existing attribute/variable column by verified identity, with optional `before`, position, caption and `baseVersion` (required to write; a dryRun preview returns the `versionToken` to pass).\n" +
                "- `add_grid_variable` — add one presentation-variable column in an existing grid (`gridPath` when the instance has several: a path, or the grid's `name`/`controlName`), with a `caption` and optional zero-based `position` among columns (0 through the column count; omitted appends). `before` takes precedence; unrelated columns and metadata are preserved. WorkWithPlus keys a grid variable by its `name` and types it with `dataType`/`basicType`/length, so there is no reference to look up. A variable the owning object declares (`genexus_variable action=add`) gives the column its type (Character, VarChar, Numeric, Date, ..., or the attribute/domain it is based on): a `basicType`/`length` that disagrees is refused as `GridVariableTypeMismatch`, and a structured or collection variable as `GridVariableTypeUnsupported`. An undeclared variable needs `basicType` (and `length` for Numeric/Character/VarChar/LongVarChar, `decimals` for Numeric), otherwise `GridVariableTypeRequired`; `readOnly` (default true) can be set to false. A dryRun returns the PatternInstance version token and changes nothing; a write needs it as `baseVersion` and succeeds (`WwpGridVariableAdded`) only when the re-read PatternInstance holds the column in place and the projected parent WebForm holds the variable as a new column of the grid control named after that grid; otherwise `WwpProjectionNotConfirmed` (with `webFormProjection`) and the snapshots are restored unless `rollbackOnFailure=false`. `variableReference` (`GUID-Name`) is no longer needed or used - the SDK gives a variable no GUID, so the old lookup found no declared variable (`list` answered `variables: []`, #638) - and one that still arrives must be the name or end with `-<name>`.\n\n" +
                "- `add_grid` — add an SDT grid with `collection` (`&Lines`), `sdt`, `containerName`, `columns` (items or `{item, description}`), optional `deleteAction` and `gridName` (default `Grid`, or `Grid<Collection>` when `Grid` is taken, so a second SDT grid never repeats the projected `Grid*` controls; a taken name is refused). Omit collection/sdt for a variable grid: `gridName` defaults to Grid, `columns` are `{variable, basicType, length, decimals, description, readOnly}`. Numeric/string types require length; readOnly defaults true. Load rows in Grid.Load with Load. Preview, reread, projection and rollback guards apply to both modes.\n" +
                "- `add_user_action` — with `callObject` (`Name` or `Type:Name`), optional `popup` and ordered `parameters`, the form button that opens another object; it has no derived `Do<actionName>` event and cannot be combined with `procedure`. `containerName` may be a path of named ancestors (`General/Table/Actions`) when a bare name repeats across tabs.\n" +
                "- `set_combo_properties` — configure the DVelop combo of one attribute: `attribute` plus `properties` with `Parameters` (array of expressions or a comma-separated string), `LoadDataDynamically` (boolean) and `ConditionsDynamicAttsOrVars` (attribute/variable names, array or `;`-separated). The SDK names are `controlInputDPParameters`, `controlLoadDynamically` and `conditionDynAtts`; any other key (for example `controlLoadDataDynamically`) is refused as `UnknownComboProperty`, because the pattern deserializer discards XML attributes outside its specification on save. `dryRun` runs each value through the SDK converters and returns requested/before/after per property without touching the instance. A write needs `baseVersion`, uses the Pattern SDK change command, re-reads the whole instance freshly, projects the parent WebForm through the WorkWithPlus build process and, on any divergence, restores the exact snapshots and confirms the restore by re-reading their hashes (`rollbackVerified`). It never sets `controlType`/`controlInputDS`: the attribute must already be a Data Provider combo. `containerName` disambiguates an attribute that appears twice.\n" +
                "- `regenerate_derived` — rebuild, as one unit, the objects a WorkWithPlus instance derives (the `LoadDVCombo<Trn>` helper, the WW/DS/export family) and the parent: after an edit changes how the instance calls a helper, the helper keeps the old `parm`/Variables until the engine rebuilds it, while the parent already calls the new shape. `dryRun` lists the host, the parent and every derived object with its `versionToken`, which ones are `helpers` (derived procedures something calls), the current call contract per helper (argument count, order, names and declared types, position by position) and a paste-ready `expectedVersions` map keyed `Type:Name`. A write needs that map and refuses with `StaleObject` (listing `staleObjects`) when any object moved. It writes every part to the snapshot store, rebuilds through `PatternEngine.ApplyPattern`, re-reads everything freshly and requires: the PatternInstance unchanged, only helpers changed when `scope` is `helpers` (default; `all` accepts any derived object), and no helper left disagreeing with a caller (`contractConsistency`). Any failure restores every object from the captured text and reports `rollbackVerified` only when a fresh re-read matches; objects the engine removed cannot be restored and are reported. Never runs Specify, Generate, Build or Reorg. `genexus_apply_pattern reapply=true` on an existing WorkWithPlus instance re-projects the parent only; it does not rebuild these objects.\n" +
                "- `list_tabs` / `tab_schema` — read-only: the instance's tabs (kind, position, key attributes, and the attributes all tabs of a kind share) and the pattern's own schema for `kind` grid|tabular|webcomponent; a missing pattern definition is a typed error, never an empty schema.\n" +
                "- `replace_web_component_with_user_action` — use the U16 Patterns SDK to replace one existing form-level WebComponent with a UserAction DropDownComponent at an explicit path. The operation preserves the referenced Gxobject, snapshots the complete PatternInstance and parent projection, saves through the native element commands, re-reads, and rolls back on divergence.\n\n" +
                "There is no typed action for the DVelop Combo insert prompt: add, replace or remove the `<prompt>` child of an `<attribute>`, and reorder leaf elements inside a container, through `genexus_edit part=PatternInstance` / `genexus_io import_part` (see the `genexus_edit` help, \"Editing pattern parts\"); moving a leaf control into a table is `move_control`.\n\n" +
                "- `settings_templates` includes embedded Settings templates and separate WorkWithPlus for Web Template objects linked to Settings/Main. `guid` identifies Settings; `template=wwp:<guid>` selects a separate template. Use returned paths, offset/limit, and the same baseVersion on subsequent pages.\n" +
                "- `settings_read` returns separate templates' stored XML attributes; offset=0, limit=0 also includes the exact XML. WWP default resolvers are not invoked. Embedded templates retain the SDK property projection.\n" +
                "- `settings_edit` with dryRun=true previews one property without mutation. Separate templates support an existing table themeClass only; textEdit preserves every character outside that attribute value. Metadata is protected. Real saves remain refused with SettingsIsolationUnverified.\n" +
                "For instance writes, preview with `dryRun`, pass the returned token as `baseVersion`, `expectedVersion`, or `versionToken`, and persist only after reviewing the typed diff. Instance writes require exact snapshots, re-read the PatternInstance, verify the parent WebForm projection, and roll back on divergence when `rollbackOnFailure` is true. No Specify, Generate, Build, Rebuild, compilation, reorganization, publication, execution, or tests are implicit.\n" +
                "Example: `{ action: 'add_user_action', name: 'WorkWithPlusImpressaoConfiguracao', containerName: 'TableActions', actionName: 'BaixarConfiguracao', caption: 'Baixar Configuração', dryRun: true }`. Run again with `dryRun: false` to persist after reviewing the diff; the response includes the re-read form container and derived event.\n",
            ["genexus_workwith"] =
                "# genexus_workwith\n\n" +
                "Typed authoring and removal of actions, action parameters and Selection filter attributes for standard WorkWith (WorkWith for Web) pattern instances. Preserves strict boundary with WorkWithPlus (genexus_wwp).\n\n" +
                "## Actions\n" +
                "- `list_actions` — read the current tabs and ordered actions (name, caption, procedure, parameters, condition) on the standard WorkWith instance. The response reports `observedSource` (see Verification below).\n" +
                "- `add_action` — author a typed action with Procedure call, ordered parameters, condition expression, and caption on a target tab (default `General`).\n" +
                "- `remove_action` — remove a typed action by name from a target tab with post-removal verification.\n" +
                "- `list_filters` — read the Selection filter attributes (`name`, `description`, `domain`, `default`, `variableName`) and conditions of one Level. Read policy: the native WorkWith SDK is read first; when that surface is unavailable the PatternInstance XML is read instead (read-only). Both readers report `default` as a string, `\"\"` when unset. The response reports the `level` that was used and `observedSource` (see Verification below).\n" +
                "- `add_filter_attribute` — author a typed filter attribute (`attribute`, optional `description`, `domain` as the name or GUID of a KB Domain, `default`, `conditions`) on the Selection filter of one Level. Native SDK write only: there is no XML fallback for filter writes; a missing native surface is refused with WorkWithSdkUnavailable and an SDK exception with WorkWithFilterAuthoringFailed. Requires an existing `filter` node (WorkWithFilterNotPresent otherwise; create it in the GeneXus IDE).\n" +
                "- `remove_filter_attribute` — remove a typed filter attribute (`attribute`, accepted with or without a leading `&`; the name is normalized before comparing) from the Selection filter of one Level, together with only the conditions listed in `removeConditions`. Native SDK write only: the typed FilterElement exposes no removal member, so the write operates the native Attributes/Conditions collections; there is no XML fallback for filter writes, a missing native surface is refused with WorkWithSdkUnavailable and an SDK exception with WorkWithFilterAuthoringFailed. An attribute that is not on the filter is FilterAttributeNotFound.\n\n" +
                "## Safety, Concurrency, and Validation Rules\n" +
                "- `dryRun: true` previews the planned action and reports explicit validation limits without persisting changes to the KB.\n" +
                "- Action name must be a valid identifier and unique within the target tab.\n" +
                "- Target Procedure must exist in the Knowledge Base and be of type Procedure.\n" +
                "- Validation limits: pre-validation verifies tab existence, action name uniqueness, and Procedure existence/type. Parameter arity against the Procedure `parm()` rule is checked when known (divergence is refused with code ArityMismatch in both dryRun and write); condition/parameter expressions and types are not compiled or evaluated.\n" +
                "- Concurrency: operations use target-scoped mutex locking and do not accept or check optimistic concurrency version tokens.\n" +
                "- Filter attribute rules: `attribute` must be a valid identifier, optionally prefixed with `&` (convention: pass the name without `&`, e.g. `CustomerName`, and reference the variable as `&CustomerName` inside conditions). The name is stored as given and is not validated against the KB. `default` is the pattern schema's `default` field (the typed `FilterAttributeElement.Default`): stored, not validated — the expression is not compiled or checked against the attribute/variable type, and an omitted or blank `default` writes nothing. Filter conditions are not compiled or evaluated; an empty condition is refused with FilterConditionEmpty and a condition repeated in the request or already present on the filter is refused with FilterConditionDuplicate.\n" +
                "- Filter `domain`: resolved against the KB Domains by name or GUID (the `{guid}-Name` form is accepted too); a value that does not resolve is refused with FilterDomainNotFound, naming what was tried. A resolved Domain is applied through the typed `FilterAttributeElement.Domain` reference, which the SDK persists as `reference(Domain)` (`{guid}-Name` in the PatternInstance XML); the `DomainName` string setter is only a fallback on SDK builds that expose one (GeneXus 18 exposes it read-only). The schema applies `domain` to variables only: the `&` prefix is not the discriminator, the plain name is looked up as a KB Attribute instead. When it names an Attribute the write still proceeds and the plan and receipt carry `domainAdvisory` (same shape as `signatureAdvisory`: the facts, `appliesToVariable: false` and a `warning`); a variable target reports `appliesToVariable: true` without a warning. `domainResolution` reports the requested value, the resolved name/GUID, how it resolved and, on the receipt, `appliedThrough` and `persistedFormat`. `list_filters` keeps reporting the plain Domain name in `domain` and the receipt verifies against that name, so a request by GUID is verified by its resolved name.\n" +
                "- Filter removal rules: `removeConditions` lists the exact texts of the conditions to remove (case-sensitive comparison); a text repeated in the request is refused with FilterConditionDuplicate, a listed text absent from the filter is FilterConditionNotFound, and every exact occurrence of a listed text on the filter is removed. Conditions not listed are never removed: when one still references the variable (`&Name` as a whole token outside string literals and comments; text that cannot be analyzed counts as a reference) the removal is refused with FilterAttributeReferencedByConditions listing them, and a neighbor filter attribute whose default references the variable is refused with FilterAttributeReferencedByAttributeDefault. Bare attribute names, member accesses and literal or comment text are reported as incidental mentions, not references. Only the filter's conditions and the neighbor attribute defaults are checked; references in the WebForm, Events or Rules of derived objects are not verified, and the plan and receipt declare it under `references.notVerified`. The filter node and its attributes/conditions containers are never removed.\n" +
                "- Level disambiguation (filters): with one Level `level` is optional; with two or more Levels it is required and its absence is refused with FilterLevelAmbiguous listing the candidates; an unknown `level` is FilterLevelNotFound; a Level without a selection node is WorkWithSelectionMissing.\n" +
                "- Verification: on save, the action receipt rereads the tab actions and compares all fields (name, caption, procedure, condition, ordered parameters) to distinguish requested inputs from observed state. The filter receipt rereads the Level's filter, compares name, the requested conditions and each of description, domain (the resolved Domain name) and default that the request supplied (`verification.fieldsCompared` lists them; an omitted field is never compared against the reader's `\"\"`), and reports `verified` only for that scope; a divergence is refused with VerificationMismatch. Both receipts copy the reader actually used: `verification.observedSource` (post-save reread) and `verification.preCheckSource` (pre-write duplicate check) are `in_memory_instance_reread` when the typed WorkWith instance was read, or `xml_projection` when the PatternInstance XML was read instead, in which case `observedSourceReason` / `preCheckSourceReason` names the cause (`native_sdk_unavailable`, `native_instance_absent`, `native_levels_absent`, `native_read_failed`) and `verificationScope` says so. `list_actions` and `list_filters` report `observedSource` the same way. An XML projection is a read of the same in-memory part, not proof of persistence. The removal receipt rereads the Level's filter and compares field by field: the removed attribute and the listed conditions must be absent, every neighbor attribute keeps its name, description and domain in order, and every preserved condition text comes back in order; a divergence is VerificationMismatch, and a reread that fails after Save keeps the `saved`/`persisted`/`verified` trio with `verified: false` and the reason (code WorkWithFilterAttributeRemovedUnverified) instead of claiming a verified removal.\n" +
                "- Derived WebComponent regeneration: persisting an action or filter updates the WorkWith instance definition; receipts declare `derivedObjectRegeneration: \"not_guaranteed\"`. On GeneXus 18/17, derived objects (e.g. `<Trn>General` or Selection WebPanels) may require IDE Apply or build to re-project into the WebForm.\n" +
                "- Persistence evidence (declared limit): every write receipt (`add_action`, `remove_action`, `add_filter_attribute`) carries `persistenceEvidence` with `rereadOf: received_in_memory_instance`, `independentPersistedReread: false` and `provesDurability: false`. `saved`/`persisted` mean the SDK Save completed and `verified` means the post-save reread of the received in-memory instance matched the request; none of them re-opens the persisted definition from the model store, and none is proof that the change survives a Worker restart or is visible in the GeneXus IDE. To prove durability, run `scripts/workwith_persistence_smoke.ps1` against a disposable WorkWith KB: it writes, restarts the Worker with `genexus_worker_reload`, and rereads with `list_filters`/`list_actions` on the new Worker.\n" +
                "- Route and default normalization: receipts report `route` (`native-sdk` or `xml-fallback` for actions; always `native-sdk` for filters) and `verificationScope`. Native WorkWith SDK serialization normalizes pattern defaults (such as page=\"<default>\" to concrete values) upon save. The instance stays functional and its pattern identity, tabs and actions are intact, but a materialized attribute becomes an explicit instance override and will no longer follow a later change to the pattern template default. The XML fallback preserves existing pattern XML defaults verbatim without normalization.\n\n" +
                "Example: `{ action: 'add_action', name: 'Customer', tab: 'General', actionName: 'PrintStatement', caption: 'Print Statement', procedure: 'procPrintCustomer', parameters: ['CustomerId', '\"PDF\"'], condition: '&CustomerActive', dryRun: true }`.\n" +
                "Example: `{ action: 'remove_action', name: 'Customer', tab: 'General', actionName: 'PrintStatement', dryRun: true }`.\n" +
                "Example: `{ action: 'list_filters', name: 'Customer' }`.\n" +
                "Example: `{ action: 'remove_filter_attribute', name: 'Customer', attribute: 'CustomerName', removeConditions: ['CustomerName like &CustomerName when not &CustomerName.IsEmpty();'], dryRun: true }`.\n" +
                "Example: `{ action: 'add_filter_attribute', name: 'Customer', attribute: 'CustomerName', description: 'Customer Name', conditions: ['CustomerName like &CustomerName when not &CustomerName.IsEmpty();'], dryRun: true }`.\n" +
                "Example: `{ action: 'add_filter_attribute', name: 'Order', attribute: 'OrderDate', description: 'Order Date', default: 'Today()', conditions: ['OrderDate >= &OrderDate when not &OrderDate.IsEmpty();'], dryRun: true }`.\n"
        };

        internal static string? Get(string toolName)
        {
            if (string.IsNullOrWhiteSpace(toolName)) return null;
            return Get(toolName, McpRouter.FindToolDefinitionForHelp(toolName));
        }

        internal static string? Get(string toolName, JObject? definition)
        {
            if (string.IsNullOrWhiteSpace(toolName)) return null;

            string canonical = toolName;
            string? curated = null;
            if (_helpTexts.TryGetValue(toolName, out var text))
            {
                curated = text + ContextLeaseContract + OperationClassifier.BuildHelpContract(toolName);
            }
            else if (McpRouter.TryRewriteLegacyTool(toolName, null, out var rewritten, out _)
                && _helpTexts.TryGetValue(rewritten, out var canonicalText))
            {
                canonical = rewritten;
                curated = canonicalText + ContextLeaseContract + OperationClassifier.BuildHelpContract(canonical);
            }

            if (definition == null) return curated;

            string description = definition["description"]?.ToString() ?? string.Empty;
            string schema = definition["inputSchema"]?.ToString(Formatting.Indented) ?? "{}";
            string heading = curated ?? $"# {canonical}\n";
            return heading
                + "\n\n## Complete tool definition\n\n"
                + "### Description\n\n" + description + "\n\n"
                + "### Input schema\n\n```json\n" + schema + "\n```\n";
        }

        internal static System.Collections.Generic.IReadOnlyCollection<string> KnownTools => _helpTexts.Keys;

        // Friction 2026-05-22 #62: gotcha doc resource. Every warning/lint
        // envelope carries docUrl=genexus://kb/tool-help/gotchas/<code>; the
        // agent fetches the long-form here. Returns a per-code body when
        // known, a generic stub otherwise so callers always get a payload.
        private static readonly Dictionary<string, string> _gotchaTexts = new(System.StringComparer.OrdinalIgnoreCase)
        {
            ["LintKbCharsetLossy"] =
                "# LintKbCharsetLossy\n\n" +
                "**Severity:** Warning.\n\n" +
                "Content contains characters outside the KB's WIN1252 charset. At runtime GeneXus will render those characters as `?`.\n\n" +
                "## Fix\n" +
                "- Replace with ASCII / latin-1 equivalents (`✓` → `OK`, `⧖` → `[wait]`).\n" +
                "- Or change the KB's `NLS_CHARACTERSET` to a UTF-8 variant if you need full unicode.\n",
            ["LintSpc0150ForEachAttributeWrite"] =
                "# LintSpc0150ForEachAttributeWrite\n\n" +
                "**Severity:** Warning (preflight — write succeeds, build will fail).\n\n" +
                "WebPanel Events source has an attribute assignment (no leading `&`) inside a `For each` / `endfor` block. GeneXus will fail the build with `spc0150 — Attribute cannot be assigned in this context`.\n\n" +
                "## Fix\n" +
                "Move the offending logic into a Procedure. Use the recipe:\n\n" +
                "```\ngenexus_recipe { name: 'extract_to_procedure' }\n```\n",
            ["GotchaGxButtonHtmlFormCustomEvent"] =
                "# GotchaGxButtonHtmlFormCustomEvent\n\n" +
                "`gxButton` with a custom `OnClickEvent` inside `<Form type=\"html\">` compiles but the HTML generator wires `data-gx-evt=5` (Enter) regardless. Custom events do not fire.\n\n" +
                "## Fix\n" +
                "- Use `<gxBitmap eventGX=\"'EventName'\" />` styled as a button, OR\n" +
                "- Move the control to `<Form type=\"layout\">` with `<action onClickEvent=\"'EventName'\" />`.\n",
            ["GotchaGxAttributeHtmlFormDiscreteReadOnly"] =
                "# GotchaGxAttributeHtmlFormDiscreteReadOnly\n\n" +
                "`gxAttribute` with `ControlType=\"Radio Button\"` or `\"Combo Box\"` inside `<Form type=\"html\">` renders disabled (the generator emits `disabled=\"\" class=\"gx-disabled\"`). `ReadOnly=\"False\"` and `Enabled=\"True\"` are ignored on this generator path.\n\n" +
                "## Fix\n" +
                "- Move the control to `<Form type=\"layout\">` (WWP table pattern), OR\n" +
                "- Render via a User Control, OR\n" +
                "- Emit raw `<input type=\"radio\">` inside a `gxTextBlock Format=\"HTML\"` block + JS wiring back to a hidden default-ControlType gxAttribute.\n",
            ["GotchaGxAttributeMissingDataField"] =
                "# GotchaGxAttributeMissingDataField\n\n" +
                "`gxAttribute` has neither `AttID` nor `DataField`. The control renders but binds to nothing; `FixWebFormData` silently keeps it so the missing binding masks the problem.\n\n" +
                "## Fix\n" +
                "Add `AttID=\"var:N\"` or `DataField=\"<attributeName>\"` so the control binds to a value.\n",
            ["GotchaUnknownControlType"] =
                "# GotchaUnknownControlType\n\n" +
                "`gxAttribute ControlType=\"...\"` is not a value the SDK recognizes (often a typo: `RadioButton` for `Radio Button`). The generator silently falls back to `Edit`.\n\n" +
                "## Valid ControlType values\n" +
                "Edit, Text Box, Combo Box, Radio Button, Check Box, Calendar, Image, Picture, Hyperlink, Button, Static, Description, Embedded Page, Dynamic Combo Box, List Box, Multi Selection List Box, Textarea, Password.\n",
            ["GotchaWebComponentMissingObjectCall"] =
                "# GotchaWebComponentMissingObjectCall\n\n" +
                "`gxEmbeddedPage` / `gxWebComponent` has no `ObjectCall` attribute → runtime renders an empty `<div>`.\n\n" +
                "## Fix\n" +
                "Add `ObjectCall=\"<ComponentName>.Create()\"` (or equivalent factory call).\n",
            ["GotchaHtmlFormatScriptStripped"] =
                "# GotchaHtmlFormatScriptStripped\n\n" +
                "`gxTextBlock Format=\"HTML\"` with `<script>`, `<iframe>`, or `<img onerror=...>` inside the CDATA. The GeneXus HTML generator escapes these tags so they render as literal text — your JS will NOT run.\n\n" +
                "## Fix\n" +
                "Use `<body onmousedown=\"...\">` + `addEventListener` for runtime JS injection. Inline event attributes on raw HTML elements inside `Format=\"HTML\"` blocks (e.g. `<input type=\"radio\" onclick=\"...\">`) ARE preserved — only block-level `<script>` / `<iframe>` / `img onerror` patterns are escaped.\n",
            ["GotchaCellOutsideTable"] =
                "# GotchaCellOutsideTable\n\n" +
                "`<cell>` or `<row>` with no `<table>` ancestor — the generator wraps silently or drops the element. Layout structure may be malformed at runtime.\n\n" +
                "## Fix\n" +
                "Wrap the element in a `<table>...<tbody>...</tbody></table>` hierarchy.\n",
            ["GotchaDuplicateControlName"] =
                "# GotchaDuplicateControlName\n\n" +
                "Two elements share the same `id` / `Name`. The SDK auto-renames the duplicates via `GetUniqueName` on save — any caller reference (event handler, JS, parent layout) that pointed at the renamed control breaks silently.\n\n" +
                "## Fix\n" +
                "Make each `id` unique. Suffix logically-related controls (`Btn1`, `Btn2`, ...).\n",
            ["GotchaGridConditionIgnored"] =
                "# GotchaGridConditionIgnored\n\n" +
                "A `<condition>` child (or a `condition` / `conditions` / `where` attribute) on a `<grid>` or `<simplegrid>` of a layout form. It is not part of the layout format: the SDK drops it, so a write that carries it does not keep those Conditions. With `mode=full` and the default verification the write fails verification, and the receipt's `saved` / `persisted` report only the commit of the layout the SDK kept (`persistedVerified: false` is the verdict on the content). A later read shows the grid without the node.\n\n" +
                "## Fix\n" +
                "The Conditions of a grid (and of a Dynamic Combo Box) are its `ControlWhere` property, also accepted as `Conditions` or `Condition`:\n" +
                "1. `genexus_properties action=get control=<grid> propertyName=ControlWhere` returns the current expression and a `versionToken`.\n" +
                "2. `genexus_properties action=set control=<grid> propertyName=ControlWhere value=<expression> expectedVersion=<versionToken> rollbackOnFailure=true` writes it; `dryRun=true` validates first.\n" +
                "`control` is the control name, its GUID `id` from `genexus_inspect` (bare, or as `<element>:<guid>` with the control's own element), `att:<id>` or the attribute name. The `id` of a control of a layout that a pattern generates (WorkWithPlus) changes on every read: use its name. The effect of a grid's `ControlWhere` on the generated page is not verified by these tools (it needs a build).\n",
            ["GotchaIdeObjectOpenInEditor"] =
                "# GotchaIdeObjectOpenInEditor\n\n" +
                "**Severity:** Critical Warning / Concurrency Hazard.\n\n" +
                "The object is currently open in an active editor tab in the running GeneXus IDE. " +
                "If the developer presses Ctrl+S (Save) in the GeneXus IDE, their in-memory tab state will silently overwrite the changes made out-of-process by MCP (Last-Write-Wins hazard).\n\n" +
                "## Fix\n" +
                "- In the GeneXus IDE, close the open object tab WITHOUT saving, or choose \"Reload\" when prompted.\n" +
                "- Or use `concurrencyPolicy: 'fail_if_open'` in `genexus_edit` to prevent writes while the object is open in the IDE.\n" +
                "\n## Reload prompts\n" +
                "After each write MCP nudges the IDE message pump so it notices the change. Nudges are coalesced per object (at most one per 30 s), so a burst of writes to the same object raises at most one \"modified, reload?\" prompt from the MCP side instead of one per write. Answer it once with Reload.\n",
            ["GotchaIdeActiveOnKb"] =
                "# GotchaIdeActiveOnKb\n\n" +
                "**Severity:** Notice / Informational.\n\n" +
                "GeneXus IDE is currently running and has this Knowledge Base open. " +
                "While the specific target object does not appear to be currently open in an active editor tab, keep in mind that concurrent edits in the IDE and MCP can cause conflicts.\n\n" +
                "## Fix\n" +
                "- Ensure any open tabs in the GeneXus IDE are closed or reloaded after external MCP writes.\n" +
                "- Review GeneXus IDE prompts if an external reload prompt appears.\n"
        };

        internal static string GetGotchaHelp(string code)
        {
            if (!string.IsNullOrWhiteSpace(code) && _gotchaTexts.TryGetValue(code, out var text))
                return text;
            // Generic stub so the agent always gets a 200. The code itself is the strongest
            // grep target; the agent can fall back to the message text on the warning.
            return $"# {code}\n\nNo long-form documentation is registered for this code yet. " +
                   "Inspect the `message` / `workaround` fields on the warning envelope — those carry the actionable guidance.\n";
        }

        internal static System.Collections.Generic.IReadOnlyCollection<string> KnownGotchaCodes => _gotchaTexts.Keys;
    }
}
