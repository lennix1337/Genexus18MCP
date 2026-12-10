using System;
using System.Collections.Generic;
using System.Globalization;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using GxMcp.Common.SharedHost;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;

namespace GxMcp.Gateway
{
    partial class Program
    {
        private static void StartWorker(Configuration config)
        {
            _kbResolver = new KbResolver(config);
            _workerPool = new WorkerPool(config);
            var pool = _workerPool;
            pool.SessionCountForKey = key => CountSessionsForPoolKey(pool, key);
            _workerPool.WorkerSideActivity = alias =>
                JobRegistry.HasLiveJobOnWorker(alias)
                || _pendingRequests.Values.Any(p => string.Equals(p.WorkerAlias, alias, StringComparison.OrdinalIgnoreCase));
            _workerPool.OnRpcResponseWithContext += HandleWorkerResponse;
            _workerPool.OnWorkerStarted += kb =>
            {
                // An idle exit keeps the Gateway alive. Every replacement, including
                // lazy acquire and explicit reopen, needs its own warm-cache refresh.
                InvalidateIndexStateForKb(kb.NormalizedAlias);
                ResetIndexBootstrapForAlias(kb.NormalizedAlias);
                TriggerIndexBootstrapOnce(kb.NormalizedAlias);
            };
            _workerPool.OnWorkerExited += (kb, stopReason) => {
                string alias = kb.NormalizedAlias;
                int aborted = 0;
                foreach (var kvp in _pendingRequests.ToArray())
                {
                    if (!string.Equals(kvp.Value.WorkerAlias, alias, StringComparison.OrdinalIgnoreCase))
                        continue;
                    string id = kvp.Key;
                    if (_pendingRequests.TryRemove(id, out var pending))
                    {
                        if (stopReason == WorkerStopReason.GatewayShutdown)
                        {
                            pending.CompletionSource.TrySetCanceled();
                            aborted++;
                            continue;
                        }
                        bool delivered = pending.Worker == null || !pending.Worker.IsCommandUndelivered(id);
                        // RFC #854: a request bound to a shared Worker gets SHARED_WORKER_RESTARTED
                        // (not-delivered, or delivered-unanswered with retryable from its
                        // Operation_Class). Isolated Workers keep the Issue #692 error; an
                        // undelivered command is re-sent in both modes.
                        var exitError = pending.Worker?.IsSharedWorker == true
                            ? BuildWorkerExitError(kb.Alias, stopReason, delivered, sharedWorker: true,
                                pending.WorkerMethod, pending.WorkerAction, config.EffectiveSharedHost.QueueWaitMs, pending.Worker?.LastExitCode)
                            : BuildWorkerExitError(kb.Alias, stopReason, delivered, pending.Worker?.LastExitCode);
                        _operationTracker.MarkFailedByRequest(id, exitError["message"]!.ToString());
                        var errorJson = new JObject
                        {
                            ["jsonrpc"] = "2.0",
                            ["id"] = id,
                            ["error"] = exitError
                        }.ToString(Formatting.None);
                        pending.CompletionSource.TrySetResult(errorJson);
                        aborted++;
                    }
                }
                Log($"Worker for KB '{kb.Alias}' exited. Aborted {aborted} pending request(s) bound to it.");

                // v2.6.8: eager respawn. Without this, the next tool call paid the
                // ~10–15s cold-start latency inline — long enough for short-timeout
                // MCP clients (VS Code Codex) to close the transport entirely.
                // Fire-and-forget: failures are logged but don't propagate; the
                // lazy path in WorkerPool.AcquireAsync still works as a fallback.
                // Skip eager respawn for intentional/planned exits.
                if (stopReason == WorkerStopReason.IdleTimeout ||
                    stopReason == WorkerStopReason.GatewayShutdown ||
                    stopReason == WorkerStopReason.BusyReject ||
                    stopReason == WorkerStopReason.ExplicitClose ||
                    stopReason == WorkerStopReason.CapacityEviction ||
                    stopReason == WorkerStopReason.PlannedReload ||
                    stopReason == WorkerStopReason.SdkCompatibilityRejected)
                {
                    Log($"[Respawn] Skipped eager respawn for KB '{kb.Alias}' — stop reason: {stopReason}.");
                    return;
                }
                if (IsEagerRespawnSuppressed())
                {
                    Log($"[Respawn] Skipped eager respawn for KB '{kb.Alias}' — planned exit in progress.");
                    return;
                }
                if (pool.TryGetStartupFailure(alias, out var startupFailure))
                {
                    Log($"[Respawn] Startup failed for KB '{kb.Alias}': {startupFailure.Diagnostic}. Reopen or reload after correcting the cause.");
                    return;
                }
                var respawnPool = _workerPool;
                var respawnCancellation = _respawnTestCancellation.Token;
                Task.Run(async () =>
                {
                    // issue #26 P1: retry the respawn a few times with backoff instead of
                    // giving up after a single throw. A transient spawn failure used to
                    // leave the pool with no worker AND no process coming up, while whoami
                    // kept reporting "respawning" forever (nothing was). On final failure we
                    // record it so health can report the truth.
                    const int maxAttempts = 3;
                    Exception? lastEx = null;
                    for (int attempt = 1; attempt <= maxAttempts; attempt++)
                    {
                        if (respawnCancellation.IsCancellationRequested) return;
                        try
                        {
                            var ctSrc = new CancellationTokenSource(TimeSpan.FromSeconds(30));
                            // WorkerPool detaches the exited entry before raising this
                            // event. Do not remove by alias here: a concurrent AcquireAsync
                            // may already have installed a healthy replacement.
                            await respawnPool!.AcquireAsync(kb, ctSrc.Token).ConfigureAwait(false);
                            _respawnFailures.TryRemove(kb.NormalizedAlias, out _);
                            Log($"[Respawn] Replacement worker spawned for KB '{kb.Alias}' (attempt {attempt}).");
                            return;
                        }
                        catch (Exception ex)
                        {
                            lastEx = ex;
                            Log($"[Respawn] Attempt {attempt}/{maxAttempts} to respawn worker for KB '{kb.Alias}' failed: {ex.Message}");
                            if (attempt < maxAttempts)
                            {
                                try
                                {
                                    if (respawnCancellation.IsCancellationRequested) return;
                                    if (RespawnDelayForTest != null)
                                        await RespawnDelayForTest(TimeSpan.FromSeconds(attempt)).ConfigureAwait(false);
                                    else
                                        await Task.Delay(TimeSpan.FromSeconds(attempt)).ConfigureAwait(false);
                                }
                                catch { }
                            }
                        }
                    }
                    _respawnFailures[kb.NormalizedAlias] = (DateTime.UtcNow, lastEx?.Message ?? "unknown");
                    Log($"[Respawn] Fast respawn for KB '{kb.Alias}' failed after {maxAttempts} attempts; entering slow background retry (every 60s).");

                    // Slow self-heal instead of a dead-end. The old behavior gave up here and
                    // left the KB stuck in respawn_failed until a manual genexus_worker_reload.
                    // Keep retrying on a long interval so a transient cause (host under load,
                    // an IDE holding the KB, a brief file lock) recovers on its own. Bounded at
                    // ~30 min so a genuinely unspawnable worker can't loop forever, and it bails
                    // early if a worker came up by any path or the gateway is shutting down.
                    for (int slow = 1; slow <= 30; slow++)
                    {
                        if (respawnCancellation.IsCancellationRequested) return;
                        try { await Task.Delay(TimeSpan.FromSeconds(60), _gatewayLifetime.Token).ConfigureAwait(false); }
                        catch { return; } // gateway shutting down
                        if (IsEagerRespawnSuppressed()) return;
                        if (_workerPool!.TryGet(kb.NormalizedAlias) != null)
                        {
                            _respawnFailures.TryRemove(kb.NormalizedAlias, out _);
                            return;
                        }
                        try
                        {
                            var slowCts = new CancellationTokenSource(TimeSpan.FromSeconds(30));
                            try { respawnPool!.DropLiveEntry(kb.NormalizedAlias); } catch { }
                            await respawnPool!.AcquireAsync(kb, slowCts.Token).ConfigureAwait(false);
                            _respawnFailures.TryRemove(kb.NormalizedAlias, out _);
                            Log($"[Respawn] Slow-retry respawn succeeded for KB '{kb.Alias}' (retry {slow}).");
                            return;
                        }
                        catch (Exception ex)
                        {
                            _respawnFailures[kb.NormalizedAlias] = (DateTime.UtcNow, ex.Message);
                            Log($"[Respawn] Slow-retry {slow}/30 for KB '{kb.Alias}' failed: {ex.Message}");
                        }
                    }
                    Log($"[Respawn] Slow retry exhausted for KB '{kb.Alias}' (~30 min). whoami reports respawn_failed. Recovery: genexus_worker_reload mode=soft force=true.");
                });
            };
        }

        // The Worker's build output is a SINGLE net48 EXE assembly: GxMcp.Worker.csproj sets
        // OutputType=Exe, so no GxMcp.Worker.dll exists in bin/ or in publish/worker/ — the
        // exe IS the assembly. An earlier revision listed that dll in requiredFiles, which made
        // mode=hard fail on 100% of calls, and not cleanly: the guard runs inside the drain
        // window, so the old worker had already been stopped and entry.Worker cleared by the
        // time it threw. Fail loudly is still the right behaviour — it just has to name files
        // that can exist.
        private static readonly string[] RequiredWorkerSwapFiles =
        {
            "GxMcp.Worker.exe",        // the assembly itself
            "GxMcp.Worker.exe.config", // binding redirects + SDK probing; the swapped worker will not resolve the SDK without it
        };

        // Copied only when present. The .dll entry is forward-compat for the day the Worker
        // becomes a library; it does not exist today and its absence is not an error.
        // The Events audit manifests (config/events-*-audit.json) travel with the Worker: it refuses the isolated
        // Events save when the copy beside it is missing or differs from the embedded one, so a swapped Worker needs them.
        private static readonly string[] OptionalWorkerSwapFiles =
        {
            "GxMcp.Worker.pdb",
            "GxMcp.Worker.dll",
            "events-u16-wwp16.2-189158-audit.json",
            "events-u16-wwp16.2-189513-audit.json",
            "events-u16-wwp16.2-189552-audit.json",
            "events-u16-wwp16.2-audit.json",
            "events-u16-wwp16.2-189647-audit.json",
            "events-u16-wwp16.2.1-189647-audit.json",
            "events-u16-wwp16.2.2-189647-audit.json",
            "events-u11-wwp16.1-audit.json",
            "events-u10-audit.json",
        };

        /// <summary>
        /// Validates a hard-reload source directory WITHOUT touching the running worker, so a
        /// bad sourceDir is rejected before anything is drained. Call this ahead of the drain;
        /// CopyWorkerBinaries re-checks as defence in depth.
        /// </summary>
        internal static void ValidateWorkerBinarySwapSource(string? sourceDir)
        {
            if (string.IsNullOrWhiteSpace(sourceDir) || !System.IO.Directory.Exists(sourceDir))
            {
                throw new InvalidOperationException(
                    $"Worker binary swap source directory is unavailable (sourceDir='{sourceDir ?? "<null>"}').");
            }

            foreach (var file in RequiredWorkerSwapFiles)
            {
                if (!System.IO.File.Exists(System.IO.Path.Combine(sourceDir!, file)))
                {
                    throw new InvalidOperationException(
                        $"Worker binary swap source is missing required file '{file}' (sourceDir='{sourceDir}').");
                }
            }
        }

        // mode=hard worker-binary swap. Called from DrainAndReplaceAsync's post-drain hook —
        // old worker has exited (exe unlocked) and eager respawn is suppressed, so the copy is
        // race-free (this is what the old best-effort path lost against the respawn). Copies
        // only the GxMcp.Worker.* assembly files; the dependency DLLs already sit in targetDir.
        private static void CopyWorkerBinaries(string sourceDir, string? targetDir)
        {
            ValidateWorkerBinarySwapSource(sourceDir);
            if (string.IsNullOrWhiteSpace(targetDir))
            {
                throw new InvalidOperationException(
                    $"Worker binary swap target directory is unresolved (sourceDir='{sourceDir}').");
            }

            // sourceDir == the running worker's own directory is a self-swap: the bytes are
            // already in place, so there is nothing to do. It must be a no-op rather than a
            // copy, because copying a file onto itself throws a sharing violation once the
            // outgoing worker still holds the exe handle — observed live as "The process
            // cannot access the file ... GxMcp.Worker.exe because it is being used by another
            // process", which failed the reload AFTER the drain and left the KB with no worker.
            if (IsSameDirectory(sourceDir, targetDir))
            {
                Log($"[Gateway] worker_reload source and target are the same directory; nothing to swap: {targetDir}");
                return;
            }

            int copied = 0;
            foreach (var file in RequiredWorkerSwapFiles.Concat(OptionalWorkerSwapFiles))
            {
                string src = System.IO.Path.Combine(sourceDir, file);
                if (!System.IO.File.Exists(src)) continue;
                string dst = System.IO.Path.Combine(targetDir, file);
                for (int attempt = 0; attempt < 10; attempt++)
                {
                    try { System.IO.File.Copy(src, dst, overwrite: true); copied++; break; }
                    catch (System.IO.IOException) when (attempt < 9) { System.Threading.Thread.Sleep(150); }
                }
            }
            Log($"[Gateway] worker_reload swapped {copied} worker binary file(s): {sourceDir} -> {targetDir}");
        }

        private static bool IsSameDirectory(string left, string right)
        {
            try
            {
                string a = System.IO.Path.GetFullPath(left).TrimEnd('\\', '/');
                string b = System.IO.Path.GetFullPath(right).TrimEnd('\\', '/');
                return string.Equals(a, b, StringComparison.OrdinalIgnoreCase);
            }
            catch
            {
                return false;
            }
        }

        private static void RestartWorker(Configuration config)
        {
            if (_workerPool != null)
            {
                using (SuppressEagerRespawn())
                {
                    try { _workerPool.StopAll(); } catch { }
                }
            }
            // Clear cache on KB change
            _semanticCache.InvalidateScope(string.Empty);
            System.Threading.Interlocked.Increment(ref SemanticCacheEpoch);
            StartWorker(config);
            BroadcastToolsListChanged("worker_restarted");
            BroadcastResourcesListChanged("worker_restarted");
        }

        /// <summary>
        /// Invalidates cached reads for the KB a resource-updated notification names,
        /// and returns the revision a subsequent read must be told about.
        ///
        /// <para>
        /// Issue #336. The notification is evidence that the object changed outside this
        /// Gateway's own write path, so the KB's cached reads are stale. Advancing here
        /// rather than in the broadcast means: an entry cached before the change is
        /// unusable afterwards; the broadcast carries the post-invalidation number, so a
        /// subscriber comparing it against the one it last saw learns something moved
        /// (before, it received the unchanged value and learned nothing); and a read
        /// already in flight captured the old revision and cannot refill a new generation
        /// with content fetched under the old one.
        /// </para>
        ///
        /// <para>
        /// The object name is invalidated by target as well, so derived entries -
        /// listings, analyses - that do not name the mutated object in their arguments
        /// cannot survive it.
        /// </para>
        ///
        /// <para>
        /// Issue #379. A blank alias used to map to the empty scope, and the store treats
        /// the empty scope as "clear everything": one notification this Gateway could not
        /// attribute wiped every other open KB's entries and reset their revisions. A
        /// missing alias is now counted and reported as the defect it is, and the
        /// narrowing fallback is the set of KBs the store actually knows about - still
        /// correct (a change we cannot attribute to a KB is not safe to attribute to a
        /// narrower one) without discarding an unrelated KB's whole warm cache.
        /// </para>
        /// </summary>
        internal static long InvalidateCacheScopeForResourceUpdate(string? kbAlias, string? objectName)
        {
            bool unattributed = string.IsNullOrWhiteSpace(kbAlias);
            if (unattributed) Interlocked.Increment(ref _unattributedResourceUpdates);

            long revision;
            if (unattributed)
            {
                Log($"[Gateway] resource-updated '{objectName}' arrived without a KB alias "
                    + "(defect; every other KB's cache is still invalidated).");
                revision = _semanticCache.InvalidateEveryKnownScope(out int total, out int scopes);
                Log($"[Gateway] resource-updated '{objectName}' invalidated {scopes} known KB scope(s): {total} entries, revision -> {revision}.");
            }
            else
            {
                string scope = kbAlias!.Trim();
                revision = _semanticCache.InvalidateScope(scope, out int removed);
                if (!string.IsNullOrWhiteSpace(objectName))
                {
                    // InvalidateScope already cleared this KB's direct reads. This pass
                    // exists for the derived entries that survive a scoped clear.
                    int derived = _semanticCache.RemoveByTarget(scope, objectName!);
                    Log($"[Gateway] resource-updated '{objectName}' invalidated KB scope '{scope}': {removed} direct + {derived} derived entries, revision -> {revision}.");
                }
                else
                {
                    Log($"[Gateway] resource-updated '{objectName}' invalidated scope '{scope}': {removed} entries, revision -> {revision}.");
                }
            }

            return revision;
        }

        /// <summary>
        /// Issue #379: resource-updated notifications that reached the handler without a
        /// KB alias. Each one is a missed attribution, so this belongs in diagnostics.
        /// </summary>
        internal static long UnattributedResourceUpdates => Interlocked.Read(ref _unattributedResourceUpdates);

        private static long _unattributedResourceUpdates;

        internal static JObject RewriteProgressTokenForClient(JObject workerEnvelope, JToken clientProgressToken)
        {
            if (workerEnvelope == null) throw new ArgumentNullException(nameof(workerEnvelope));
            if (clientProgressToken == null || clientProgressToken.Type == JTokenType.Null)
                throw new ArgumentException("A client progress token is required.", nameof(clientProgressToken));

            var routed = (JObject)workerEnvelope.DeepClone();
            var parameters = routed["params"] as JObject;
            if (parameters == null)
            {
                parameters = new JObject();
                routed["params"] = parameters;
            }
            parameters.Remove("progressToken");
            parameters.Add(new JProperty("progressToken", clientProgressToken.DeepClone()));
            return routed;
        }

        internal static bool IsProgressSessionBound(string? sessionId)
        {
            return !string.IsNullOrWhiteSpace(sessionId)
                && !string.Equals(sessionId, "http-modern", StringComparison.OrdinalIgnoreCase);
        }

        private static PendingWorkerRequest? FindPendingForOperation(string operationId)
        {
            if (string.IsNullOrWhiteSpace(operationId)) return null;

            PendingWorkerRequest? match = null;
            foreach (var pending in _pendingRequests.Values)
            {
                if (!string.Equals(pending.OperationId, operationId, StringComparison.Ordinal))
                    continue;
                if (match == null || pending.CreatedAtUtc > match.CreatedAtUtc)
                    match = pending;
            }
            return match;
        }

        private static void RouteWorkerProgress(JObject workerEnvelope, string operationId, PendingWorkerRequest pending)
        {
            JToken? clientToken = pending.ClientProgressToken;
            if (clientToken == null || clientToken.Type == JTokenType.Null)
            {
                // A client has to opt in to progress. Internal operation ids are
                // deliberately never exposed as an unsolicited client token.
                Log($"[Gateway] Dropped progress for operation '{operationId}' because the client supplied no progressToken.");
                return;
            }

            var routed = RewriteProgressTokenForClient(workerEnvelope, clientToken);
            string json = routed.ToString(Formatting.None);
            if (string.Equals(pending.McpSessionId, "stdio", StringComparison.OrdinalIgnoreCase))
            {
                EmitStdioNotification(json);
                return;
            }

            // The modern 2026 sessionless POST transport has no server-owned
            // session or response stream for unsolicited worker frames. Drop the
            // frame rather than routing it through a process-wide pseudo-session.
            if (!IsProgressSessionBound(pending.McpSessionId))
            {
                Log($"[Gateway] Dropped progress for operation '{operationId}' without a session-bound transport.");
                return;
            }

            if (_httpSessions.TryGet(pending.McpSessionId, out var session) && session != null)
                QueueSessionMessage(session, json);
            else
                Log($"[Gateway] Dropped progress for operation '{operationId}' because its owning session expired.");
        }

        private static void HandleWorkerResponse(string json, JObject? val, string? workerAlias = null)
        {
            try {
                // PERFORMANCE (perf-review): `val` is the parsed envelope WorkerProcess
                // already produced to route the line — no re-parse here (this was a full
                // JObject.Parse of every response, often a large search/read payload).
                // Defensive fallback only if the upstream parse failed.
                if (val == null)
                {
                    try { val = JObject.Parse(json); }
                    catch { Log("HandleWorkerResponse Error: could not parse worker response."); return; }
                }
                string? id = val["id"]?.ToString();

                if (string.IsNullOrEmpty(id))
                {
                    // JSON-RPC Notification from Worker
                    string? method = val["method"]?.ToString();
                    if (method == "notifications/resources/updated")
                    {
                        var p = val["params"];
                        string name = p?["name"]?.ToString() ?? "unknown";
                        Log($"[Gateway] Notification from Worker: Resource {name} updated externally.");

                        // Issue #336: this handler read the KB's current revision and
                        // broadcast it without ever advancing it. The notification says
                        // the object changed - through another client, or through the IDE
                        // - so the KB's cached reads were stale, yet they stayed eligible
                        // and the broadcast carried the pre-change revision, which told
                        // subscribers nothing had moved. Invalidate and advance the
                        // affected scope FIRST, then broadcast the revision it produced,
                        // so a subsequent read cannot be served from the old entry and a
                        // subscriber comparing revisions learns something changed.
                        //
                        // Scope is per-KB on purpose: wiping the whole store would also
                        // discard unrelated KBs, which is both a performance regression
                        // and a way for one KB's edit to hide another's cached state.
                        long updatedRevision = InvalidateCacheScopeForResourceUpdate(workerAlias, name);

                        BroadcastResourceUpdated(
                            $"genexus://objects/{name}",
                            "external_kb_change",
                            workerAlias,
                            string.IsNullOrWhiteSpace(workerAlias) ? (long?)null : updatedRevision);

                        // Legacy stdio/HTTP subscribers: coalesced, subscription-matched, and a
                        // no-op beyond one ring write when nobody subscribed.
                        _resourceChanges.Enqueue(new ResourceChange(
                            string.IsNullOrWhiteSpace(workerAlias) ? null : workerAlias.Trim().ToLowerInvariant(),
                            name,
                            p?["type"]?.ToString(),
                            p?["deleted"]?.Value<bool?>() == true,
                            string.IsNullOrWhiteSpace(workerAlias) ? (long?)null : updatedRevision,
                            DateTime.UtcNow));
                    }
                    else if (method == "notifications/progress" || method == "notifications/message")
                    {
                        // A4: correlate the frame to its tracked operation (the worker
                        // command's private progressToken is the operationId) and bump
                        // UpdatedAtUtc so a status poll shows live progress instead of a
                        // frozen timestamp. The client-facing token is restored below from
                        // the pending request context; the private operation id never leaks.
                        if (method == "notifications/progress")
                        {
                            var pp = val["params"];
                            string? opId = pp?["progressToken"]?.ToString();
                            if (!string.IsNullOrWhiteSpace(opId))
                                _operationTracker.TouchProgress(opId, pp?["stage"]?.ToString(), pp?["message"]?.ToString());

                            // issue #44: never relay a progress frame whose operation is no longer
                            // active (terminal, or an unknown/literal token). A retired token —
                            // classically an async build still emitting "Build phase: OpeningKB"
                            // after its RPC returned Accepted — makes the client (Cursor) mark the
                            // transport errored ("progress notification for an unknown token") and
                            // drop the whole MCP connection. Progress for a live op still flows; the
                            // async progress channel is the self-scoped lifecycle status poll.
                            if (string.IsNullOrWhiteSpace(opId) || !_operationTracker.IsProgressTokenActive(opId))
                            {
                                Log($"[Gateway] Dropped stale/unknown progress token '{opId}' (op not active) — not relayed to client.");
                                return;
                            }

                            var pendingProgress = FindPendingForOperation(opId);
                            if (pendingProgress == null)
                            {
                                Log($"[Gateway] Dropped progress token '{opId}' because no pending request context remains.");
                                return;
                            }

                            RouteWorkerProgress(val, opId, pendingProgress);
                            return;
                        }
                        if (ShouldForwardNotificationToStdio(method, val["params"]))
                        {
                            EmitStdioNotification(json);
                        }
                        if (val["params"] != null)
                        {
                            foreach (var session in _httpSessions.ActiveSessions)
                            {
                                QueueSessionMessage(session, json);
                            }
                        }
                    }
                    return;
                }

                _operationTracker.CompleteFromWorker(id, val);
                if (_operationTracker.TryGetOperationIdForRequest(id, out var completedOperationId))
                {
                    try
                    {
                        int reconciled = TryReconcileMutationRecoveryFromOperation(completedOperationId, val);
                        if (reconciled > 0)
                            Log($"[Recovery] Late worker completion reconciled {reconciled} fence(s) for operation {completedOperationId}.");
                    }
                    catch (Exception recoveryEx)
                    {
                        Log($"[Recovery] Late worker completion reconciliation failed for {completedOperationId}: {recoveryEx.Message}");
                    }
                }
                if (_pendingRequests.TryRemove(id, out var pending))
                {
                    // PERF: hand the parsed envelope to the caller so SendWorkerCommandAsync
                    // doesn't JObject.Parse the raw json a third time.
                    pending.ParsedResponse = val;
                    pending.ResponseBytes = Encoding.UTF8.GetByteCount(json);
                    pending.CompletionSource.TrySetResult(json);
                    if (!string.IsNullOrWhiteSpace(pending.OperationId))
                    {
                        BroadcastNotification("notifications/message", new
                        {
                            level = "info",
                            logger = "operation",
                            data = $"Operation {pending.OperationId} finished.",
                            operationId = pending.OperationId,
                            correlationId = pending.CorrelationId,
                            status = val["error"] != null ? "Failed" : "Completed",
                            timestamp = DateTime.UtcNow
                        });
                    }
                }
            } catch (Exception ex) { Log($"HandleWorkerResponse Error: {ex.Message}"); }
        }

        // Records end-to-end tool latency (from just before the worker send to the response)
        // into ToolLatencyStats and emits one [TOOL-LATENCY] log line. Cold-start is already
        // awaited before CreatedAtUtc is stamped, so this measures real tool cost, not boot.
        // internal, not private: the bug this mapping had was invisible to the suite
        // precisely because every test fed phase numbers straight into
        // ToolLatencyStats.Record, so nothing ever checked which phase was mapped to
        // which field. Reaching this method is how a test can assert that a Worker's
        // reported queue delay surfaces as queue delay - see QueuePhaseMappingTests.
        /// <summary>
        /// Issue #692: a Worker tool failure arrives as a JSON-RPC <c>result</c> whose
        /// envelope has <c>status=error</c>, not as a JSON-RPC <c>error</c>; it was
        /// counted and logged as <c>result=success</c>.
        /// </summary>
        internal static string ClassifyToolLatencyResult(JObject? response)
        {
            if (response?["error"] != null) return "error";
            if (response?["result"] is JObject result
                && (string.Equals(result["status"]?.ToString(), "error", StringComparison.OrdinalIgnoreCase)
                    || (result["isError"]?.Type == JTokenType.Boolean && result["isError"]!.Value<bool>())))
                return "error";
            return "success";
        }

        internal static void RecordToolLatency(
            string toolName,
            DateTime createdAtUtc,
            DateTime requestStartedAtUtc,
            JObject? response,
            long responseBytes,
            string? resultClassOverride = null,
            long startupMs = 0,
            long transformMs = 0,
            string? cacheOutcome = null)
        {
            try
            {
                double ms = (DateTime.UtcNow - createdAtUtc).TotalMilliseconds;
                JObject? telemetry = response?["result"]?["_meta"]?["telemetry"] as JObject
                    ?? response?["_meta"]?["telemetry"] as JObject;
                long sdkMs = telemetry?["sdkMs"]?.ToObject<long?>() ?? 0;
                long workerTransformMs = telemetry?["transformMs"]?.ToObject<long?>() ?? 0;
                long serializeMs = telemetry?["serializeMs"]?.ToObject<long?>() ?? 0;
                // The Worker's own queue measurement, which is what "queue" was always
                // assumed to mean. Null when the response carried no telemetry at all,
                // which is not the same as a Worker that never queued - see
                // ToolLatencyStats.Record. This was previously never read: sdkMs,
                // transformMs and serializeMs all came from the same object and were.
                long? workerQueueWaitMs = telemetry?["queueWaitMs"]?.ToObject<long?>();
                // And the Gateway's own pre-send interval, which is a different phase:
                // admission, Worker acquisition and cold-start waiting. It used to be
                // reported AS the queue, so a Worker that had no queue delay at all read
                // as 7000 ms of queue while a cold start read as queue time too. Kept,
                // but named for what it measures.
                long admissionMs = Math.Max(0, (long)(createdAtUtc - requestStartedAtUtc).TotalMilliseconds);
                string resultClass;
                if (resultClassOverride != null)
                    resultClass = resultClassOverride;
                else
                    resultClass = ClassifyToolLatencyResult(response);
                ToolLatencyStats.Record(
                    toolName,
                    ms,
                    resultClass,
                    workerQueueWaitMs,
                    Math.Max(0, responseBytes),
                    startupMs,
                    sdkMs,
                    Math.Max(workerTransformMs, transformMs),
                    serializeMs,
                    cacheOutcome,
                    admissionMs);
                // PERF: per-request instrumentation line - gated so high-throughput
                // pipelines can drop the DateTime formatting + lock + disk write per call.
                if (_verboseRequestLogs) Log($"[TOOL-LATENCY] tool={toolName} ms={(long)ms} queueWaitMs={workerQueueWaitMs?.ToString() ?? "unreported"} admissionMs={admissionMs} startupMs={startupMs} sdkMs={sdkMs} transformMs={Math.Max(workerTransformMs, transformMs)} serializeMs={serializeMs} result={resultClass} cache={cacheOutcome ?? "unknown"} responseBytes={responseBytes}");
            }
            catch { /* instrumentation must never break the call */ }
        }

        private static string? ReadCacheOutcome(JObject? response)
        {
            if (response == null) return null;
            return response["_meta"]?["cacheOutcome"]?.ToString()
                ?? response["result"]?["_meta"]?["cacheOutcome"]?.ToString();
        }

        internal static JObject BuildWorkerRpcRequest(
            JObject workerCommand,
            string requestId,
            string? operationId = null,
            string? sessionId = null)
        {
            // PERFORMANCE (perf-review): zero-copy RPC envelope. The previous version
            // DeepCloned every hoisted field AND the whole command under `params` — 5
            // full-tree copies per request, then a single serialization. For
            // payload-heavy tools (genexus_edit with 50 targets) that was the largest
            // per-call allocation on the send path. workerCommand is never mutated
            // after `correlationId` is stamped (SendWorkerCommandAsync only reads it,
            // including on a worker-crash retry), so sharing the same JToken instances
            // is safe: the worker reads these fields and never mutates the request
            // before it is serialized.
            var rpc = new JObject
            {
                ["jsonrpc"] = "2.0",
                ["id"] = requestId,
                ["method"] = workerCommand["module"]?.ToString() ?? string.Empty,
                ["action"] = workerCommand["action"],
                ["target"] = workerCommand["target"],
                ["payload"] = workerCommand["payload"],
                // Hoist dryRun alongside action/target/payload: several worker handlers
                // (Refactor, index, build, run, github) read it from the top level of the
                // request, but it only ever arrived nested under params — so dryRun was
                // silently dropped and those previews executed for real. Carry it up too.
                ["dryRun"] = workerCommand["dryRun"],
                ["params"] = workerCommand
            };

            // Carry an enqueue timestamp through the pipe so the Worker can report the
            // time spent waiting behind the bounded command/STA queues. This is telemetry
            // only: it never participates in routing, timeout decisions, or payload hashes.
            var meta = new JObject
            {
                ["queuedAtUtc"] = DateTime.UtcNow.ToString("O", CultureInfo.InvariantCulture)
            };
            if (!string.IsNullOrWhiteSpace(operationId))
                meta["progressToken"] = operationId;
            if (!string.IsNullOrWhiteSpace(sessionId))
                meta["sessionId"] = sessionId;
            rpc["_meta"] = meta;

            return rpc;
        }

        internal static async Task<JObject?> WaitForWorkerReadyAsync(
            WorkerProcess worker, string toolName, JToken? progressToken = null,
            Func<JObject, Task>? heartbeat = null, CancellationToken cancellationToken = default)
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (!worker.IsSdkReady && !worker.IsStopping)
                await McpRouter.AwaitWithHeartbeat(worker.SdkReadyTask, worker.StartupWaitCeilingMs,
                    progressToken, heartbeat, $"{toolName} (worker starting)", cancellationToken: cancellationToken);
            cancellationToken.ThrowIfCancellationRequested();
            // A ready Worker that is now stopping belongs to the existing bounded
            // not-delivered redispatch path in SendCommandAsync, not to startup failure.
            if (worker.IsSdkReady) return null;

            bool failed = worker.SdkReadyTask.IsFaulted || worker.SdkReadyTask.IsCanceled || worker.IsStopping;
            string diagnostic = worker.LastFailureDiagnostic
                ?? (SdkDiagnosticClassifier.IsInformationalDiagnostic(worker.StartupDiagnostic) ? null : worker.StartupDiagnostic)
                ?? worker.SdkReadyTask.Exception?.GetBaseException().Message
                ?? $"Worker for KB '{worker.Kb.Alias}' has not completed startup within {worker.StartupWaitCeilingMs}ms.";
            return new JObject
            {
                ["status"] = "error",
                ["code"] = failed ? SdkDiagnosticClassifier.ClassifyCode(diagnostic) : "WorkerNotReady",
                ["message"] = diagnostic,
                ["ready"] = false,
                ["workerStatus"] = failed ? "startup_failed" : "starting",
                ["lifecycleState"] = worker.State.ToString(),
                ["dispatchState"] = WorkerDispatchState.NotDelivered,
                ["retryable"] = !failed,
                ["exitCode"] = worker.LastExitCode,
                ["hint"] = $"Run genexus_doctor kb={worker.Kb.Alias} for the startup cause. "
                    + (failed ? "Correct that cause before reopening or reloading the Worker." : "The Worker is still starting; this operation was not sent.")
            };
        }

        // issue #25 #2: re-send only operations that the canonical classifier
        // proves are read-only. Mutating modes (for example analyze/linter with
        // fix=true and sdk_probe/surface) must never inherit a stale read allowlist.
        internal static bool IsRetrySafeOperation(string toolName, JObject? toolArgs)
        {
            if (string.IsNullOrWhiteSpace(toolName)) return false;
            return OperationClassifier.Describe(toolName, toolArgs).Kind
                == OperationClassifier.OperationKind.ReadOnly;
        }

        private static bool IsWorkerCrashEnvelope(JObject workerResponse)
        {
            var err = workerResponse?["error"];
            string? msg = err is JObject eo ? eo["message"]?.ToString() : err?.ToString();
            return !string.IsNullOrEmpty(msg) &&
                   msg.IndexOf("crashed/exited", StringComparison.OrdinalIgnoreCase) >= 0;
        }

        internal static bool ShouldRetryWorkerCrash(JObject workerResponse, string toolName, JObject? toolArgs, int attempt)
        {
            return attempt == 1
                && IsRetrySafeOperation(toolName, toolArgs)
                && IsWorkerCrashEnvelope(workerResponse);
        }

        // Issue #692: an undelivered command is re-sent at most this many times, whatever
        // the tool; each re-send acquires the current pool entry, so a stopped Worker is
        // replaced by a fresh one rather than asked again.
        internal const int MaxUndeliveredRedispatches = 2;

        /// <summary>
        /// Issue #692: the exit error for a pending request. <paramref name="delivered"/> is
        /// false only when no byte of the command reached the Worker, which makes the
        /// command safe to dispatch again. A delivered but unanswered command may have
        /// executed, so it carries <c>reconcileRequired</c> and is never re-sent.
        /// </summary>
        internal static JObject BuildWorkerExitError(string kbAlias, WorkerStopReason stopReason, bool delivered, int? exitCode = null)
        {
            // An exit nobody asked for has stopReason None: "(None)" alone tells the caller nothing,
            // so the process exit code (when the gateway saw it) goes in the message and in data.
            string? statusName = exitCode.HasValue ? NtStatusName(exitCode.Value) : null;
            string reasonText = stopReason == WorkerStopReason.None && exitCode.HasValue
                ? $"None; exit code {exitCode.Value}" + (statusName == null ? "" : $", 0x{exitCode.Value:X8} {statusName}")
                : stopReason.ToString();
            JObject exitError = BuildWorkerExitErrorCore(kbAlias, reasonText, stopReason, delivered);
            if (exitCode.HasValue)
            {
                var data = (JObject)exitError["data"]!;
                data["exitCode"] = exitCode.Value;
                if (statusName != null)
                {
                    data["exitCodeHex"] = GxMcp.Worker.Helpers.WorkerCrashGuard.FormatExitCodeHex(exitCode);
                    data["exitCodeName"] = statusName;
                }
            }
            return exitError;
        }

        private static string? NtStatusName(int exitCode)
        {
            return GxMcp.Worker.Helpers.WorkerCrashGuard.ExitCodeStatusName(exitCode);
        }

        private static JObject BuildWorkerExitErrorCore(string kbAlias, string stopReasonText, WorkerStopReason stopReason, bool delivered)
        {
            if (!delivered)
            {
                return new JObject
                {
                    ["code"] = -32603,
                    ["message"] = $"Worker for KB '{kbAlias}' crashed/exited ({stopReasonText}) before the command was delivered; it was not executed.",
                    ["data"] = new JObject
                    {
                        ["dispatchState"] = WorkerDispatchState.NotDelivered,
                        ["stopReason"] = stopReason.ToString()
                    }
                };
            }
            return new JObject
            {
                ["code"] = -32603,
                ["message"] = $"Worker for KB '{kbAlias}' crashed/exited ({stopReasonText}) after the command was delivered and before it answered; it may have executed. Read the target back before retrying.",
                ["data"] = new JObject
                {
                    ["dispatchState"] = WorkerDispatchState.DeliveredUnanswered,
                    ["reconcileRequired"] = true,
                    ["stopReason"] = stopReason.ToString()
                }
            };
        }

        /// <summary>
        /// RFC #854, Requirements 8.4, 12.3 and 12.4: the exit error for a pending request,
        /// for either sharing mode. An isolated Worker gets the Issue #692 error above,
        /// unchanged. A shared Worker gets <c>SHARED_WORKER_RESTARTED</c> from the catalog:
        /// <c>not-delivered</c> (always retryable, still re-sent by the dispatcher) when no
        /// byte reached the pipe, else <c>delivered-unanswered</c> with <c>retryable</c> from
        /// the command's Operation_Class (unknown commands are Write). <c>data.stopReason</c>
        /// names the local stop reason in both shared cases.
        /// </summary>
        internal static JObject BuildWorkerExitError(string kbAlias, WorkerStopReason stopReason, bool delivered,
            bool sharedWorker, string? method, string? action, int queueWaitMs, int? exitCode = null)
        {
            if (!sharedWorker) return BuildWorkerExitError(kbAlias, stopReason, delivered, exitCode);

            JObject error;
            if (delivered)
            {
                error = WorkerProcess.BuildSharedHostDisconnectError(kbAlias, method, action, queueWaitMs);
            }
            else
            {
                error = new JObject
                {
                    ["code"] = -32603,
                    ["message"] = $"Shared Worker for KB '{kbAlias}' crashed/exited ({stopReason}) before the command was delivered; it was not executed.",
                    ["data"] = ConcurrencyErrorCatalog.Build(
                        ConcurrencyErrorCatalog.SharedWorkerRestarted,
                        null,
                        new ConcurrencyErrorFields
                        {
                            DispatchState = ConcurrencyDispatchState.NotDelivered,
                            OperationClass = WorkerCommandCatalog.Classify(method, action),
                            QueueWaitMs = queueWaitMs
                        })
                };
            }
            ((JObject)error["data"]!)["stopReason"] = stopReason.ToString();
            if (exitCode.HasValue) ((JObject)error["data"]!)["exitCode"] = exitCode.Value;
            return error;
        }

        internal static bool ShouldRedispatchUndeliveredCommand(JObject workerResponse, int redispatches)
        {
            return redispatches < MaxUndeliveredRedispatches
                && workerResponse?["error"] is JObject error
                && error["data"] is JObject data
                && string.Equals(data["dispatchState"]?.ToString(),
                    WorkerDispatchState.NotDelivered, StringComparison.Ordinal);
        }

        private static async Task<JObject?> SendWorkerCommandAsync(
            JObject workerCommand,
            int timeoutMs,
            string timeoutLogMessage,
            Func<JObject, JObject> onSuccess,
            Func<string?, string, JObject> onTimeout,
            string toolName = "unknown",
            JObject? toolArgs = null,
            bool trackOperation = false,
            JToken? progressToken = null,
            Func<JObject, Task>? heartbeat = null,
            string? operationIdentity = null,
            string? mcpRequestId = null,
            JToken? mcpRequestIdToken = null,
            string? mcpSessionId = null,
            CancellationToken cancellationToken = default)
        {
            string requestId = Guid.NewGuid().ToString();
            string correlationId = Guid.NewGuid().ToString("N");
            string? operationId = operationIdentity;

            if (trackOperation)
            {
                if (!string.IsNullOrWhiteSpace(operationIdentity))
                    throw new ArgumentException("A tracked operation cannot also supply an external operation identity.", nameof(operationIdentity));
                operationId = _operationTracker.StartOperation(requestId, toolName, toolArgs, correlationId);
                BroadcastNotification("notifications/message", new
                {
                    level = "info",
                    logger = "operation",
                    data = $"Operation {operationId} started for tool {toolName}.",
                    operationId,
                    correlationId,
                    status = "Running",
                    timestamp = DateTime.UtcNow
                });
            }

            // Shared-host writes need a stable Gateway-local owner identity. The
            // field is internal transport metadata, not a public MCP argument;
            // it lets the Worker reject a foreign genexus_multi_agent_lock while
            // keeping independent sessions distinct on one shared SDK process.
            if (workerCommand["_gxmcpOwnerId"] == null)
            {
                workerCommand["_gxmcpOwnerId"] = "gateway:" + StateScope.ProcessScopeId.ToString();
                bool forceLock = toolArgs?["force"]?.ToObject<bool?>() == true
                    || toolArgs?["lockForce"]?.ToObject<bool?>() == true;
                if (forceLock) workerCommand["_gxmcpForce"] = true;
            }

            workerCommand["correlationId"] = correlationId;

            // issue #25 #2: idempotent single retry for read-only tools. When a worker
            // crashes mid-call the completion resolves with a "crashed/exited" envelope;
            // the gateway already eagerly respawns, so for retry-safe reads we re-send
            // once to the replacement instead of surfacing the transient error (which
            // forced the user to manually /mcp reconnect and re-issue).
            int workerAttempt = 0;
            int undeliveredRedispatches = 0;
            DateTime requestStartedAtUtc = DateTime.UtcNow;
            long startupWaitMs = 0;
            PendingWorkerRequest? lastPending = null;
            while (true)
            {
                workerAttempt++;
                string attemptRequestId = workerAttempt == 1 ? requestId : Guid.NewGuid().ToString();
                string? effectiveSessionId = mcpSessionId;
                if (string.IsNullOrWhiteSpace(effectiveSessionId))
                    effectiveSessionId = _currentSessionContext.Value?.OwnerScopeId;
                var workerRequest = BuildWorkerRpcRequest(workerCommand, attemptRequestId, operationId, effectiveSessionId);
                // issue #333: the acquired Worker carries a pool reservation that makes
                // this entry ineligible for capacity eviction. It is released when this
                // attempt finishes - the finally at the end of the loop body - so a
                // retry re-reserves against the current entry rather than holding a
                // claim on a Worker that may since have been replaced.
                var acquired = await GetActiveWorkerAsync();
                var worker = acquired.Worker;
                try
                {
                // A startup timeout is a refusal before dispatch, not permission to queue
                // an operation behind an initializer that may never finish.
                var startupSw = System.Diagnostics.Stopwatch.StartNew();
                JObject? startupError;
                try
                {
                    startupError = await WaitForWorkerReadyAsync(worker, toolName, progressToken, heartbeat, cancellationToken);
                }
                catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
                {
                    if (trackOperation && operationId != null)
                        _operationTracker.MarkCancelled(operationId, "Cancelled before dispatch while the Worker was starting.");
                    throw;
                }
                startupWaitMs += Math.Max(0L, startupSw.ElapsedMilliseconds);
                if (startupError != null)
                {
                    if (trackOperation)
                        _operationTracker.MarkFailedByRequest(requestId, startupError["message"]!.ToString());
                    Log($"[Gateway] {toolName} refused before dispatch: {startupError["message"]}");
                    return onSuccess(new JObject
                    {
                        ["jsonrpc"] = "2.0",
                        ["id"] = attemptRequestId,
                        ["error"] = new JObject
                        {
                            ["code"] = -32603,
                            ["message"] = startupError["message"]?.DeepClone(),
                            ["data"] = startupError,
                            ["correlationId"] = correlationId
                        }
                    });
                }

                var pending = new PendingWorkerRequest
                {
                    CompletionSource = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously),
                    ToolName = toolName,
                    CorrelationId = correlationId,
                    OperationId = operationId,
                    CreatedAtUtc = DateTime.UtcNow,
                    WorkerAlias = worker.Kb?.NormalizedAlias,
                    Worker = worker,
                    WorkerMethod = workerRequest["method"]?.ToString(),
                    WorkerAction = workerRequest["action"]?.ToString(),
                    McpRequestId = mcpRequestId,
                    McpRequestIdToken = mcpRequestIdToken?.DeepClone(),
                    McpSessionId = mcpSessionId ?? "stdio",
                    ClientProgressToken = progressToken?.DeepClone(),
                    KbAlias = worker.Kb?.NormalizedAlias,
                    RequestStartedAtUtc = requestStartedAtUtc,
                    StartupWaitMs = startupWaitMs
                };
                lastPending = pending;
                _pendingRequests[attemptRequestId] = pending;
                // A worker-crash retry mints a fresh attemptRequestId; the worker's completion
                // comes back keyed by it, so link it to the operation or CompleteFromWorker misses
                // and the op record stays "Running" forever. Idempotent on the first attempt.
                if (trackOperation && operationId != null)
                {
                    _operationTracker.LinkRequest(attemptRequestId, operationId);
                }

                // PERF: pass the JObject so WorkerProcess doesn't re-parse the
                // serialized command on the write path (it serializes exactly once).
                var releaseUndeliveredUpload = workerCommand.Annotation<McpFileUploadsProtocol.StagedFile>()?.HoldForWorker(worker, attemptRequestId);
                try
                {
                    await worker.SendCommandAsync(workerRequest);
                }
                catch (WorkerCommandNotDeliveredException notDelivered)
                {
                    releaseUndeliveredUpload?.Invoke();
                    // Issue #692: the Worker was already stopping (idle reap) when this
                    // command was offered. Nothing reached it, so wait for its exit to
                    // detach the pool entry and send the command to the replacement.
                    _pendingRequests.TryRemove(attemptRequestId, out _);
                    if (undeliveredRedispatches >= MaxUndeliveredRedispatches)
                    {
                        if (trackOperation && operationId != null)
                            _operationTracker.MarkFailedByRequest(attemptRequestId, notDelivered.Message);
                        throw;
                    }
                    undeliveredRedispatches++;
                    Log($"[Redispatch] {toolName} offered to a stopping Worker for KB '{worker.Kb?.Alias}'; not delivered, re-sending to the replacement ({undeliveredRedispatches}/{MaxUndeliveredRedispatches}).");
                    await worker.ExitNotifiedTask.WaitAsync(TimeSpan.FromSeconds(10)).ContinueWith(_ => { }).ConfigureAwait(false);
                    continue;
                }

                if (timeoutMs <= 0)
                {
                    var workerResponse = pending.ParsedResponse
                        ?? JObject.Parse(await pending.CompletionSource.Task.ConfigureAwait(false));
                    if (ShouldRedispatchUndeliveredCommand(workerResponse, undeliveredRedispatches))
                    {
                        undeliveredRedispatches++;
                        Log($"[Redispatch] {toolName} was not delivered before the Worker exited; re-sending to the replacement ({undeliveredRedispatches}/{MaxUndeliveredRedispatches}).");
                        continue;
                    }
                    if (ShouldRetryWorkerCrash(workerResponse, toolName, toolArgs, workerAttempt))
                    {
                        Log($"[Retry] {toolName} hit worker crash on attempt {workerAttempt}; re-sending to replacement worker.");
                        await Task.Delay(750).ConfigureAwait(false);
                        continue;
                    }
                    if (workerResponse["result"] is JObject workerResultObjNoTimeout && workerResultObjNoTimeout["correlationId"] == null)
                    {
                        workerResultObjNoTimeout["correlationId"] = correlationId;
                    }
                    if (workerResponse["error"] is JObject workerErrorObjNoTimeout && workerErrorObjNoTimeout["correlationId"] == null)
                    {
                        workerErrorObjNoTimeout["correlationId"] = correlationId;
                    }
                    // RFC #854 Requirement 12: shared mode only; an isolated Worker returns the same object.
                    workerResponse = worker.NormalizeConcurrencyError(workerResponse, workerRequest);
                    var transformSwNoTimeout = System.Diagnostics.Stopwatch.StartNew();
                    var transformedNoTimeout = onSuccess(workerResponse);
                    transformSwNoTimeout.Stop();
                    long transformedBytesNoTimeout = pending.ResponseBytes > 0
                        ? pending.ResponseBytes
                        : (transformedNoTimeout == null ? 0 : Encoding.UTF8.GetByteCount(transformedNoTimeout.ToString(Newtonsoft.Json.Formatting.None)));
                    RecordToolLatency(
                        toolName,
                        pending.CreatedAtUtc,
                        pending.RequestStartedAtUtc,
                        workerResponse,
                        transformedBytesNoTimeout,
                        resultClassOverride: null,
                        startupMs: pending.StartupWaitMs,
                        transformMs: transformSwNoTimeout.ElapsedMilliseconds,
                        cacheOutcome: ReadCacheOutcome(transformedNoTimeout));
                    return transformedNoTimeout;
                }

                // MCP-spec keepalive for long synchronous tool calls: while waiting on the
                // worker, emit `notifications/progress` every HeartbeatIntervalSeconds when the
                // client supplied a progressToken, so it doesn't fire its own request timeout
                // (the -32001 "Request timed out" users hit on long apply_pattern / delete).
                // The call stays synchronous and returns the real result inline — not a job.
                //
                // A4: without a client progressToken we can't keep the connection alive, so
                // blocking the stdio response for the full (multi-minute) timeout makes the
                // client treat the request as dead (~120s) and shove it to the background —
                // exactly the "batch specify fell to background" symptom. For a TRACKED op we
                // already have an interim "still running, poll op:<id>" envelope (onTimeout),
                // so cap the synchronous wait at the safe window; the op keeps running in the
                // worker and the client re-polls. Non-tracked calls and calls WITH a token are
                // unchanged (full timeout + heartbeats).
                bool noClientProgressToken = progressToken == null
                    || progressToken.Type == JTokenType.Null;
                bool lifecycleStatusWait = string.Equals(toolName, "genexus_lifecycle", StringComparison.OrdinalIgnoreCase)
                    && string.Equals(toolArgs?["action"]?.ToString(), "status", StringComparison.OrdinalIgnoreCase)
                    && ((toolArgs?["wait"]?.ToObject<int?>() ?? toolArgs?["wait_seconds"]?.ToObject<int?>() ?? 0) > 0);
                // RFC #854: in shared-host mode the broker may queue the request for up to
                // the effective queue wait before it starts. Isolated_Mode gets timeoutMs
                // back unchanged. The Gateway treats every command as a possible
                // SDK_Operation: the broker's lane choice (CommandLaneClassifier) lives in
                // the Worker, which the Gateway cannot link, and it reads Worker-only write
                // fence pins, so a Gateway copy could disagree. A bypass command extended by
                // mistake only waits longer on a failure; a queued SDK_Operation that was
                // not extended would time out while the broker still owes it an answer.
                int pendingTimeoutMs = worker.ResolvePendingTimeoutMs(timeoutMs, isSdkOperation: true);
                int effectiveTimeoutMs = pendingTimeoutMs;
                if (noClientProgressToken && !string.IsNullOrWhiteSpace(operationId) && !lifecycleStatusWait)
                    effectiveTimeoutMs = ResolveNoProgressTimeoutMs(pendingTimeoutMs);
                bool workerCompleted;
                try
                {
                    workerCompleted = await McpRouter.AwaitWithHeartbeat(
                        pending.CompletionSource.Task, effectiveTimeoutMs, progressToken, heartbeat, toolName,
                        cancellationToken: cancellationToken);
                }
                catch (OperationCanceledException) when (!trackOperation)
                {
                    // The caller stopped waiting (client cancel, a probe ceiling). Nobody will read
                    // this answer, so do not leave its pending entry behind. A tracked operation
                    // keeps its entry: the Worker's completion still finishes the operation record.
                    _pendingRequests.TryRemove(attemptRequestId, out _);
                    throw;
                }
                if (workerCompleted)
                {
                    var workerResponse = pending.ParsedResponse
                        ?? JObject.Parse(await pending.CompletionSource.Task);
                    if (ShouldRedispatchUndeliveredCommand(workerResponse, undeliveredRedispatches))
                    {
                        undeliveredRedispatches++;
                        Log($"[Redispatch] {toolName} was not delivered before the Worker exited; re-sending to the replacement ({undeliveredRedispatches}/{MaxUndeliveredRedispatches}).");
                        continue;
                    }
                    if (ShouldRetryWorkerCrash(workerResponse, toolName, toolArgs, workerAttempt))
                    {
                        Log($"[Retry] {toolName} hit worker crash on attempt {workerAttempt}; re-sending to replacement worker.");
                        await Task.Delay(750).ConfigureAwait(false);
                        continue;
                    }
                    if (workerResponse["result"] is JObject workerResultObj && workerResultObj["correlationId"] == null)
                    {
                        workerResultObj["correlationId"] = correlationId;
                    }
                    if (workerResponse["error"] is JObject workerErrorObj && workerErrorObj["correlationId"] == null)
                    {
                        workerErrorObj["correlationId"] = correlationId;
                    }
                    // RFC #854 Requirement 12: shared mode only; an isolated Worker returns the same object.
                    workerResponse = worker.NormalizeConcurrencyError(workerResponse, workerRequest);
                    var transformSw = System.Diagnostics.Stopwatch.StartNew();
                    var transformed = onSuccess(workerResponse);
                    transformSw.Stop();
                    long transformedBytes = pending.ResponseBytes > 0
                        ? pending.ResponseBytes
                        : (transformed == null ? 0 : Encoding.UTF8.GetByteCount(transformed.ToString(Newtonsoft.Json.Formatting.None)));
                    RecordToolLatency(
                        toolName,
                        pending.CreatedAtUtc,
                        pending.RequestStartedAtUtc,
                        workerResponse,
                        transformedBytes,
                        resultClassOverride: null,
                        startupMs: pending.StartupWaitMs,
                        transformMs: transformSw.ElapsedMilliseconds,
                        cacheOutcome: ReadCacheOutcome(transformed));
                    return transformed;
                }
                break; // timeout — fall through to the timeout handling below
                }
                finally
                {
                    // issue #333: release the eviction reservation for this attempt, so
                    // a command that is not on the wire cannot make the entry
                    // permanently ineligible. The Worker may still be executing after a
                    // client-side timeout; that work is not counted here, which is the
                    // honest limit of a Gateway-side counter - the Worker keeps its own
                    // pending-request record, and the next acquire for this KB
                    // re-reserves.
                    acquired.Release();
                }
            }

            if (!string.IsNullOrWhiteSpace(operationId))
            {
                _operationTracker.MarkTimeout(operationId);
                BroadcastNotification("notifications/message", new
                {
                    level = "warning",
                    logger = "operation",
                    data = $"Operation {operationId} is still running after timeout budget.",
                    operationId,
                    correlationId,
                    status = "Running",
                    timestamp = DateTime.UtcNow
                });
            }
            else
            {
                _pendingRequests.TryRemove(requestId, out _);
            }

            Log($"{timeoutLogMessage} (operationId={operationId ?? "n/a"}, correlationId={correlationId})");
            if (lastPending != null)
            {
                RecordToolLatency(
                    toolName,
                    lastPending.CreatedAtUtc,
                    lastPending.RequestStartedAtUtc,
                    null,
                    lastPending.ResponseBytes,
                    "timeout",
                    lastPending.StartupWaitMs);
            }
            return onTimeout(operationId, correlationId);
        }

        // Issue #27 item 1: self-healing status/result reconciliation.
        //
        // The async-build background poller (in the genexus_lifecycle build intercept) is
        // fire-and-forget: it's the ONLY thing that flips a JobEntry from "running" to a
        // terminal state. If that task wedges — stale worker pipe after a soft-reload,
        // STA serialization behind a long SDK call, or a worker recycle that drops the
        // in-memory _tasks map — the job stays "running" forever and every action=status /
        // action=result poll returns "running" / "Pending" indefinitely (the exact symptom
        // reported: plain status shows isBusy=false/Ready, yet the job never resolves).
        //
        // This makes the READ path self-healing: before returning the passive JobEntry
        // envelope, actively re-query the worker's build-task status for the job's stored
        // WorkerTaskId and reconcile the JobEntry to its real terminal state. Cheap (one
        // short worker round-trip) and only runs while the job is still "running".
        private static async Task ReconcileJobWithWorkerAsync(JobEntry job, string toolName, JObject? toolArgs)
        {
            try
            {
                if (job == null) return;
                if (!string.Equals(job.Status, "running", StringComparison.OrdinalIgnoreCase)) return;
                if (string.IsNullOrEmpty(job.WorkerTaskId)) return;

                var statusCmd = new JObject
                {
                    ["module"] = "Build",
                    ["action"] = "Status",
                    ["target"] = job.WorkerTaskId
                };

                JObject? statusEnv = await SendWorkerCommandAsync(
                    statusCmd,
                    8000,
                    $"Timeout reconciling job status (job={job.Id}, workerTask={job.WorkerTaskId})",
                    env => env,
                    (_, correlationId) => new JObject { ["error"] = "reconcile timeout", ["correlationId"] = correlationId },
                    toolName: toolName, toolArgs: toolArgs, trackOperation: false);

                JObject? ws = (statusEnv?["result"] as JObject) ?? statusEnv;

                var verdict = McpRouter.ClassifyWorkerBuildStatus(ws);
                if (verdict == null) return; // still running / transient — leave running, next poll retries

                var (success, summary, result) = verdict.Value;
                // Status is intentionally a warning-delta surface. Hydrate the
                // registry with Worker Result before completing the Gateway job so
                // action=result can still return the complete warning list.
                JObject? fullResult = await ReadWorkerLifecycleResultAsync(
                    job.WorkerTaskId, toolArgs, CancellationToken.None);
                if (fullResult != null) result = fullResult;
                if (result["workerTaskId"] == null) result["workerTaskId"] = job.WorkerTaskId;
                JobRegistry.Complete(job.Id, success, summary, result);
                Log($"[AsyncBuild] Reconcile resolved job={job.Id} success={success} (background poller had not yet completed it).");
            }
            catch (Exception ex)
            {
                // Reconciliation is best-effort — never let it break the status/result read.
                Log($"[AsyncBuild] Reconcile failed for job={job?.Id}: {ex.Message}");
            }
        }

        // Keep the Gateway's async build poller alive at least until the Worker
        // watchdog can terminalize the same build. Build All/Rebuild All use a
        // 2400s Worker cap by default; the previous fixed 1800s Gateway cap could
        // mark the job failed while the Worker was still legitimately running.
        internal static int ResolveAsyncBuildHardCapSeconds(string? action)
        {
            bool fullKbBuild = string.Equals(action, "build_all", StringComparison.OrdinalIgnoreCase)
                || string.Equals(action, "rebuild", StringComparison.OrdinalIgnoreCase);
            int workerTimeout = fullKbBuild ? 2400 : 900;
            string? raw = Environment.GetEnvironmentVariable("GXMCP_BUILD_TIMEOUT_SEC");
            if (!string.IsNullOrWhiteSpace(raw) && int.TryParse(raw.Trim(), out int configured) && configured > 0)
                workerTimeout = Math.Min(Math.Max(configured, 60), 7200);

            return Math.Max(1800, workerTimeout + 300);
        }

        /// <summary>
        /// A <c>genexus_properties</c> set: a write that can run the WorkWithPlus apply-on-save inside the call, so it can take
        /// longer than the windows a read gets.
        /// </summary>
        internal static bool IsPropertySetCall(string? toolName, JObject? args)
            => string.Equals(toolName, "genexus_properties", StringComparison.OrdinalIgnoreCase)
               && string.Equals(args?["action"]?.ToString(), "set", StringComparison.OrdinalIgnoreCase);

        /// <summary>
        /// The synchronous wait for a call with no client progress token: capped at <see cref="McpRouter.SafeLongPollSecondsWithoutProgress"/>
        /// for every tool, property sets included. A tracked operation that outlives the cap is answered as still running, and it keeps
        /// running. The longer property ceiling of <see cref="GetToolTimeoutMs"/> takes effect only when the client reports progress.
        /// </summary>
        internal static int ResolveNoProgressTimeoutMs(int timeoutMs)
            => Math.Min(timeoutMs, McpRouter.SafeLongPollSecondsWithoutProgress * 1000);

        internal static int GetToolTimeoutMs(string? toolName, JObject? args)
        {
            // A property set can run the apply-on-save inside the call, so its ceiling is the property window, not the default.
            // Without a progress token the no-progress cap still applies (see ResolveNoProgressTimeoutMs).
            if (IsPropertySetCall(toolName, args))
                return McpRouter.PropertySetWaitSecondsWithProgress * 1000;

            if (toolName == "genexus_lifecycle" || toolName == "genexus_analyze" || toolName == "genexus_test")
            {
                if (toolName == "genexus_lifecycle"
                    && string.Equals(args?["action"]?.ToString(), "status", StringComparison.OrdinalIgnoreCase))
                {
                    int wait = args?["wait"]?.ToObject<int?>()
                        ?? args?["wait_seconds"]?.ToObject<int?>() ?? 0;
                    wait = Math.Max(0, Math.Min(McpRouter.MaxLongPollSeconds, wait));
                    return Math.Min(900000, (wait + 10) * 1000);
                }
                return 600000;
            }

            // genexus_gxserver update/commit talk to the GeneXus Server and apply a full
            // changelist — on a large KB that runs for minutes (the 60s default cut it off
            // while the worker was still legitimately applying). Reads (status/pending/…) are
            // fast but share the tool name, so the generous ceiling is harmless for them.
            if (toolName == "genexus_gxserver")
            {
                return 600000;
            }

            // genexus_db action=reorg_impact / reorg_preview / drift_check with deep=true
            // runs ISpecifierService.ImpactDatabase — a full specification pass that is
            // build-heavy and can take minutes on a large KB (the 60s default cut it off
            // while the worker was still legitimately working). Fast (deep=false) reorg/
            // drift reads share the tool name, so the generous ceiling is harmless for them.
            if ((string.Equals(toolName, "genexus_db", StringComparison.OrdinalIgnoreCase)
                 || string.Equals(toolName, "genexus_db_drift", StringComparison.OrdinalIgnoreCase))
                && args?["deep"]?.ToObject<bool?>() == true)
            {
                return 600000;
            }

            string? part = args?["part"]?.ToString();
            if (string.Equals(toolName, "genexus_edit", StringComparison.OrdinalIgnoreCase))
            {
                // The router edits Source when `part` is omitted (ObjectRouter), so the
                // budget must follow the same default; otherwise the same edit gets 60s
                // instead of 180s and is cut off mid-write (#656).
                if (string.IsNullOrWhiteSpace(part)) part = "Source";

                if (string.Equals(part, "Layout", StringComparison.OrdinalIgnoreCase) ||
                    string.Equals(part, "WebForm", StringComparison.OrdinalIgnoreCase) ||
                    string.Equals(part, "Source", StringComparison.OrdinalIgnoreCase) ||
                    string.Equals(part, "Events", StringComparison.OrdinalIgnoreCase) ||
                    string.Equals(part, "PatternInstance", StringComparison.OrdinalIgnoreCase) ||
                    string.Equals(part, "PatternVirtual", StringComparison.OrdinalIgnoreCase))
                {
                    return 180000;
                }
            }

            if (string.Equals(toolName, "genexus_import_object", StringComparison.OrdinalIgnoreCase))
            {
                if (string.Equals(part, "Source", StringComparison.OrdinalIgnoreCase) ||
                    string.Equals(part, "Events", StringComparison.OrdinalIgnoreCase) ||
                    string.Equals(part, "Rules", StringComparison.OrdinalIgnoreCase) ||
                    string.Equals(part, "Variables", StringComparison.OrdinalIgnoreCase))
                {
                    return 300000;
                }
            }

            // apply_pattern (esp. reapply) runs the WWP projection step, which on a
            // large host or an IDE-tab-held object takes minutes. The worker bounds it
            // with GENEXUS_MCP_REAPPLY_TIMEOUT_MS (default 5 min); align the gateway
            // ceiling so the client doesn't get a premature -32001 mid-reapply while the
            // worker is still legitimately working.
            if (string.Equals(toolName, "genexus_apply_pattern", StringComparison.OrdinalIgnoreCase))
            {
                int reapplyMs = 300000;
                var envVal = Environment.GetEnvironmentVariable("GENEXUS_MCP_REAPPLY_TIMEOUT_MS");
                if (!string.IsNullOrWhiteSpace(envVal) && int.TryParse(envVal, out var parsed) && parsed > 0)
                    reapplyMs = parsed;
                // Add a 30s gateway-side cushion over the worker's own hard-timeout
                // window so that when the projection DOES return near the deadline, the
                // client receives the worker's rich envelope (slowReapply / recoveryRequired
                // / recoveryHint) rather than a bare transport -32001. If the STA call never
                // returns, the gateway times out here and recoveryHint tells the agent to
                // genexus_worker_reload mode=hard — the worker can't self-abort an STA SDK call.
                return reapplyMs + 30000;
            }

            return 60000;
        }

        // genexus_gxserver update/commit talk to the server and can run many minutes on a stale
        // KB (a first update applied ~850 objects, exceeding even the 600s sync ceiling). With
        // async=true they go through the same background-job path as edits: return an
        // operationId immediately, poll via genexus_lifecycle status/result. Reads
        // (status/pending/conflicts/history) and lock are fast and always stay synchronous.
        internal static bool IsAsyncGxServerAction(string? toolName, JObject? args)
        {
            if (!string.Equals(toolName, "genexus_gxserver", StringComparison.OrdinalIgnoreCase)) return false;
            string? action = args?["action"]?.ToString()?.ToLowerInvariant();
            return action == "update" || action == "commit";
        }

        internal static bool IsAsyncMutationTool(string? toolName)
        {
            if (string.IsNullOrWhiteSpace(toolName)) return false;
            return string.Equals(toolName, "genexus_edit", StringComparison.OrdinalIgnoreCase)
                   || string.Equals(toolName, "genexus_variable", StringComparison.OrdinalIgnoreCase)
                   || string.Equals(toolName, "genexus_add_variable", StringComparison.OrdinalIgnoreCase)
                   || string.Equals(toolName, "genexus_delete_variable", StringComparison.OrdinalIgnoreCase)
                   || string.Equals(toolName, "genexus_modify_variable", StringComparison.OrdinalIgnoreCase)
                   || string.Equals(toolName, "genexus_io", StringComparison.OrdinalIgnoreCase);
        }

        /// <summary>
        /// A cancelled tracked operation leaves an unknown commit state only when it could have
        /// written: an effect-free dryRun preview is cancelled without a fence.
        /// </summary>
        internal static bool ShouldFenceCancelledOperation(string? toolName, JObject? args)
            => (IsAsyncMutationTool(toolName) || IsAsyncGxServerAction(toolName, args))
                && !OperationClassifier.IsEffectFreeDryRunPreview(toolName, args);

        /// <summary>
        /// Reply to <c>genexus_lifecycle action=cancel</c> for a tracked operation. A cancelled
        /// effect-free preview asks for no re-read: it changed nothing and was not fenced.
        /// </summary>
        internal static JObject BuildTrackerCancelPayload(
            string operationId, string? abandonedRequestId, bool workerRecycled, bool existed,
            string? cancelledToolName, JObject? cancelledToolArgs)
            => new JObject
            {
                ["status"] = existed ? "Cancelled" : "NotFound",
                ["operationId"] = operationId,
                ["abandonedRequestId"] = abandonedRequestId,
                ["recycledWorker"] = workerRecycled,
                ["reReadRequired"] = existed
                    && !OperationClassifier.IsEffectFreeDryRunPreview(cancelledToolName, cancelledToolArgs),
                ["message"] = existed
                    ? "Operation reached terminal Cancelled state. The worker was recycled when it was still executing the non-preemptible SDK call; re-read the target before another write."
                    : "Operation not found in tracker (may have completed and been pruned, or never existed)."
            };

        internal static bool IsAsyncObjectTextAction(JObject? args)
        {
            string? action = args?["action"]?.ToString()?.ToLowerInvariant();
            return action == "export_kb_to_text"
                || action == "import_text_to_kb"
                || action == "delete_kb_objects";
        }

        internal static bool IsMutationPreview(JObject? args)
        {
            if (args == null) return false;
            var changeSet = args["changeSet"] as JObject;
            string? changeSetAction = changeSet?["action"]?.ToString();
            return string.Equals(changeSetAction, "preview", StringComparison.OrdinalIgnoreCase)
                   || string.Equals(changeSetAction, "validate", StringComparison.OrdinalIgnoreCase)
                   || args["dryRun"]?.ToObject<bool?>() == true
                   || string.Equals(args["validate"]?.ToString(), "only", StringComparison.OrdinalIgnoreCase)
                   || string.Equals(args["validate"]?.ToString(), "validate-only", StringComparison.OrdinalIgnoreCase);
        }

        internal static bool ShouldRunMutationAsync(string? toolName, JObject? args)
        {
            if (args?["async"]?.ToObject<bool?>() != true || IsMutationPreview(args)) return false;
            if (string.Equals(toolName, "genexus_io", StringComparison.OrdinalIgnoreCase))
                return IsAsyncObjectTextAction(args);
            return IsAsyncMutationTool(toolName);
        }

        /// <summary>
        /// Issue #325: long version-store reads get the same accept-then-poll contract the
        /// mutation tools already have. A synchronous read that outlasts the caller's window
        /// used to leave it with no handle at all: the operationId only exists in the reply
        /// that never arrived, so the result was unreachable except through gateway telemetry.
        /// These read-only versioning actions instead return an accepted envelope with the
        /// identifier BEFORE the SDK call starts, and the result stays readable through
        /// genexus_lifecycle action=status/result. KB-mutating actions (history_save,
        /// history_restore, undo, time_travel) are deliberately absent: they keep the
        /// mutation path, whose recovery fences assume a write may already have persisted.
        /// </summary>
        internal static bool IsAsyncLongReadAction(string? toolName, JObject? args)
        {
            if (args?["async"]?.ToObject<bool?>() != true) return false;
            if (IsAsyncTransferAction(toolName, args)) return true;
            if (!string.Equals(toolName, "genexus_versioning", StringComparison.OrdinalIgnoreCase)) return false;
            string? action = args["action"]?.ToString()?.Trim().ToLowerInvariant();
            return string.Equals(action, "history_get", StringComparison.Ordinal)
                || string.Equals(action, "history_list", StringComparison.Ordinal)
                || string.Equals(action, "history_diff", StringComparison.Ordinal)
                || string.Equals(action, "diff", StringComparison.Ordinal)
                || string.Equals(action, "diff_generated", StringComparison.Ordinal)
                || string.Equals(action, "blame", StringComparison.Ordinal);
        }

        /// <summary>
        /// Accepted envelope for an async read. Same id/polling contract as the mutation path
        /// (so one documented recovery procedure covers both) plus the accepted action and an
        /// explicit statement that the result outlives this call. A transfer export or inspection is started by the
        /// same dispatch as a version-store read, so the action (export and inspect never name a versioning read) is
        /// what tells the two apart here.
        /// </summary>
        internal static JObject BuildAsyncReadAcceptedPayload(JobEntry job, string action)
        {
            if (job == null) throw new ArgumentNullException(nameof(job));

            bool transfer = IsAsyncTransferActionName(action);
            var payload = BuildAsyncAcceptedPayload(job, transfer ? "Transfer accepted;" : "Read accepted;");
            payload["action"] = action;
            payload["hint"] = payload["hint"]?.ToString()
                + " The " + (transfer ? "transfer" : "read") + " keeps running if this call's window expires: the result is stored and stays readable with genexus_lifecycle(action='result', target='op:" + job.Id + "') until the job is swept.";
            return payload;
        }

        /// <summary>
        /// A long <c>genexus_transfer</c> export (or inspection of a large package) gets the same accept-then-poll contract
        /// as the version-store reads. Export writes only the XPZ file the caller named and inspect writes nothing; neither
        /// changes the Knowledge Base, so neither needs the mutation path's recovery fences. <c>import</c> is a real KB
        /// mutation and keeps its synchronous path.
        /// </summary>
        internal static bool IsAsyncTransferAction(string? toolName, JObject? args)
        {
            if (!string.Equals(toolName, "genexus_transfer", StringComparison.OrdinalIgnoreCase)) return false;
            return IsAsyncTransferActionName(args?["action"]?.ToString());
        }

        private static bool IsAsyncTransferActionName(string? action)
        {
            string? normalized = action?.Trim().ToLowerInvariant();
            return string.Equals(normalized, "export", StringComparison.Ordinal)
                || string.Equals(normalized, "inspect", StringComparison.Ordinal);
        }

        private static JObject BuildAsyncAcceptedPayload(JobEntry job, string acceptedSummary)
        {
            if (job == null) throw new ArgumentNullException(nameof(job));

            bool queued = string.Equals(job.Status, "queued", StringComparison.OrdinalIgnoreCase);
            var payload = new JObject
            {
                ["job_id"] = job.Id,
                ["operationId"] = job.Id,
                ["status"] = queued ? "queued" : "running",
                ["estimated_seconds"] = job.EstimatedSeconds,
                ["pollTarget"] = "op:" + job.Id,
                ["queuePosition"] = queued && job.QueuePosition > 0 ? (JToken)job.QueuePosition : JValue.CreateNull(),
                ["queuedMs"] = job.QueuedMs,
                ["hint"] = acceptedSummary + " poll genexus_lifecycle(action='status'|'result', target='op:" + job.Id + "') or watch _meta.background_jobs."
            };
            if (queued)
                payload["message"] = "Lifecycle operation queued on the Worker FIFO.";
            return payload;
        }

        // Issue #79: only edit/variable jobs carry the watchdog bound in their accepted
        // envelope — they are the tools whose SDK save can silently block. gxserver
        // update/commit is deliberately excluded: a server apply can legitimately run
        // arbitrarily long (an 850-object changelist exceeded even the 10 min sync
        // ceiling), so it gets no stall bound and no 'will be marked stalled' promise.
        internal static JObject BuildAsyncMutationAcceptedPayload(JobEntry job, string acceptedSummary)
        {
            var payload = BuildAsyncAcceptedPayload(job, acceptedSummary);
            int boundSeconds = AsyncEditWatchdogMs(job.EstimatedSeconds) / 1000;
            payload["stallBoundSeconds"] = boundSeconds;
            payload["hint"] = payload["hint"]!.ToString()
                + " If it stays 'running' past " + boundSeconds
                + "s the SDK call is blocked (an IDE modal dialog can hold the model) or retrying a failing validation — the job will be marked 'stalled' with recovery steps AND the wedged worker process will be recycled (force-killed and respawned) so the KB stays usable; you can also cancel earlier with genexus_lifecycle action=cancel.";
            return payload;
        }

        internal static JObject BuildAsyncEditAcceptedPayload(JobEntry job)
            => BuildAsyncMutationAcceptedPayload(job, "Edit accepted;");

        internal static JObject BuildAsyncVariableAcceptedPayload(JobEntry job)
            => BuildAsyncMutationAcceptedPayload(job, "Variable update accepted;");

        internal static JObject BuildAsyncLifecycleAcceptedPayload(JobEntry job, string? action)
        {
            string acceptedSummary = action?.Trim().ToLowerInvariant() switch
            {
                "validate" => "Validate accepted;",
                "validate-kb" => "KB validation accepted;",
                "specify" => "Specify accepted;",
                "specify_only" => "Specify-only accepted;",
                "reorg" => "Reorganization accepted;",
                "reorg_script" => "Reorganization script accepted;",
                "index" => "Index refresh accepted;",
                "build_all" => "Build All accepted;",
                "rebuild" => "Rebuild accepted;",
                _ => "Build accepted;"
            };
            return BuildAsyncAcceptedPayload(job, acceptedSummary);
        }

        internal static string BuildAsyncMutationCompletionSummary(string? toolName, bool success)
        {
            if (string.Equals(toolName, "genexus_gxserver", StringComparison.OrdinalIgnoreCase))
                return success ? "GXserver operation succeeded" : "GXserver operation failed";
            bool isVariableTool = string.Equals(toolName, "genexus_variable", StringComparison.OrdinalIgnoreCase)
                                  || string.Equals(toolName, "genexus_add_variable", StringComparison.OrdinalIgnoreCase)
                                  || string.Equals(toolName, "genexus_delete_variable", StringComparison.OrdinalIgnoreCase)
                                  || string.Equals(toolName, "genexus_modify_variable", StringComparison.OrdinalIgnoreCase);
            if (isVariableTool)
            {
                return success ? "Variable update succeeded" : "Variable update failed";
            }

            if (string.Equals(toolName, "genexus_io", StringComparison.OrdinalIgnoreCase))
            {
                return success ? "Object Text operation succeeded" : "Object Text operation failed";
            }

            return success ? "Edit succeeded" : "Edit failed";
        }

        // Issue #79: the async edit/variable/gxserver path waits on the SDK with NO
        // timeout (timeoutMs=0), so a blocked SDK call — an IDE modal dialog holding the
        // model, or the SDK retrying a failing validation internally — left the job
        // 'running' forever with no actionable signal. This watchdog converts that dead
        // end into a terminal "stalled" state after a generous multiple of the caller's
        // estimate, so a legitimate slow write still finishes while a genuinely stuck
        // one surfaces with recovery steps.
        //
        // Bound = max(10 min, min(est × 8, 60 min)); override with
        // GXMCP_ASYNC_JOB_WATCHDOG_S (seconds, 0 disables the watchdog).
        internal static int AsyncEditWatchdogMs(int estimatedSeconds)
        {
            var envVal = Environment.GetEnvironmentVariable("GXMCP_ASYNC_JOB_WATCHDOG_S");
            if (!string.IsNullOrWhiteSpace(envVal) && int.TryParse(envVal, out var parsed))
            {
                return parsed <= 0 ? int.MaxValue : parsed * 1000; // 0/negative disables
            }
            long boundSeconds = Math.Max(600L, Math.Min(estimatedSeconds * 8L, 3600L));
            return (int)(boundSeconds * 1000);
        }

        // Plan 069: `workerRecycled` reports whether the wedged worker process was
        // force-recycled (RecycleStalledWorker) the moment the stall was detected, so
        // the envelope can tell the agent the KB is coming back instead of leaving it
        // to rediscover the dead worker on the next call.
        internal static JObject BuildStalledAsyncMutationEnvelope(string jobId, string toolName, int estimatedSeconds, int boundSeconds, bool workerRecycled = false)
        {
            string boundText = boundSeconds > 0
                ? "did not return within the " + boundSeconds + "s time bound (caller estimated " + estimatedSeconds + "s)"
                : "did not return within the configured time bound (caller estimated " + estimatedSeconds + "s; watchdog disabled)";
            var envelope = new JObject
            {
                ["status"] = "stalled",
                ["code"] = "AsyncJobStalled",
                ["tool"] = toolName,
                ["jobId"] = jobId,
                ["estimated_seconds"] = estimatedSeconds,
                ["boundSeconds"] = boundSeconds,
                ["message"] = "The SDK operation " + boundText
                    + ". The write is likely blocked by a modal dialog in the GeneXus IDE holding the model (e.g. \"object modified externally — reload?\"), or the SDK is retrying a failing validation internally. This job is now terminal; it will not keep 'running'.",
                ["hint"] = "1) Run the same edit WITHOUT async=true to get the immediate SDK error (the sync path surfaces TransactionFailed/srcXXXX in seconds). 2) Or cancel with genexus_lifecycle action=cancel target=op:" + jobId + " and check the IDE for a waiting dialog. 3) genexus_read the object before retrying — the write may have partially persisted."
            };
            if (workerRecycled)
            {
                envelope["recycledWorker"] = true;
                envelope["workerRecovery"] = "The wedged worker process was force-recycled the moment the stall was detected and a replacement worker is respawning for this KB (WorkerStopReason.Wedged → eager respawn). Subsequent tool calls should proceed normally; re-run the edit only after the replacement is up (check genexus_whoami or genexus_kb action=list), and genexus_read the object first — the write may have partially persisted.";
            }
            return envelope;
        }

        internal static void NormalizeEditAndBuildPayload(JObject? payload)
        {
            if (payload == null) return;
            if (payload["build"] is not JObject buildBlock) return;

            string? taskId = buildBlock["taskId"]?.ToString() ?? buildBlock["TaskId"]?.ToString();
            if (string.IsNullOrWhiteSpace(taskId)) return;

            if (buildBlock["pollTarget"] == null)
            {
                // edit_and_build currently orchestrates its caller rebuild entirely on
                // the worker side, so the follow-up handle is the worker build taskId,
                // not a gateway background-job operationId.
                buildBlock["pollTarget"] = taskId;
            }

            if (buildBlock["hint"] == null)
            {
                buildBlock["hint"] = "Poll genexus_lifecycle(action='status'|'result', target='" + taskId + "') for the caller rebuild.";
            }
        }

        internal static bool IsSuccessfulBackgroundToolCompletion(JObject? workerEnvelope)
        {
            if (workerEnvelope == null) return false;
            if (workerEnvelope["error"] != null) return false;
            if (LifecycleIndexCompletion.IsActive(workerEnvelope)) return false;

            string? outerStatus = workerEnvelope["status"]?.ToString();
            if (string.Equals(outerStatus, "Error", StringComparison.OrdinalIgnoreCase)
                || string.Equals(outerStatus, "Running", StringComparison.OrdinalIgnoreCase)
                || string.Equals(outerStatus, "Cancelled", StringComparison.OrdinalIgnoreCase)
                || IsRefusedBuildPlan(outerStatus, workerEnvelope["code"]?.ToString()))
            {
                return false;
            }

            JObject? resultObj = workerEnvelope["result"] as JObject;
            if (resultObj == null && workerEnvelope["result"]?.Type == JTokenType.String)
            {
                string? raw = workerEnvelope["result"]?.ToString();
                if (!string.IsNullOrWhiteSpace(raw) && raw.TrimStart().StartsWith("{", StringComparison.Ordinal))
                {
                    try { resultObj = JObject.Parse(raw); }
                    catch { }
                }
            }

            if (resultObj == null) return true;
            if (LifecycleIndexCompletion.IsActive(resultObj)) return false;
            if (resultObj["error"] != null) return false;
            if (resultObj["isError"]?.ToObject<bool?>() == true) return false;
            if (resultObj["cancelled"]?.ToObject<bool?>() == true
                || string.Equals(resultObj["code"]?.ToString(), "Cancelled", StringComparison.OrdinalIgnoreCase))
            {
                return false;
            }

            string? innerStatus = resultObj["status"]?.ToString();
            if (string.Equals(innerStatus, "Error", StringComparison.OrdinalIgnoreCase)
                || string.Equals(innerStatus, "Running", StringComparison.OrdinalIgnoreCase)
                || string.Equals(innerStatus, "Cancelled", StringComparison.OrdinalIgnoreCase)
                || string.Equals(innerStatus, "Failed", StringComparison.OrdinalIgnoreCase)
                || IsRefusedBuildPlan(innerStatus, resultObj["code"]?.ToString()))
            {
                return false;
            }

            return true;
        }

        // The worker refuses these build plans before any task starts; the job must not read as succeeded.
        private static bool IsRefusedBuildPlan(string? status, string? code)
        {
            foreach (string refusal in new[] { "BuildTargetUnresolved", "BuildTargetAmbiguous", "BuildPlanTooLarge" })
            {
                if (string.Equals(status, refusal, StringComparison.OrdinalIgnoreCase)
                    || string.Equals(code, refusal, StringComparison.OrdinalIgnoreCase))
                {
                    return true;
                }
            }
            return false;
        }
    }
}
