using System;
using System.IO;
using System.Linq;
using System.Collections.Generic;
using Newtonsoft.Json.Linq;
using GxMcp.Worker.Helpers;
using System.Reflection;
using System.Text;
using System.Threading.Tasks;
using System.Xml.Linq;
using GxMcp.Worker.Models;

namespace GxMcp.Worker.Services
{
    public partial class WriteService : IWriteServiceFacade
    {
        private readonly ObjectService _objectService;
        private readonly PatternAnalysisService _patternAnalysisService;
        private readonly PatchService _patchService;
        private ValidationService _validationService;
        private KbValidationService _kbValidationService;
        private StructureService _structureService;
        private static readonly object _persistenceWarmupLock = new object();
        private static bool _persistenceWarmupDone = false;
        private static readonly object _flushLock = new object();

        public WriteService(ObjectService objectService)
        {
            _objectService = objectService;
            _objectServiceRef = objectService; // v2.6.9 — static handle for NotePerTargetWrite → EditDirtyTracker
            _patternAnalysisService = new PatternAnalysisService(objectService);
            _patchService = new PatchService(objectService, this, _patternAnalysisService);
            AppDomain.CurrentDomain.ProcessExit += (s, e) => FlushSync();
        }

        public void SetValidationService(ValidationService vs) { _validationService = vs; }
        public void SetKbValidationService(KbValidationService validation) { _kbValidationService = validation; }
        public void SetStructureService(StructureService structureService) { _structureService = structureService; }

        private void FlushSync()
        {
            lock (_flushLock)
            {
                try
                {
                    Logger.Info("[FLUSH-SYNC] Starting sync commit...");
                    var kb = _objectService.GetKbService().GetKB();
                    if (kb == null) return;

                    var model = kb.DesignModel;
                    if (model != null)
                    {
                        try
                        {
                            var now = DateTime.UtcNow;
                            // Do NOT stamp model.LastCommitDate here. Team Development derives its
                            // pending-commit list from it: ITeamDevClientService.GetLocalChanges(model)
                            // treats it as the "everything up to this instant is already committed"
                            // baseline. Moving it to UtcNow after every write silently empties the
                            // IDE's Team Dev > Commit list for EVERY object in the model, including
                            // objects this worker never touched. LastObjectsVersionDate alone is what
                            // makes the IDE notice the worker's writes and reload, which is what
                            // #128 was after.
                            model.LastObjectsVersionDate = now;
                            Logger.Info("[FLUSH-SYNC] Model objects-version date updated (LastCommitDate left untouched to preserve Team Development local changes).");
                        }
                        catch (Exception ex)
                        {
                            Logger.Debug("[FLUSH-SYNC] Updating model revision dates: " + ex.Message);
                        }
                    }

                    Logger.Info("[FLUSH-SYNC] Sync commit cycle complete.");
                }
                catch (Exception ex)
                {
                    Logger.Error("[FLUSH-SYNC] ERROR: " + ex.Message);
                }
            }
        }

        internal static bool StampObjectRevisionDates(global::Artech.Architecture.Common.Objects.KBObject obj, global::Artech.Architecture.Common.Objects.KBModel model)
        {
            if (obj == null) return false;
            bool metadataStampPersisted = false;
            try
            {
                var now = DateTime.UtcNow;
#if !GXMCP_SDK_EV3
                try { obj.LastUpdate = now; } catch { }
#endif
                try { obj.SaveModelEntityDate(301, 0, now); metadataStampPersisted = true; } catch { }
                try { obj.SaveModelEntityDate(300, 0, now); metadataStampPersisted = true; } catch { }
                try { obj.SaveVersionIndependentDate(310, 0, now); metadataStampPersisted = true; } catch { }
                if (model != null)
                {
                    // LastCommitDate deliberately not stamped — see FlushSync above: it is the
                    // Team Development commit baseline, and stamping it wipes the pending list.
                    try { model.LastObjectsVersionDate = now; } catch { }
                }
            }
            catch (Exception ex)
            {
                Logger.Debug("[IDE-CONCURRENCY] StampObjectRevisionDates failed: " + ex.Message);
            }
            return metadataStampPersisted;
        }

        private void EnsurePersistenceWarmup()
        {
            if (_persistenceWarmupDone) return;

            lock (_persistenceWarmupLock)
            {
                if (_persistenceWarmupDone) return;
                try
                {
                    var kb = _objectService.GetKbService().GetKB();
                    if (kb == null) return;
                    Logger.Info("[DEBUG-SAVE] Warming up persistence pipeline...");
                    dynamic tx = kb.BeginTransaction();
                    bool committed = false;
                    try
                    {
                        tx.Commit();
                        committed = true;
                    }
                    finally
                    {
                        if (!committed)
                        {
                            try { tx.Rollback(); } catch (Exception rbEx) { Logger.Debug("[DEBUG-SAVE] Warmup rollback failed: " + rbEx.Message); }
                        }
                        try { (tx as IDisposable)?.Dispose(); } catch { }
                    }
                    _persistenceWarmupDone = true;
                    Logger.Info("[DEBUG-SAVE] Persistence warmup complete.");
                }
                catch (Exception ex)
                {
                    Logger.Warn("[DEBUG-SAVE] Persistence warmup failed: " + ex.Message);
                }
            }
        }

        private void ScheduleFlush(bool force = false)
        {
            FlushSync();
        }

        private static string GetSdkMessagesSafe(object target)
        {
            try
            {
                return target?.GetSdkMessages();
            }
            catch
            {
                return string.Empty;
            }
        }

        // Documentation / Help parts (DocumentationPart, HelpPart) wrap a WikiPage and do not
        // implement ISource. Their Content/EditableContent properties are read-only on the part,
        // so the generic Source/Content reflection fallback above silently misses them. HelpPart
        // does expose a writable HtmlContent; both expose a writable Page (WikiPage) whose own
        // Content / EditableContent / StorableContent setters accept the new text.
        private static bool TrySetDocumentationContent(
            global::Artech.Architecture.Common.Objects.KBObjectPart part,
            string content,
            out string diagnostic)
        {
            diagnostic = null;
            if (part == null) return false;

            var partType = part.GetType();
            bool isDocumentation =
                partType.GetInterface("Artech.Genexus.Common.Parts.IDocumentation") != null ||
                partType.Name.Equals("DocumentationPart", StringComparison.OrdinalIgnoreCase) ||
                partType.Name.Equals("HelpPart", StringComparison.OrdinalIgnoreCase);
            if (!isDocumentation) return false;

            // 1. HelpPart exposes a writable HtmlContent — preferred when present.
            var htmlProp = partType.GetProperty("HtmlContent", BindingFlags.Public | BindingFlags.Instance);
            if (htmlProp != null && htmlProp.CanWrite && htmlProp.PropertyType == typeof(string))
            {
                try
                {
                    htmlProp.SetValue(part, content ?? string.Empty);
                    diagnostic = "part.HtmlContent";
                    return true;
                }
                catch (Exception ex)
                {
                    Logger.Debug("[DEBUG-SAVE] Setting HtmlContent failed: " + ex.Message);
                }
            }

            // 2. Push through the underlying WikiPage. Page may be null on a never-edited part;
            // attempt to materialize one from the module so the first write isn't a no-op.
            var pageProp = partType.GetProperty("Page", BindingFlags.Public | BindingFlags.Instance);
            if (pageProp == null || !pageProp.CanRead) return false;

            object page = null;
            try { page = pageProp.GetValue(part); }
            catch (Exception ex) { Logger.Debug("[DEBUG-SAVE] Reading Page failed: " + ex.Message); }

            if (page == null && pageProp.CanWrite)
            {
                try
                {
                    var wikiPageType = pageProp.PropertyType;
                    object module = null;
                    var moduleProp = partType.GetProperty("Module", BindingFlags.Public | BindingFlags.Instance);
                    if (moduleProp != null && moduleProp.CanRead)
                    {
                        try { module = moduleProp.GetValue(part); } catch { }
                    }

                    if (module != null)
                    {
                        var ctor = wikiPageType.GetConstructor(new[] { module.GetType() });
                        if (ctor != null) page = ctor.Invoke(new[] { module });
                    }
                    if (page == null)
                    {
                        var ctor0 = wikiPageType.GetConstructor(Type.EmptyTypes);
                        if (ctor0 != null) page = ctor0.Invoke(null);
                    }

                    if (page != null)
                    {
                        pageProp.SetValue(part, page);
                        page = pageProp.GetValue(part); // re-read in case the setter wrapped it
                    }
                }
                catch (Exception ex)
                {
                    Logger.Debug("[DEBUG-SAVE] Instantiating Page failed: " + ex.Message);
                }
            }

            if (page == null) return false;

            foreach (var name in new[] { "EditableContent", "Content", "StorableContent", "InvariantContent" })
            {
                var prop = page.GetType().GetProperty(name, BindingFlags.Public | BindingFlags.Instance);
                if (prop == null || !prop.CanWrite || prop.PropertyType != typeof(string)) continue;
                try
                {
                    prop.SetValue(page, content ?? string.Empty);
                    diagnostic = "part.Page." + name;
                    return true;
                }
                catch (Exception ex)
                {
                    Logger.Debug("[DEBUG-SAVE] Setting page." + name + " failed: " + ex.Message);
                }
            }

            return false;
        }

        private static bool ShouldRetryWithoutPartSave(string partName, global::Artech.Architecture.Common.Objects.KBObjectPart part, Exception ex, string partMessages, JArray issues)
        {
            if (!(part is global::Artech.Architecture.Common.Objects.ISource)) return false;
            if (!WritePolicy.IsLogicalSourcePart(partName))
            {
                return false;
            }

            string exceptionMessage = ex?.Message ?? string.Empty;
            string diagnosticText = WritePolicy.BuildFailureDetails(partMessages, issues);
            return WritePolicy.ShouldRetryWithoutPartSave(partName, exceptionMessage, diagnosticText);
        }

        internal static JObject CreateTransactionErrorResponse(string target, string partName, string stage, Exception ex, JArray issues, string retryStrategy, string sdkMessages, global::Artech.Architecture.Common.Objects.KBObject obj = null, string decodedCode = null)
        {
            // Friction-report #2: if the SDK threw bare "Erro" but GetSdkMessages / GetDiagnostics
            // produced the real message (e.g. "src0059: Esperando 'EndFor'..."), surface it as the
            // top-level error instead of the uninformative exception text.
            string enrichedError = WritePolicy.PreferDetailedMessage(ex.Message, sdkMessages, issues);

            // Friction-report 05-13 #3: src0216 undeclared-variable hint.
            string undeclaredHint = null;
            JArray undeclaredVarsArr = null;
            try
            {
                string corpus = (enrichedError ?? string.Empty) + "\n" + (sdkMessages ?? string.Empty);
                if (obj != null && !string.IsNullOrEmpty(decodedCode) &&
                    corpus.IndexOf("src0216", System.StringComparison.OrdinalIgnoreCase) >= 0)
                {
                    var declared = CollectDeclaredVariableNames(obj);
                    var undeclared = WritePolicy.FindUndeclaredVariablesForSrc0216(corpus, decodedCode, declared);
                    undeclaredHint = WritePolicy.BuildUndeclaredVariableHint(undeclared);
                    if (!string.IsNullOrEmpty(undeclaredHint))
                    {
                        var arr = new JArray();
                        foreach (var v in undeclared) arr.Add("&" + v);
                        undeclaredVarsArr = arr;
                    }
                }
            }
            catch (Exception hintEx)
            {
                Logger.Debug("[CreateTransactionErrorResponse] undeclared-var hint failed: " + hintEx.Message);
            }

            // issue #39: a Rules save that fails with a bare "Erro" and no SDK diagnostic is
            // almost always an invalid pseudo-rule (e.g. `Unique(att);`). Surface the specific
            // offending keyword with actionable guidance the SDK never gives us.
            string invalidRuleHint = null;
            try
            {
                if (!string.IsNullOrEmpty(partName) &&
                    partName.Equals("Rules", System.StringComparison.OrdinalIgnoreCase) &&
                    !string.IsNullOrEmpty(decodedCode) &&
                    WritePolicy.IsUninformativeSaveError(enrichedError))
                {
                    invalidRuleHint = WritePolicy.BuildInvalidRuleHint(
                        WritePolicy.FindInvalidRuleKeywords(decodedCode));
                }
            }
            catch (Exception hintEx)
            {
                Logger.Debug("[CreateTransactionErrorResponse] invalid-rule hint failed: " + hintEx.Message);
            }

            // issue #830: the same for a Conditions save, whose commonest cause is a condition without the closing ';'.
            string conditionsHint = null;
            try
            {
                conditionsHint = WritePolicy.BuildConditionsPartFailureHint(partName, decodedCode, enrichedError);
            }
            catch (Exception hintEx)
            {
                Logger.Debug("[CreateTransactionErrorResponse] conditions hint failed: " + hintEx.Message);
            }

            string detailText = WritePolicy.BuildFailureDetails(sdkMessages, issues);
            string hint = ChooseSaveFailureHint(undeclaredHint, invalidRuleHint, conditionsHint, detailText);

            bool copyModelLock = WritePolicy.IsCopyModelWriteLock(enrichedError)
                || WritePolicy.IsCopyModelWriteLock(sdkMessages);
            var nextSteps = copyModelLock
                ? new JArray(McpResponse.NextStep(
                    tool: "genexus_read",
                    args: target != null ? new JObject { ["name"] = target, ["part"] = partName } : null,
                    why: "Read the persisted state before retrying after the CopyModel lock is released."))
                : new JArray(McpResponse.NextStep(
                    tool: "genexus_build",
                    args: target != null ? new JObject { ["target"] = target } : null,
                    why: "Building surfaces full SDK diagnostics including the exact line/column of the error."));

            var extra = new JObject();
            if (!string.IsNullOrWhiteSpace(partName)) extra["part"] = partName;
            if (!string.IsNullOrWhiteSpace(stage)) extra["stage"] = stage;
            if (!string.IsNullOrWhiteSpace(retryStrategy)) extra["retryStrategy"] = retryStrategy;
            if (!string.IsNullOrWhiteSpace(detailText)) extra["details"] = detailText;
            if (!string.IsNullOrWhiteSpace(sdkMessages)) extra["sdkMessages"] = sdkMessages;
            if (undeclaredVarsArr != null) extra["undeclaredVariables"] = undeclaredVarsArr;
            if (copyModelLock) extra["conflictType"] = "CopyModel";
            extra["stackTrace"] = ex.StackTrace;
            if (issues != null) extra["issues"] = issues;
            if (!string.Equals(enrichedError, (ex.Message ?? string.Empty).Trim(), System.StringComparison.Ordinal))
                extra["originalError"] = ex.Message;

            string errJson = McpResponse.Err(
                code: copyModelLock ? "KbWriteLocked" : "TransactionFailed",
                message: enrichedError,
                hint: copyModelLock ? "GeneXus holds a CopyModel write lock. Read the persisted object and retry only after that lock is released." : hint,
                nextSteps: nextSteps,
                target: target,
                extra: extra);
            return JObject.Parse(errJson);
        }

        // Loose equality on the Structure DSL: compare on the set of `Name : Type` tokens,
        // not exact whitespace/length round-trip. We just want to know whether the items we
        // requested are actually present in the persisted state.
        private static bool StructureDslMatches(string expected, string actual)
        {
            var e = ExtractStructureLineSet(expected);
            var a = ExtractStructureLineSet(actual);
            if (e.Count == 0) return true; // nothing was requested; treat as ok
            // Every requested line must appear (by name) in the persisted result.
            return e.IsSubsetOf(a);
        }

        // issue #542: the requested DSL lines (trimmed, in request order, each once)
        // whose `Name : Type` token is absent from the persisted DSL. Uses the same
        // reduction as StructureDslMatches, so the two can never disagree.
        internal static string[] StructureRoundTripMissingLines(string expected, string persisted)
        {
            var missing = new List<string>();
            if (string.IsNullOrEmpty(expected)) return missing.ToArray();
            var persistedSet = ExtractStructureLineSet(persisted);
            var reported = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (var raw in expected.Split(new[] { '\r', '\n' }, StringSplitOptions.RemoveEmptyEntries))
            {
                string line = raw.Trim();
                if (line.Length == 0 || line.StartsWith("{") || line.StartsWith("}")) continue;
                string key = ReduceStructureLine(line);
                if (persistedSet.Contains(key) || !reported.Add(key)) continue;
                missing.Add(line);
            }
            return missing.ToArray();
        }

        // issue #542: the post-Save re-read proved the SDK dropped part of a Structure
        // DSL write. Say what was dropped and whether the pre-write state is back; never
        // point the caller at a retry or at EntityVersion drift.
        internal static string BuildStructureRoundTripMessage(string[] unappliedMembers, bool rolledBack, string rollbackError)
        {
            string unapplied = unappliedMembers != null && unappliedMembers.Length > 0
                ? string.Join("; ", unappliedMembers)
                : "one or more requested members";
            string head = "Structure DSL was saved but the post-Save re-read did not contain: " + unapplied + ".";
            if (rolledBack)
                return head + " The pre-write structure was restored and verified by re-read (rolledBack=true). Do not resend the same payload; the SDK did not accept it.";
            string cause = string.IsNullOrWhiteSpace(rollbackError) ? "unknown cause" : rollbackError.Trim().TrimEnd('.');
            return head + " The pre-write structure could not be restored (rolledBack=false): " + cause
                + ". Stop writing this object and re-read part=Structure before deciding the next step.";
        }

        private static HashSet<string> ExtractStructureLineSet(string text)
        {
            var set = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            if (string.IsNullOrEmpty(text)) return set;
            foreach (var raw in text.Split(new[] { '\r', '\n' }, StringSplitOptions.RemoveEmptyEntries))
            {
                string line = raw.Trim();
                if (line.Length == 0) continue;
                if (line.StartsWith("{") || line.StartsWith("}")) continue;
                set.Add(ReduceStructureLine(line));
            }
            return set;
        }

        // Reduce "AluCod : NUMERIC(8,0)" → "AluCod : NUMERIC" so length/decimals drift
        // doesn't cause a false negative when the DSL renderer drops them.
        private static string ReduceStructureLine(string line)
        {
            int colon = line.IndexOf(':');
            if (colon < 0) return line;
            string name = line.Substring(0, colon).Trim();
            string rest = line.Substring(colon + 1).Trim();
            // The renderer's detail comment (" // \"Description\" [Nullable]") is not part of
            // the declaration; a Domain-typed line has no "(len)" that would cut it off below.
            int comment = rest.IndexOf("//", StringComparison.Ordinal);
            if (comment >= 0) rest = rest.Substring(0, comment).Trim();
            int paren = rest.IndexOf('(');
            if (paren >= 0) rest = rest.Substring(0, paren).Trim();
            return name + " : " + rest;
        }


        // Reads the declared variable names from the object's Variables part. Used to
        // distinguish "user wrote &Var.Foo without declaring &Var" (real bug) from
        // "&Var is declared but the SDT has no Foo" (different real bug — leave alone).
        private static IEnumerable<string> CollectDeclaredVariableNames(global::Artech.Architecture.Common.Objects.KBObject obj)
        {
            if (obj == null) yield break;
            global::Artech.Genexus.Common.Parts.VariablesPart varPart = null;
            try
            {
                foreach (var p in obj.Parts)
                {
                    if (p is global::Artech.Genexus.Common.Parts.VariablesPart vp) { varPart = vp; break; }
                }
            }
            catch { }
            if (varPart == null) yield break;

            System.Collections.IEnumerable vars = null;
            try { vars = varPart.Variables as System.Collections.IEnumerable; } catch { }
            if (vars == null) yield break;
            foreach (dynamic v in vars)
            {
                string name = null;
                try { name = v.Name; } catch { }
                if (!string.IsNullOrWhiteSpace(name)) yield return name;
            }
        }

        // Friction 2026-05-22: parallel genexus_edit calls on the same target raced
        // — the first applied, the rest hit "Context block not found" because the
        // file hash changed beneath them. Serialize per-target so callers don't
        // have to. The lock is taken at the facade boundary so BulkWrite, the
        // edit_and_build orchestrator, and the patch path all share it.
        private static readonly System.Collections.Concurrent.ConcurrentDictionary<string, object> _perTargetLocks
            = new System.Collections.Concurrent.ConcurrentDictionary<string, object>(StringComparer.OrdinalIgnoreCase);
        // lastWriteAt is set under the per-target lock; readers (patch failure path)
        // use it to detect concurrent modification vs. a real context-mismatch.
        private static readonly System.Collections.Concurrent.ConcurrentDictionary<string, DateTime> _lastWriteAtUtc
            = new System.Collections.Concurrent.ConcurrentDictionary<string, DateTime>(StringComparer.OrdinalIgnoreCase);

        internal static object AcquirePerTargetLock(string target)
        {
            // A blank/whitespace target must still serialize against other blank-target
            // writers — returning `new object()` gave each caller its own lock and
            // silently disabled the per-target serialization this method exists for.
            // Route them through a shared sentinel key instead.
            string key = string.IsNullOrWhiteSpace(target) ? "\x00<empty-target>" : target;
            return _perTargetLocks.GetOrAdd(key, _ => new object());
        }

        internal static void NotePerTargetWrite(string target)
        {
            if (string.IsNullOrWhiteSpace(target)) return;
            StampPerTargetWrite(target);
            MarkTargetDirty(target);
        }

        // Keep the write timestamp independent from dirty classification. The timestamp is
        // needed immediately after the SDK call to detect concurrent writes, while dirty state
        // must wait for persisted-state wrapping and rollback classification.
        internal static void StampPerTargetWrite(string target)
        {
            if (string.IsNullOrWhiteSpace(target)) return;
            PropertyService.InvalidatePropertiesAfterWrite();
            _lastWriteAtUtc[target] = DateTime.UtcNow;
        }

        // Opaque, comparable form of "the newest write this Worker made to any of these
        // targets". A recovery read samples it before and after reading and records the
        // first sample: a write that lands later makes the stamp differ, which is how a
        // certificate learns it describes a version that is no longer current. Several
        // keys because a write is stamped under the name the caller used, which need not
        // be the name the SDK resolves.
        internal static string TargetWriteStamp(params string[] targets)
        {
            long newest = 0;
            foreach (string target in targets ?? Array.Empty<string>())
            {
                if (string.IsNullOrWhiteSpace(target)) continue;
                if (_lastWriteAtUtc.TryGetValue(target, out var writtenAt) && writtenAt.Ticks > newest)
                    newest = writtenAt.Ticks;
            }
            return "w" + newest.ToString(System.Globalization.CultureInfo.InvariantCulture);
        }

        private static void MarkTargetDirty(string target)
        {
            if (string.IsNullOrWhiteSpace(target)) return;
            // v2.6.9 — record edit so the next build of this target does a full
            // BuildOne (spec+gen+compile) rather than the compile-only fast path.
            // kbPath best-effort: missing kb maps to a "<no-kb>" bucket which is
            // still safe (everything in that bucket is treated as dirty by
            // EditDirtyTracker for unknown-but-not-clean keys).
            try
            {
                string kbPath = null;
                try { kbPath = _objectServiceRef?.GetKbService()?.GetKbPath(); } catch { }
                EditDirtyTracker.MarkDirty(kbPath, target);
            }
            catch { /* dirty tracking is best-effort */ }
        }

        internal static bool ShouldMarkTargetDirty(string responseJson)
        {
            JObject response;
            try { response = JObject.Parse(responseJson); }
            catch { return true; }

            // Pattern write receipts report an unknown persisted state with an explicit JSON null (persisted,
            // changed, ...). JToken.Value<bool>() throws on that null, so every flag below is read as bool?.
            var rollback = response["rollback"] as JObject;
            if (rollback?["rolledBack"]?.Value<bool?>() == true
                && rollback["reReadConfirmed"]?.Value<bool?>() == true)
                return false;

            string status = response["status"]?.ToString();
            string code = response["code"]?.ToString() ?? response["error"]?["code"]?.ToString();
            bool conservativePersistenceEvidence = response["partialPersistenceDetected"]?.Value<bool?>() == true
                || response["rollbackFailed"]?.Value<bool?>() == true
                || response["error"]?["partialPersistenceDetected"]?.Value<bool?>() == true;
            if (conservativePersistenceEvidence) return true;

            if (string.Equals(code, "WriteNoChange", StringComparison.OrdinalIgnoreCase)
                || string.Equals(code, "WriteNotPersisted", StringComparison.OrdinalIgnoreCase))
                return false;

            // The SDK may have committed a write even when the independent
            // post-save read was unavailable. Keep the target dirty so a later
            // build cannot take the compile-only fast path on unknown state.
            if (string.Equals(code, "WriteVerificationUnavailable", StringComparison.OrdinalIgnoreCase))
                return true;

            // A pattern write that saved (its commit completed, or the SDK save did) but could not read the
            // result back leaves the persisted state unknown. Like WriteVerificationUnavailable above, that
            // keeps the target dirty. A failure before any save carries no such evidence and stays clean.
            if (response["persisted"]?.Type == JTokenType.Null
                && (response["commitCompleted"]?.Value<bool?>() == true
                    || response["sdkSaveCompleted"]?.Value<bool?>() == true))
                return true;

            if (string.Equals(status, "ok", StringComparison.OrdinalIgnoreCase)
                || string.Equals(status, "success", StringComparison.OrdinalIgnoreCase))
                return string.Equals(code, "WriteApplied", StringComparison.OrdinalIgnoreCase)
                    && response["persisted"]?.Value<bool?>() == true
                    && response["changed"]?.Value<bool?>() != false;

            // Preserve a conservative dirty mark for other post-save envelopes that carry
            // persisted evidence. Pre-mutation errors have none of these fields and remain clean.
            return response["persisted"]?.Value<bool?>() == true;
        }

        // Resolved lazily via the WriteService instance ctor so the static
        // NotePerTargetWrite can reach KbService without a per-call lookup.
        private static ObjectService _objectServiceRef;

        internal static bool WasTargetWrittenSince(string target, DateTime sinceUtc)
        {
            if (string.IsNullOrWhiteSpace(target)) return false;
            return _lastWriteAtUtc.TryGetValue(target, out var t) && t > sinceUtc;
        }

        // Issue #24 — empty-persist guard. A non-empty logical-source write that
        // lands as an empty part on disk (GeneXus silently drops source containing
        // inline native-code delimiters `[! !]`) used to return WriteApplied with
        // the empty-string hash. Two consequences are tracked here:
        //   1) the false success is rewritten to a WriteNotPersisted error (see
        //      ApplyEmptyPersistGuard), and
        //   2) the in-memory SDK part still holds the content the save dropped, so
        //      the next identical write short-circuits to WriteNoChange forever.
        //      We flag the (target, part) so WriteObjectInternal bypasses that
        //      short-circuit and re-attempts (re-firing the guard) instead of
        //      reporting a phantom "no change".
        private static readonly System.Collections.Concurrent.ConcurrentDictionary<string, bool> _suspectEmptyPersist
            = new System.Collections.Concurrent.ConcurrentDictionary<string, bool>(StringComparer.OrdinalIgnoreCase);

        private static string SuspectKey(string target, string partName)
            => (target ?? string.Empty) + "|" + (string.IsNullOrWhiteSpace(partName) ? "Source" : partName);

        internal static bool IsEmptyPersistPending(string target, string partName)
            => _suspectEmptyPersist.ContainsKey(SuspectKey(target, partName));

        /// <summary>
        /// Issue #24 — decides whether a write that the SDK reported as applied
        /// actually lost the content. True only when a logical source part
        /// (Source / Events / Code) received non-whitespace input but the
        /// re-read persisted source hashes to the empty string. Pure: no SDK,
        /// no I/O — unit-tested directly.
        /// </summary>
        internal static bool ShouldRejectEmptyPersist(string partName, string inputCode, string persistedHash)
        {
            if (string.IsNullOrWhiteSpace(inputCode)) return false;       // intentional blank write
            if (string.IsNullOrEmpty(persistedHash)) return false;        // no re-read happened
            if (!WritePolicy.IsLogicalSourcePart(string.IsNullOrWhiteSpace(partName) ? "Source" : partName)) return false;
            return string.Equals(persistedHash, ComputeSha256(string.Empty), StringComparison.OrdinalIgnoreCase);
        }

        /// <summary>
        /// Issue #24 — post-write guard. Inspects the wrapped response (which already
        /// carries <c>persistedHash</c> from <see cref="WrapWithPersistedState"/>). When
        /// a non-empty logical-source write persisted as empty, rewrite the false
        /// <c>WriteApplied</c> into a <c>WriteNotPersisted</c> error and flag the target so
        /// the next write doesn't get stuck on a phantom WriteNoChange. Otherwise clears
        /// any prior flag (a real non-empty persist recovered the part).
        /// </summary>
        internal static string ApplyEmptyPersistGuard(string wrappedJson, string target, string partName, string inputCode)
        {
            JObject parsed;
            try { parsed = JObject.Parse(wrappedJson); }
            catch { return wrappedJson; }

            // Only fire on a reported-successful write; errors/no-change pass through.
            string status = parsed["status"]?.ToString();
            string code = parsed["code"]?.ToString();
            bool reportedApplied = string.Equals(status, "ok", StringComparison.OrdinalIgnoreCase)
                                && string.Equals(code, "WriteApplied", StringComparison.OrdinalIgnoreCase);
            if (!reportedApplied) return wrappedJson;

            string normPart = string.IsNullOrWhiteSpace(partName) ? "Source" : partName;
            string persistedHash = parsed["persistedHash"]?.ToString();

            if (!ShouldRejectEmptyPersist(normPart, inputCode, persistedHash))
            {
                // Confirmed non-empty persist of a logical source — recovery point.
                if (WritePolicy.IsLogicalSourcePart(normPart) && !string.IsNullOrWhiteSpace(inputCode))
                    _suspectEmptyPersist.TryRemove(SuspectKey(target, normPart), out _);
                return wrappedJson;
            }

            _suspectEmptyPersist[SuspectKey(target, normPart)] = true;
            Logger.Error($"[EMPTY-PERSIST] {target} ({normPart}): {inputCode.Length}-char write reported applied but persisted source is empty. Surfacing WriteNotPersisted.");

            var nextSteps = new JArray(
                McpResponse.NextStep(
                    tool: "genexus_versioning",
                    args: new JObject { ["action"] = "history_restore", ["discard"] = true, ["name"] = target, ["part"] = normPart },
                    why: "Restores the part bytes captured immediately before this write from the latest snapshot."),
                McpResponse.NextStep(
                    tool: "genexus_read",
                    args: new JObject { ["name"] = target, ["part"] = normPart },
                    why: "Confirms whether the persisted source is empty so you can recover before re-editing."));

            return McpResponse.Err(
                code: "WriteNotPersisted",
                message: "Write was reported as applied but the persisted source is empty — the content was not saved.",
                hint: "The SDK save reported success but the part re-read as empty (a save that lands during a background index or an SDK normalization edge can drop content). Restore via genexus_versioning action=history_restore, or re-run the edit once the KB is idle; if it recurs, edit that object in the GeneXus IDE.",
                nextSteps: nextSteps,
                target: target,
                extra: new JObject
                {
                    ["part"] = normPart,
                    ["inputLength"] = inputCode.Length,
                    ["persistedHash"] = persistedHash,
                    // The SDK accepted the write but the re-read lost its content. Keep an
                    // explicit conservative signal so dirty tracking cannot mistake this
                    // reconstructed WriteNotPersisted envelope for a pre-mutation refusal.
                    ["partialPersistenceDetected"] = true
                });
        }

        // IWriteServiceFacade adapter — translates JObject args into the canonical WriteObject call.
        public string WriteObject(string target, JObject args)
        {
            using var sdkGate = SdkGate.Enter();
            var facadeArgs = NormalizeFacadeArgs(args);

            string facadeValidationError = ValidateRequireObjectSaveArgs(target, facadeArgs);
            if (facadeValidationError != null) return facadeValidationError;

            // Optimistic-concurrency guard (stale-edit data-loss fix): if the caller
            // passed the versionToken from the read this edit is based on, refuse the
            // write when the object changed since (e.g. the user edited it in the IDE).
            // Better a StaleObject error the agent can recover from than silently
            // clobbering the user's concurrent change. No token → no guard (back-compat).
            if (!string.IsNullOrEmpty(facadeArgs.BaseVersion))
            {
                string staleErr = CheckStaleVersion(target, facadeArgs.PartName, facadeArgs.TypeFilter, facadeArgs.BaseVersion);
                if (staleErr != null) return staleErr;
            }

            // Issue #128: IDE concurrency detection and policy enforcement
            string kbPath = null;
            string kbName = null;
            try
            {
                var kb = _objectService?.GetKbService()?.GetKB();
                kbPath = _objectService?.GetKbService()?.GetKbPath();
                kbName = kb?.Name;
            }
            catch { }

            IdeConcurrencyStatus concurrencyStatus = null;
            if (!facadeArgs.DryRun || string.Equals(facadeArgs.ConcurrencyPolicy, "fail_if_open", StringComparison.OrdinalIgnoreCase))
            {
                try
                {
                    concurrencyStatus = IdeConcurrencyDetector.Check(kbPath, kbName, target);
                }
                catch (Exception ex)
                {
                    Logger.Debug("[IDE-CONCURRENCY] Check skipped: " + ex.Message);
                }
            }

            if (concurrencyStatus != null && concurrencyStatus.IsTargetObjectOpen &&
                string.Equals(facadeArgs.ConcurrencyPolicy, "fail_if_open", StringComparison.OrdinalIgnoreCase))
            {
                return McpResponse.Err(
                    code: "IdeObjectOpen",
                    message: concurrencyStatus.WarningMessage,
                    hint: "Close the object tab in GeneXus IDE without saving, reload it, or pass concurrencyPolicy='warn' to override.",
                    nextSteps: new JArray(McpResponse.NextStep(
                        tool: "genexus_edit",
                        args: new JObject { ["name"] = target, ["concurrencyPolicy"] = "warn" },
                        why: "Force write by setting concurrencyPolicy='warn' (Last-Write-Wins hazard if saved in IDE).")),
                    target: target,
                    extra: concurrencyStatus.ToWarningObject(target, kbName));
            }

            string raw;
            if (string.Equals(facadeArgs.Mode, "patch", StringComparison.OrdinalIgnoreCase))
            {
                raw = _patchService.ApplyPatch(
                    target,
                    facadeArgs.PartName,
                    facadeArgs.Operation,
                    facadeArgs.Content,
                    facadeArgs.Context,
                    facadeArgs.ExpectedCount,
                    facadeArgs.TypeFilter,
                    facadeArgs.DryRun,
                    facadeArgs.VerifyRollback,
                    facadeArgs.ReturnPostState,
                    facadeArgs.Verbose,
                    facadeArgs.ReplaceAll,
                    facadeArgs.VerifyMode,
                    facadeArgs.BaseVersion,
                    facadeArgs.RollbackOnFailure,
                    facadeArgs.AutoInjectVariables,
                    facadeArgs.RequireObjectSave);
            }
            else
            {
                // Async follow-up (next-major item #2): a full visual write re-reads and
                // diff-verifies the persisted WebForm XML, which dominates wall-clock on large
                // PatternInstance writes and is the cause of client timeouts. validate="best-effort"
                // skips that post-write SDK verify (the save status / compiler messages are still
                // checked); validate=null/"strict" keeps it. "only" already short-circuits to dryRun.
                bool strictVerify = !string.Equals(facadeArgs.Validate, "best-effort", StringComparison.OrdinalIgnoreCase);
                raw = WriteObject(
                    target,
                    facadeArgs.PartName,
                    facadeArgs.Content,
                    facadeArgs.TypeFilter,
                    true,
                    false,
                    facadeArgs.AutoInjectVariables,
                    facadeArgs.DryRun,
                    facadeArgs.ExplicitBase64,
                    strictVerify,
                    facadeArgs.RollbackOnFailure,
                    facadeArgs.ForceWrite,
                    facadeArgs.BaseVersion,
                    facadeArgs.VerifyMode,
                    facadeArgs.RequireObjectSave,
                    facadeArgs.AllowGridStructure);
            }

            // Friction 2026-05-22: KBs default to WIN1252 (codepage 1252) on
            // Windows. When the caller writes content containing chars outside
            // that codepage (typically a unicode symbol or math glyph used in a
            // caption), the SDK accepts the write, generation succeeds, runtime
            // shows '?'. Warn explicitly so the caller can swap glyphs before
            // building.
            try
            {
                var unrepresentable = CollectNonWin1252Glyphs(args);
                if (unrepresentable.Count > 0)
                {
                    var charsetWarn = new JObject
                    {
                        // Friction 2026-05-22 #62: was snake_case "kb_charset_lossy";
                        // standardized to PascalCase Lint* with resolvable docUrl.
                        ["code"] = GotchaCodes.LintKbCharsetLossy,
                        ["docUrl"] = GotchaCodes.DocUrlFor(GotchaCodes.LintKbCharsetLossy),
                        ["message"] = "Content contains characters outside the KB's WIN1252 charset (will render as '?' at runtime): " + string.Join(", ", unrepresentable),
                        ["hint"] = "Replace with ASCII equivalents (e.g. ✓ -> 'OK', ⧖ -> '[wait]'), or change the KB's NLS_CHARACTERSET if you need full unicode."
                    };
                    raw = AttachWarning(raw, charsetWarn);
                }
            }
            catch (Exception ex)
            {
                Logger.Debug("[CHARSET-WARN] skipped: " + ex.Message);
            }

            // Issue #128: attach IDE concurrency warning if applicable
            if (concurrencyStatus != null && concurrencyStatus.HasWarning)
            {
                raw = AttachWarning(raw, concurrencyStatus.ToWarningObject(target, kbName));
            }

            // If write was executed against disk, nudge IDE message pump to trigger reload check
            if (!facadeArgs.DryRun && concurrencyStatus != null)
            {
                concurrencyStatus.TickleIde();
            }

            return raw;
        }

        internal static string AttachWarning(string jsonResponse, JObject warningObj)
        {
            if (string.IsNullOrWhiteSpace(jsonResponse) || warningObj == null) return jsonResponse;
            try
            {
                var parsed = JObject.Parse(jsonResponse);
                var existing = parsed["warnings"];
                JArray warnings;
                if (existing is JArray arr)
                {
                    warnings = arr;
                }
                else if (existing != null && existing.Type != JTokenType.Null)
                {
                    warnings = new JArray { existing.DeepClone() };
                }
                else
                {
                    warnings = new JArray();
                }

                string code = warningObj["code"]?.ToString();
                bool alreadyExists = false;
                if (!string.IsNullOrEmpty(code))
                {
                    foreach (var w in warnings)
                    {
                        if (w is JObject wObj && string.Equals(wObj["code"]?.ToString(), code, StringComparison.OrdinalIgnoreCase))
                        {
                            alreadyExists = true;
                            break;
                        }
                    }
                }
                if (!alreadyExists)
                {
                    warnings.Add(warningObj);
                }

                parsed["warnings"] = warnings;
                return parsed.ToString(Newtonsoft.Json.Formatting.None);
            }
            catch
            {
                return jsonResponse;
            }
        }

        // Optimistic-concurrency token for an object: its last-modification timestamp
        // (UTC ticks). Cheap, and advances on any save — the worker's own writes, the
        // background enrichment, or an external IDE edit. The watcher keeps the SDK's
        // LastUpdate current for externally-modified objects, so a token mismatch at
        // write time means the object moved on since the caller's read.
        internal static string ComputeVersionToken(global::Artech.Architecture.Common.Objects.KBObject obj)
        {
            if (obj == null) return null;
            try
            {
                string ticks = obj.LastUpdate.ToUniversalTime().Ticks.ToString(System.Globalization.CultureInfo.InvariantCulture);
                // Parent changes are persisted separately by EntityManager.UpdateParent and
                // do not consistently advance LastUpdate on GeneXus 18 U16. Include the
                // parent identity so a move invalidates optimistic-concurrency tokens just
                // like a normal content save. The token is intentionally opaque to clients.
                string parentIdentity = "root";
                try
                {
                    var parent = obj.Parent;
                    if (parent != null)
                    {
                        try { parentIdentity = parent.Guid.ToString("N"); }
                        catch { parentIdentity = parent.Name ?? "root"; }
                    }
                }
                catch { }
                return ticks + ":" + parentIdentity;
            }
            catch { return null; }
        }

        internal static string ComputeContentVersionToken(
            global::Artech.Architecture.Common.Objects.KBObject obj,
            string content)
        {
            string objectToken = ComputeVersionToken(obj);
            if (objectToken == null) return null;
            return objectToken + ":" + ComputeContentFingerprint(content);
        }

        internal static string ComputeContentFingerprint(string content)
        {
            using (var sha = System.Security.Cryptography.SHA256.Create())
            {
                byte[] bytes = System.Text.Encoding.UTF8.GetBytes(content ?? string.Empty);
                return BitConverter.ToString(sha.ComputeHash(bytes)).Replace("-", string.Empty).ToLowerInvariant();
            }
        }

        // The fingerprint (last segment) of the token a read of <partName> returns for <content>. Every part is
        // fingerprinted as it is, except a visual one (WebForm, Layout): the SDK rebuilds the layout of a form that was
        // never saved on each load, with new GUID ids, so its fingerprint ignores the value of those ids (see
        // VisualTokenCanonicalizer). The `sha256` of an export or of a write receipt stays ComputeContentFingerprint of the text.
        internal static string ComputePartContentFingerprint(string partName, string content)
            => ComputeContentFingerprint(WebFormXmlHelper.IsVisualPart(partName) ? VisualTokenCanonicalizer.Canonicalize(content) : content);

        internal static string ComposeContentVersionToken(string objectToken, string partName, string content)
            => objectToken == null ? null : objectToken + ":" + ComputePartContentFingerprint(partName, content);

        internal static string ComputePartContentVersionToken(
            global::Artech.Architecture.Common.Objects.KBObject obj,
            string partName,
            string content)
            => ComposeContentVersionToken(ComputeVersionToken(obj), partName, content);

        // Returns an error envelope when the object's current version token cannot be
        // safely checked or no longer matches the caller-supplied baseVersion, else
        // null (proceed). A supplied token is an explicit request for concurrency
        // protection, so an unreadable token must fail closed rather than silently
        // downgrading the write to last-writer-wins.
        private string CheckStaleVersion(string target, string partName, string typeFilter, string baseVersion)
        {
            string read;
            try
            {
                read = _objectService.ReadObjectSourceForVerification(target, partName, typeFilter);
            }
            catch
            {
                return BuildVersionCheckUnavailable(target, baseVersion);
            }

            JObject response;
            try
            {
                response = JObject.Parse(read);
            }
            catch
            {
                return BuildVersionCheckUnavailable(target, baseVersion);
            }

            if (string.Equals(response["status"]?.ToString(), "error", StringComparison.OrdinalIgnoreCase))
                return response.ToString(Newtonsoft.Json.Formatting.None);

            string current = response["versionToken"]?.ToString();
            if (string.IsNullOrWhiteSpace(current))
                return BuildVersionCheckUnavailable(target, baseVersion);

            if (string.Equals(current, baseVersion, StringComparison.Ordinal)) return null; // unchanged — proceed

            return McpResponse.Err(
                code: "StaleObject",
                message: "The object changed since you last read it (baseVersion no longer matches its current version). The edit was NOT applied, to avoid overwriting the newer version — e.g. a change made in the GeneXus IDE.",
                hint: "Re-read with genexus_read to get the current content and versionToken, re-apply your change on top of it, then retry the edit passing the new baseVersion.",
                nextSteps: new JArray(McpResponse.NextStep("genexus_read", new JObject { ["name"] = target }, "Fetch the current version before re-editing.")),
                target: target,
                extra: new JObject { ["expectedVersion"] = baseVersion, ["currentVersion"] = current });
        }

        private static string BuildVersionCheckUnavailable(string target, string expectedVersion)
        {
            return McpResponse.Err(
                code: "VersionCheckUnavailable",
                message: "The current versionToken could not be read, so the write was not attempted.",
                hint: "Re-read the object and retry with the returned versionToken, or omit baseVersion only when last-writer-wins behavior is intentional.",
                target: target,
                extra: new JObject
                {
                    ["expectedVersion"] = expectedVersion,
                    ["currentVersion"] = JValue.CreateNull()
                });
        }

        internal static string ValidateRequireObjectSaveArgs(string target, FacadeWriteArgs facadeArgs)
        {
            if (facadeArgs == null || !facadeArgs.RequireObjectSave) return null;

            // Full Source writes always require the transactional object save.
            if (string.Equals(facadeArgs.Mode, "full", StringComparison.OrdinalIgnoreCase)
                && string.Equals(facadeArgs.PartName, "Source", StringComparison.OrdinalIgnoreCase)) return null;

            if (!string.Equals(facadeArgs.Mode, "patch", StringComparison.OrdinalIgnoreCase))
            {
                return McpResponse.Err(
                    code: "RequireObjectSaveUnsupportedMode",
                    message: "requireObjectSave supports full Source or patch Events.",
                    hint: "Use mode=patch, part=Events, and pass the current versionToken as baseVersion.",
                    target: target);
            }

            if (!string.Equals(facadeArgs.PartName, "Events", StringComparison.OrdinalIgnoreCase))
            {
                return McpResponse.Err(
                    code: "RequireObjectSaveUnsupportedPart",
                    message: "requireObjectSave supports full Source or patch Events.",
                    hint: "Use part=Events or omit requireObjectSave for another source part.",
                    target: target);
            }

            return null;
        }

        internal static FacadeWriteArgs NormalizeFacadeArgs(JObject args)
        {
            args = args ?? new JObject();

            string facadeValidate = args["validate"]?.ToString();
            bool facadeDryRun = (args["dryRun"]?.ToObject<bool?>() ?? false)
                || string.Equals(facadeValidate, "only", StringComparison.OrdinalIgnoreCase);

            string mode = args["mode"]?.ToString();
            string partName = args["part"]?.ToString() ?? "Source";
            string typeFilter = args["type"]?.ToString();
            string operation = args["operation"]?.ToString() ?? "Replace";
            string context = args["context"]?.ToString();
            string content = args["content"]?.ToString() ?? string.Empty;
            string encoding = args["encoding"]?.ToString();

            if (args["content"] is JObject patchShape && string.Equals(mode, "patch", StringComparison.OrdinalIgnoreCase))
            {
                context = patchShape["find"]?.ToString() ?? context;
                content = patchShape["replace"]?.ToString() ?? string.Empty;
            }

            // An omitted verifyMode on a Structure part is semantic, so the attribute
            // description the SDK derives from the attribute name does not fail the
            // comparison (#525, #557). The default is keyed on the part only: mode=ops is
            // routed to ApplySemanticOps and never reaches this facade.
            string verifyMode = args["verifyMode"]?.ToString();
            if (string.IsNullOrWhiteSpace(verifyMode) && string.Equals(partName, "Structure", StringComparison.OrdinalIgnoreCase))
            {
                verifyMode = "semantic";
            }

            return new FacadeWriteArgs
            {
                Mode = mode,
                Validate = facadeValidate,
                PartName = partName,
                TypeFilter = typeFilter,
                DryRun = facadeDryRun,
                Operation = operation,
                Context = context,
                Content = content,
                ExpectedCount = args["expectedCount"]?.ToObject<int?>() ?? 1,
                VerifyRollback = args["verifyRollback"]?.ToObject<bool?>() ?? false,
                ReturnPostState = args["return_post_state"]?.ToObject<bool?>() ?? true,
                Verbose = args["verbose"]?.ToObject<bool?>() ?? false,
                ReplaceAll = args["replaceAll"]?.ToObject<bool?>() ?? false,
                ExplicitBase64 = string.Equals(encoding, "base64", StringComparison.OrdinalIgnoreCase),
                VerifyMode = verifyMode,
                RollbackOnFailure = args["rollbackOnFailure"]?.ToObject<bool?>() ?? false,
                AllowGridStructure = string.Equals(args["patternEditMode"]?.ToString(), "grid-column", StringComparison.OrdinalIgnoreCase),
                // Optimistic concurrency: the versionToken the caller got from the
                // genexus_read this edit is based on. When present, the write is
                // refused if the object changed since (StaleObject) — see the guard
                // in the facade. Accept a couple of aliases for ergonomics.
                BaseVersion = new[]
                {
                    args["baseVersion"]?.ToString(),
                    args["expectedVersion"]?.ToString(),
                    args["versionToken"]?.ToString()
                }.FirstOrDefault(token => !string.IsNullOrWhiteSpace(token)),
                AutoInjectVariables = args["autoDeclareVariables"]?.ToObject<bool?>()
                    ?? args["autoInjectVariables"]?.ToObject<bool?>()
                    ?? false,
                ForceWrite = args["forceWrite"]?.ToObject<bool?>() ?? false,
                ConcurrencyPolicy = args["concurrencyPolicy"]?.ToString() ?? "warn",
                RequireObjectSave = args["requireObjectSave"]?.ToObject<bool?>() ?? false
            };
        }

        internal sealed class FacadeWriteArgs
        {
            public string Mode { get; set; }
            public string Validate { get; set; }
            public string PartName { get; set; }
            public string TypeFilter { get; set; }
            public bool DryRun { get; set; }
            public string Operation { get; set; }
            public string Context { get; set; }
            public string Content { get; set; }
            public int ExpectedCount { get; set; }
            public bool VerifyRollback { get; set; }
            public bool ReturnPostState { get; set; }
            public bool Verbose { get; set; }
            public bool ReplaceAll { get; set; }
            public bool ExplicitBase64 { get; set; }
            public string VerifyMode { get; set; }
            public bool RollbackOnFailure { get; set; }
            public bool AllowGridStructure { get; set; }
            public string BaseVersion { get; set; }
            public bool AutoInjectVariables { get; set; }
            public bool ForceWrite { get; set; }
            public string ConcurrencyPolicy { get; set; }
            public bool RequireObjectSave { get; set; }
        }

        // Returns a deduped list of glyphs in the args payload that cannot
        // round-trip through codepage 1252 (KB default on Windows). Only scans
        // properties that contribute to the PERSISTED content — find/context
        // anchors describe the existing source we're matching against (and the
        // caller may legitimately be removing a lossy glyph), so flagging them
        // would produce spurious warnings.
        private static readonly System.Collections.Generic.HashSet<string> _readOnlyPatchKeys
            = new System.Collections.Generic.HashSet<string>(StringComparer.OrdinalIgnoreCase)
            { "find", "context", "anchor", "old_string", "expectedCount" };

        private static readonly System.Text.Encoding _win1252Encoding = System.Text.Encoding.GetEncoding(1252,
            new System.Text.EncoderExceptionFallback(),
            new System.Text.DecoderExceptionFallback());

        internal static System.Collections.Generic.List<string> CollectNonWin1252Glyphs(JObject args)
        {
            var result = new System.Collections.Generic.List<string>();
            if (args == null) return result;
            var seen = new System.Collections.Generic.HashSet<string>(StringComparer.Ordinal);

            ScanTokenForLossyGlyphs(args, _win1252Encoding, seen, result);
            return result;
        }

        private static void ScanTokenForLossyGlyphs(JToken token, System.Text.Encoding enc,
            System.Collections.Generic.HashSet<string> seen, System.Collections.Generic.List<string> result)
        {
            if (token == null || result.Count >= 20) return;
            switch (token.Type)
            {
                case JTokenType.Object:
                    foreach (var prop in ((JObject)token).Properties())
                    {
                        if (_readOnlyPatchKeys.Contains(prop.Name)) continue;
                        ScanTokenForLossyGlyphs(prop.Value, enc, seen, result);
                        if (result.Count >= 20) return;
                    }
                    break;
                case JTokenType.Array:
                    foreach (var item in (JArray)token)
                    {
                        ScanTokenForLossyGlyphs(item, enc, seen, result);
                        if (result.Count >= 20) return;
                    }
                    break;
                case JTokenType.String:
                    string s = token.Value<string>();
                    if (string.IsNullOrEmpty(s)) return;
                    // Fast path: if all characters are ASCII (<= 127), they are 100% representable in Win1252 with 0 allocations.
                    bool hasNonAscii = false;
                    for (int i = 0; i < s.Length; i++)
                    {
                        if (s[i] > 127) { hasNonAscii = true; break; }
                    }
                    if (!hasNonAscii) return;

                    var enumerator = System.Globalization.StringInfo.GetTextElementEnumerator(s);
                    while (enumerator.MoveNext())
                    {
                        string rune = (string)enumerator.Current;
                        if (rune.Length == 1 && rune[0] <= 127) continue;
                        try { enc.GetBytes(rune); }
                        catch (System.Text.EncoderFallbackException)
                        {
                            if (seen.Add(rune)) result.Add(rune);
                            if (result.Count >= 20) return;
                        }
                    }
                    break;
            }
        }

        public string WriteObject(string target, string partName, string code, string typeFilter = null, bool autoValidate = true, bool preferFastSourceSave = false, bool autoInjectVariables = true, bool dryRun = false, bool explicitBase64 = false, bool strictVerify = true, bool rollbackOnFailure = false, bool forceWrite = false, string baseVersion = null, string verifyMode = null, bool requireObjectSave = false, bool allowGridStructure = false)
        {
            using var sdkGate = SdkGate.Enter();
            partName = string.IsNullOrWhiteSpace(partName) ? "Source" : partName;
            if (requireObjectSave) preferFastSourceSave = false;
            // A blank verifyMode means "omitted": the gateway serializes an absent argument as a
            // JSON null whose JToken.ToString() is "", and resolving that for an XML part
            // (Structure, WebForm) would silently turn it into a strict exact verification.
            if (string.IsNullOrWhiteSpace(verifyMode)) verifyMode = null;
            if (verifyMode != null)
            {
                try { verifyMode = TextPersistenceVerifier.ResolveMode(verifyMode, partName); }
                catch (ArgumentException ex) { return McpResponse.Err(code: "InvalidVerifyMode", message: ex.Message, target: target); }
            }

            // Friction 2026-05-22 fix: hold the per-target lock around the
            // ENTIRE write pipeline (snapshot + internal write + wrap). This is
            // the canonical writer — PatchService, BulkWrite, and the JObject
            // facade all reach here, so the lock covers every parallel-edit case
            // (patch-vs-patch was bypassing the prior lock site). NotePerTargetWrite
            // fires on the success path so a sibling patch racing against this
            // write can detect the concurrent modification and report Stale.
            // DataSelector conditions: one expression per line; canonicalize (strip optional
            // trailing ';') up front so snapshot, write and post-save verification share one text form.
            if (DataSelectorConditionsEditor.IsConditionsPart(partName) && code != null
                && _objectService.FindObject(target, typeFilter) is Artech.Genexus.Common.Objects.DataSelector)
                code = DataSelectorConditionsEditor.Canonicalize(code);

            lock (AcquirePerTargetLock(target))
            {
                IDisposable operationLock = null;
                try
                {
                // The facade check happens before patch preparation, but another writer can
                // finish while that preparation is in progress. Re-check after acquiring the
                // canonical per-target lock so in-process writers cannot pass an old token into
                // WriteObjectInternal. External IDE writes still rely on the SDK transaction's
                // locking semantics and the post-save evidence below.
                if (!string.IsNullOrWhiteSpace(baseVersion))
                {
                    string staleErr = CheckStaleVersion(target, partName, typeFilter, baseVersion);
                    if (staleErr != null)
                        return staleErr;
                }

            // Advisory lock check — honours GXMCP_WRITE_OWNER_ID / GXMCP_WRITE_FORCE env vars.
            // Reads the .gx/locks/<target>__<part>.lock file written by genexus_multi_agent_lock.
            // Returns an error envelope immediately if a different, non-expired owner holds the lock.
            // Lock-check failures return a typed error and fail closed; a malformed or
            // unreadable lock must never be treated as permission to overwrite.
            if (!dryRun)
            {
                string advisoryOwnerId = GxMcp.Worker.Helpers.WritePipeline.CurrentOwnerId
                    ?? System.Environment.GetEnvironmentVariable("GXMCP_WRITE_OWNER_ID");
                bool advisoryForce = GxMcp.Worker.Helpers.WritePipeline.CurrentForce
                    || string.Equals(
                        System.Environment.GetEnvironmentVariable("GXMCP_WRITE_FORCE"), "1",
                        StringComparison.Ordinal);
                if (!string.IsNullOrWhiteSpace(advisoryOwnerId))
                {
                    string kbPathForLock = null;
                    try { kbPathForLock = _objectService.GetKbService().GetKbPath(); } catch { }
                    var lockError = GxMcp.Worker.Helpers.WritePipeline.AdvisoryLockCheck(
                        kbPathForLock, target, partName ?? "Source", advisoryOwnerId, advisoryForce);
                    if (lockError != null)
                        return lockError.ToString(Newtonsoft.Json.Formatting.None);

                    string operationLockError;
                    operationLock = TryAcquireOperationLock(
                        kbPathForLock,
                        target,
                        partName ?? "Source",
                        advisoryOwnerId,
                        advisoryForce,
                        out operationLockError);
                    if (operationLockError != null)
                        return operationLockError;
                }
            }

            // PERFORMANCE (instrumentation): wrap the entire write pipeline (SDK ops + validation +
            // persistedHash projection) in a Stopwatch so unusually-slow object saves surface in
            // worker_debug.log. Threshold 250ms matches user-performed friction: anything over that
            // is worth diagnosing.
            var sw = System.Diagnostics.Stopwatch.StartNew();

            // v2.6.6 FR#11 — pre-write snapshot. Capture prior persisted content
            // BEFORE WriteObjectInternal mutates SDK state. Snapshot is best-effort:
            // any failure logs at warn and DOES NOT block the write (the caller still
            // gets persistedHash + persistedSnippet on the response envelope).
            GxMcp.Worker.Helpers.EditSnapshotStore.SnapshotInfo snapshot = null;
            if (!dryRun)
            {
                snapshot = TryCapturePreWriteSnapshot(target, partName, typeFilter);
            }

            string raw;
            try
            {
                raw = WriteObjectInternal(
                    target, partName, code, typeFilter, autoValidate, preferFastSourceSave,
                    autoInjectVariables, dryRun, explicitBase64, strictVerify, forceWrite,
                    exactSource: string.Equals(verifyMode, "exact", StringComparison.OrdinalIgnoreCase),
                    rollbackOnFailure: rollbackOnFailure,
                    allowGridStructure: allowGridStructure);
            }
            finally
            {
                sw.Stop();
                if (sw.ElapsedMilliseconds > 250)
                {
                    Logger.Info($"[OBJ-SAVE-SLOW] {sw.ElapsedMilliseconds}ms target='{target}' part='{partName}' codeLen={code?.Length ?? 0} dryRun={dryRun}");
                }
            }
            // Keep the concurrency timestamp independent from the final dirty classification.
            // PatchService needs to detect a write that landed while it was running even when
            // post-save verification later classifies the result as WriteNotPersisted.
            if (!dryRun) StampPerTargetWrite(target);
            // v2.3.8 Task 3.4: every edit response carries persistedHash + persistedSnippet
            // (success, no-change, dry-run, rollback, or error).
            // Default sdkPath = typed-sdk; deeper writers (LayoutService raw-XML) tag their own
            // sdkPath first and WrapWithPersistedState is idempotent so it preserves that.
            string wrapped = WrapWithPersistedState(raw, target, string.IsNullOrWhiteSpace(partName) ? "Source" : partName, GxMcp.Worker.Helpers.WriteResultMeta.TypedSdk, snapshot?.PriorContent, code, typeFilter, verifyMode, requireObjectSave);

            // Issue #24 — never report WriteApplied when a non-empty source write
            // landed as an empty part on disk. Runs against the persistedHash the
            // wrap just computed; turns the silent data loss into a recoverable error.
            if (!dryRun)
                wrapped = ApplyEmptyPersistGuard(wrapped, target, partName, code);

            if (!dryRun && rollbackOnFailure && snapshot?.PriorContent != null)
                wrapped = RollbackFullWriteFailure(wrapped, target, partName, typeFilter, snapshot.PriorContent);
            else if (!dryRun && rollbackOnFailure && WebFormXmlHelper.IsVisualPart(partName))
            {
                try
                {
                    var noSnapshot = JObject.Parse(wrapped);
                    if (string.Equals(noSnapshot["commitState"]?.ToString(), "Committed", StringComparison.OrdinalIgnoreCase))
                    {
                        MarkVisualRollbackUnavailable(noSnapshot, "Rollback was not attempted because no complete pre-write snapshot was available.");
                        wrapped = noSnapshot.ToString(Newtonsoft.Json.Formatting.None);
                    }
                }
                catch { }
            }

            // Attach snapshot envelope to the response so callers can restore.
            if (snapshot != null)
            {
                // issue #31.2: a no-op write (WrapWithPersistedState flipped code to
                // WriteNoChange because persisted == prior) shouldn't keep the pre-write
                // snapshot .bak it just wrote — delete it and skip the snapshot envelope.
                bool wasNoOp = false;
                try { wasNoOp = string.Equals(JObject.Parse(wrapped)["code"]?.ToString(), "WriteNoChange", StringComparison.OrdinalIgnoreCase); }
                catch { }

                if (!wasNoOp)
                {
                    try
                    {
                        var parsed = JObject.Parse(wrapped);
                        parsed["snapshot"] = new JObject
                        {
                            ["path"] = snapshot.Path,
                            ["timestamp"] = snapshot.Timestamp,
                            ["guid"] = snapshot.Guid,
                            ["part"] = snapshot.Part,
                            ["compressed"] = snapshot.Compressed,
                            ["bytes"] = snapshot.Bytes
                        };
                        wrapped = parsed.ToString(Newtonsoft.Json.Formatting.None);
                    }
                    catch (Exception ex)
                    {
                        Logger.Debug("[SNAPSHOT] envelope attach failed: " + ex.Message);
                    }
                }
                else
                {
                    try { if (!string.IsNullOrEmpty(snapshot.Path) && System.IO.File.Exists(snapshot.Path)) System.IO.File.Delete(snapshot.Path); }
                    catch (Exception ex) { Logger.Debug("[SNAPSHOT] no-op cleanup failed: " + ex.Message); }
                }
            }
            // Dirty state waits for persisted-state verification and any rollback classification.
            // The write timestamp above intentionally remains independent from this decision.
            if (!dryRun && ShouldMarkTargetDirty(wrapped)) MarkTargetDirty(target);
            return wrapped;
                }
                finally
                {
                    operationLock?.Dispose();
                }
            } // end lock (AcquirePerTargetLock)
        }

        private static IDisposable TryAcquireOperationLock(
            string kbPath,
            string target,
            string part,
            string ownerId,
            bool force,
            out string error)
        {
            error = null;
            if (GxMcp.Worker.Helpers.WritePipeline.HasActiveOwnedLock(kbPath, target, part, ownerId))
                return null;

            string acquired;
            try
            {
                acquired = MultiAgentLockService.DispatchCore(kbPath, "acquire", target, part, ownerId, 300);
            }
            catch
            {
                error = McpResponse.Err(
                    code: "LockCheckFailed",
                    message: "The operation lock could not be acquired safely; the write was not attempted.",
                    hint: "Retry after checking permissions for the .gx/locks directory.",
                    target: target);
                return null;
            }

            JObject envelope;
            try { envelope = JObject.Parse(acquired); }
            catch
            {
                error = McpResponse.Err(
                    code: "LockCheckFailed",
                    message: "The operation lock could not be acquired safely; the write was not attempted.",
                    hint: "Retry after checking permissions for the .gx/locks directory.",
                    target: target);
                return null;
            }

            string code = envelope["code"]?.ToString();
            if (string.Equals(code, "AlreadyHeld", StringComparison.OrdinalIgnoreCase) && force)
                return null;
            // The AlreadyHeld refusal is an McpResponse.Err, so its code sits under error.code, not
            // at the top level. In every mode a forced write over a foreign lock proceeds without
            // taking or touching that lock.
            if (force
                && string.Equals((envelope["error"] as JObject)?["code"]?.ToString(), "AlreadyHeld", StringComparison.OrdinalIgnoreCase))
                return null;
            if (!string.Equals(code, "LockAcquired", StringComparison.OrdinalIgnoreCase))
            {
                error = acquired;
                return null;
            }

            return new OperationLockLease(kbPath, target, part, ownerId);
        }

        private sealed class OperationLockLease : IDisposable
        {
            private readonly string _kbPath;
            private readonly string _target;
            private readonly string _part;
            private readonly string _ownerId;
            private bool _disposed;

            internal OperationLockLease(string kbPath, string target, string part, string ownerId)
            {
                _kbPath = kbPath;
                _target = target;
                _part = part;
                _ownerId = ownerId;
            }

            public void Dispose()
            {
                if (_disposed) return;
                _disposed = true;
                try
                {
                    var release = JObject.Parse(MultiAgentLockService.DispatchCore(_kbPath, "release", _target, _part, _ownerId, 300));
                    if (!string.Equals((string)release["code"], "LockReleased", StringComparison.Ordinal))
                    {
                        string code = (string)release["error"]?["code"] ?? "Unknown";
                        Logger.Warn($"[WritePipeline] operation lock release declined: {code} (target '{_target}', part '{_part}')");
                    }
                }
                catch (Exception ex)
                {
                    Logger.Warn("[WritePipeline] operation lock release failed: " + ex.Message);
                }
            }
        }

        /// <summary>
        /// v2.6.6 FR#11 — capture the on-disk content of <paramref name="partName"/>
        /// to <c>&lt;kbPath&gt;/.gx/snapshots/&lt;guid&gt;-&lt;part&gt;-&lt;utc-iso&gt;.bak</c>
        /// before any destructive WriteObject. Returns the snapshot descriptor or
        /// <c>null</c> when the prior content could not be retrieved (no KB open,
        /// object missing, part has no textual representation, etc.).
        /// </summary>
        private GxMcp.Worker.Helpers.EditSnapshotStore.SnapshotInfo TryCapturePreWriteSnapshot(string target, string partName, string typeFilter)
        {
            if (string.IsNullOrWhiteSpace(target)) return null;
            try
            {
                var obj = _objectService.FindObject(target, typeFilter);
                if (obj == null) return null;
                string guid = null;
                try { guid = obj.Guid.ToString(); } catch { }
                if (string.IsNullOrEmpty(guid)) return null;

                string resolvedPart = string.IsNullOrWhiteSpace(partName) ? "Source" : partName;
                string priorContent = null;
                try
                {
                    // issue #43 #2 (incomplete snapshot): read the FULL part. Use the same
                    // uncached verification path as patch matching so the recovery snapshot
                    // cannot preserve a stale pre-edit source from the read cache.
                    string readJson = _objectService.ReadObjectSourceForVerification(target, resolvedPart, typeFilter);
                    if (!string.IsNullOrWhiteSpace(readJson)
                        && !TryReadCompleteVerificationSource(
                            readJson,
                            resolvedPart,
                            out priorContent,
                            out _,
                            out _,
                            out string snapshotReadFailure,
                            allowSerializedPart: true))
                    {
                        Logger.Debug("[SNAPSHOT] complete prior-read unavailable for " + target + "/" + resolvedPart + ": " + snapshotReadFailure);
                        return null;
                    }
                }
                catch (Exception readEx)
                {
                    Logger.Debug("[SNAPSHOT] prior-read failed for " + target + "/" + resolvedPart + ": " + readEx.Message);
                    return null;
                }
                if (priorContent == null) return null;

                string kbPath = null;
                try { kbPath = _objectService.GetKbService().GetKbPath(); } catch { }
                string snapshotRoot = GxMcp.Worker.Helpers.EditSnapshotStore.ResolveRoot(kbPath);

                return GxMcp.Worker.Helpers.EditSnapshotStore.SaveSnapshot(snapshotRoot, guid, resolvedPart, priorContent);
            }
            catch (Exception ex)
            {
                Logger.Warn("[SNAPSHOT] capture skipped for " + target + "/" + partName + ": " + ex.Message);
                return null;
            }
        }

        private string WriteObjectInternal(
            string target,
            string partName,
            string code,
            string typeFilter = null,
            bool autoValidate = true,
            bool preferFastSourceSave = false,
            bool autoInjectVariables = true,
            bool dryRun = false,
            bool explicitBase64 = false,
            bool strictVerify = true,
            bool forceWrite = false,
            bool exactSource = false,
            bool rollbackOnFailure = false,
            bool allowGridStructure = false)
        {
            try
            {
                partName = string.IsNullOrWhiteSpace(partName) ? "Source" : partName;

                // DEBUG ENCODING: Detect and decode Base64 if needed
                string decodedCode = code;
                bool usedBase64Sniff = false;
                if (!string.IsNullOrEmpty(code))
                {
                    if (explicitBase64)
                    {
                        // Explicit encoding:base64 flag — decode unconditionally.
                        try {
                            byte[] data = Convert.FromBase64String(code);
                            decodedCode = System.Text.Encoding.UTF8.GetString(data);
                            Logger.Info("[DEBUG-SAVE] Payload decoded from Base64 (explicit encoding:base64).");
                        } catch (Exception b64Ex) {
                            Logger.Warn($"[DEBUG-SAVE] encoding=base64 specified but decode failed: {b64Ex.Message}");
                        }
                    }
                    else if (code.EndsWith("=") && code.Length >= 20 && !code.Contains("\n") && !code.Contains(" "))
                    {
                        // Sniff: only try if it looks like a pure base64 token (no spaces/newlines)
                        // AND round-trip produces valid UTF-8 text without NUL bytes.
                        try {
                            byte[] data = Convert.FromBase64String(code);
                            string candidate = System.Text.Encoding.UTF8.GetString(data);
                            if (!candidate.Contains('\0') && candidate.Length > 0) {
                                decodedCode = candidate;
                                usedBase64Sniff = true;
                                Logger.Warn($"[DEBUG-SAVE] Base64 auto-detected via sniff (len={code.Length}); pass encoding:\"base64\" explicitly to suppress this warning.");
                            }
                        } catch { /* Not base64, use as is */ }
                    }
                }

                // Validate the text after optional Base64 decoding, before object
                // lookup, snapshots, transactions, or any SDK mutation. This also
                // protects the explicit encoding=base64 path from double-encoded
                // line breaks.
                if (TextPayloadGuard.AppliesToPart(partName))
                {
                    string literalLineBreakError = TextPayloadGuard.BuildWriteError(target, partName, "content", decodedCode);
                    if (literalLineBreakError != null) return literalLineBreakError;
                }

                Logger.Info(string.Format("[DEBUG-SAVE] Request received for {0} (Part: {1}, Code Length: {2})", target, partName, decodedCode?.Length ?? 0));

                // SP4.T1: When no type filter is given and the index contains multiple entries
                // with the same name (different types), return an inline alternatives array so
                // the caller can disambiguate without a separate list_objects round-trip.
                if (typeFilter == null && !target.Contains(":"))
                {
                    var candidates = _objectService.FindCandidateEntries(target);
                    // Only signal ambiguity when there are genuinely different types; a single
                    // entry (or all entries of the same type) is not ambiguous.
                    var distinctTypes = new System.Collections.Generic.HashSet<string>(StringComparer.OrdinalIgnoreCase);
                    foreach (var c in candidates) { if (!string.IsNullOrEmpty(c.Type)) distinctTypes.Add(c.Type); }
                    if (distinctTypes.Count > 1)
                    {
                        var alternatives = new JArray();
                        foreach (var c in candidates)
                        {
                            alternatives.Add(new JObject
                            {
                                ["name"] = c.Name,
                                ["type"] = c.Type,
                                ["parentPath"] = c.ParentPath ?? c.Path ?? string.Empty
                            });
                        }
                        return McpResponse.Err(
                            code: "AmbiguousObjectName",
                            message: "Ambiguous object name",
                            hint: "Disambiguate by passing 'type' or by using a fully-qualified parentPath. Retry with one of the alternatives' (name, type) pairs.",
                            nextSteps: new JArray(McpResponse.NextStep(
                                tool: "genexus_list_objects",
                                args: new JObject { ["name"] = target },
                                why: "Lists all objects matching the name with their type so you can pass the correct type parameter.")),
                            target: target,
                            extra: new JObject { ["alternatives"] = alternatives });
                    }
                }

                var obj = _objectService.FindObject(target, typeFilter);
                if (obj == null) {
                    Logger.Error("[DEBUG-SAVE] Object NOT FOUND: " + target);
                    return CreateWriteError(
                        "Object not found",
                        target,
                        partName,
                        "The shadow file points to an object that is not available in the active Knowledge Base."
                    );
                }

                Logger.Debug(string.Format("[DEBUG-SAVE] Object Found: {0} ({1})", obj.Name, obj.TypeDescriptor.Name));

                // K2BTools WebPanel Designer metadata is embedded in WebForm/Events
                // and has no PatternInstance or verified editor-regeneration
                // contract. Refuse designer-owned/protected edits before any SDK
                // part save, while leaving unrelated edits on the normal path.
                if (K2bWebPanelDesignerService.TryBuildEditRejection(
                        obj, partName, decodedCode, out string k2bDesignerRejection))
                    return k2bDesignerRejection;

                if (obj is Artech.Packages.Patterns.Objects.PatternSettings)
                    return Models.McpResponse.Err(code: "SettingsIsolationUnverified",
                        message: "Generic Settings writes are disabled. Use genexus_wwp settings_edit with dryRun=true; isolated SDK save events have not been certified.");

                if (DataSelectorConditionsEditor.Applies(obj, partName))
                {
                    return WriteDataSelectorConditions((Artech.Genexus.Common.Objects.DataSelector)obj, target, decodedCode, dryRun, forceWrite);
                }

                if (QueryStructureText.FindPart(obj) != null
                    && (partName.Equals("QueryStructure", StringComparison.OrdinalIgnoreCase)
                        || partName.Equals("Source", StringComparison.OrdinalIgnoreCase)))
                {
                    return WriteQueryStructure(obj, target, decodedCode, dryRun);
                }

                if (ThemeStyleEditHelper.Applies(obj, partName, out object stylePart))
                {
                    return WriteThemeStylePart(obj, target, partName, stylePart, decodedCode, dryRun, forceWrite);
                }

                if (PatternAnalysisService.IsPatternPart(partName))
                {
                    return WritePatternPart(obj, target, partName, decodedCode, dryRun, strictVerify, allowGridStructure);
                }

                if (IsWinFormPart(partName) && WinFormPartXml.Find(obj) != null)
                {
                    return WriteWinFormPart(obj, target, decodedCode, dryRun, forceWrite);
                }

                if (WebFormXmlHelper.IsVisualPart(partName))
                {
                    return WriteVisualPart(
                        obj, target, partName, decodedCode, dryRun, strictVerify, forceWrite,
                        rollbackOnFailure: rollbackOnFailure);
                }

                if (VariablesTextReceipt.Applies(partName)
                    && GxMcp.Worker.Structure.PartAccessor.GetPart(obj, partName) is global::Artech.Genexus.Common.Parts.VariablesPart validationVariables)
                {
                    try { VariableInjector.ValidateVariablesText(validationVariables, decodedCode); }
                    catch (ArgumentException ex)
                    {
                        return Models.McpResponse.Err(code: "VariablesDeclarationInvalid", message: ex.Message,
                            target: target, extra: new JObject { ["savePathExercised"] = false,
                                ["validationScope"] = "variables-dsl-types", ["persisted"] = false });
                    }
                }

                if (dryRun)
                {
                    var requestedPart = GxMcp.Worker.Structure.PartAccessor.GetPart(obj, partName);
                    if (requestedPart == null)
                    {
                        return Models.McpResponse.Err(
                            code: "PartNotFound",
                            message: "Part '" + partName + "' was not found on the resolved object.",
                            hint: "Read the object first and retry with one of its available parts.",
                            nextSteps: new JArray(Models.McpResponse.NextStep(
                                "genexus_read",
                                new JObject { ["name"] = target },
                                "Read the object to discover its available parts.")),
                            target: target,
                            extra: new JObject { ["part"] = partName, ["savePathExercised"] = false });
                    }

                    var pureErrors = new JArray();
                    if (partName.Equals("Source", StringComparison.OrdinalIgnoreCase)
                        || partName.Equals("Rules", StringComparison.OrdinalIgnoreCase)
                        || partName.Equals("Events", StringComparison.OrdinalIgnoreCase))
                    {
                        foreach (var error in CodeParser.Validate(decodedCode ?? string.Empty))
                            pureErrors.Add(new JObject { ["description"] = error, ["severity"] = "Error" });
                    }
                    if (pureErrors.Count > 0)
                    {
                        return Models.McpResponse.Err(
                            code: "SyntaxError",
                            message: pureErrors[0]["description"]?.ToString(),
                            hint: "Fix the pure syntax diagnostics before retrying the edit.",
                            target: target,
                            extra: new JObject
                            {
                                ["part"] = partName,
                                ["errors"] = pureErrors,
                                ["savePathExercised"] = false,
                                ["validationScope"] = "pure"
                            });
                    }

                    var preview = new JObject
                    {
                        ["part"] = partName,
                        ["resolvedObject"] = obj.Name,
                        ["resolvedType"] = obj.TypeDescriptor?.Name,
                        ["versionToken"] = ComputeVersionToken(obj),
                        ["details"] = "Part exists and pure syntax was checked; SDK save skipped.",
                        ["verified"] = new JArray("inputReceived", "partExists", "pureSyntax"),
                        ["validationScope"] = "pure",
                        ["savePathExercised"] = false,
                        ["persisted"] = false,
                        ["implicitLifecycleActions"] = new JArray()
                    };
                    if (partName.Equals("Variables", StringComparison.OrdinalIgnoreCase)
                        && requestedPart is global::Artech.Genexus.Common.Parts.VariablesPart variablesPart)
                    {
                        preview["validationScope"] = "variables-dsl-types";
                        preview["details"] = "Variables declarations and type references were validated; SDK save and metadata verification were not exercised.";
                        preview["verified"] = new JArray("inputReceived", "partExists", "variablesDsl", "typeReferences");
                        string before = VariableInjector.GetVariablesAsText(variablesPart);
                        preview["proposedChanges"] = new JObject
                        {
                            ["before"] = before,
                            ["requested"] = decodedCode,
                            ["inputDiffersFromCurrent"] = !string.Equals(before.Trim(), (decodedCode ?? string.Empty).Trim(), StringComparison.Ordinal)
                        };
                    }
                    return Models.McpResponse.Ok(target: target, code: "WriteDryRun", result: preview);
                }

                // ... (rest of the log)
                // 1. VIRTUAL/DSL PARTS INTERCEPTOR (Prioritize over physical part resolution for Structure)
                // issue #31.1: genexus_read / availableParts report an SDT's structure part as
                // "SDTStructure", so authors naturally write to part="SDTStructure". Without
                // accepting that alias here the write bypassed the DSL parser entirely and was a
                // silent no-op (the Numeric(len) token — and any structural change — was dropped).
                if (partName.Equals("Structure", StringComparison.OrdinalIgnoreCase)
                    || partName.Equals("SDTStructure", StringComparison.OrdinalIgnoreCase))
                {
                    var objToUpdate = _objectService.FindObject(target, typeFilter);
                    if (objToUpdate != null && (objToUpdate is global::Artech.Genexus.Common.Objects.Transaction || objToUpdate.TypeDescriptor.Name.Equals("SDT", StringComparison.OrdinalIgnoreCase)))
                    {
                        IReadOnlyList<GxMcp.Worker.Parsers.TransactionDslParser.CreatedGlobalIdentity> createdGlobals = null;
                        try {
                            string preSnapshot = null;
                            if (objToUpdate.TypeDescriptor.Name.Equals("SDT", StringComparison.OrdinalIgnoreCase))
                            {
                                try { preSnapshot = GxMcp.Worker.Helpers.StructureParser.SerializeToText(objToUpdate); } catch { }
                            }
                            StructureParser.ParseFromText(objToUpdate, decodedCode);
                            // issue #592 — the globals this parse created outlive the parse:
                            // the Transaction save comes next and is verified afterwards.
                            // Carry their identities on the receipt so a rollback after a
                            // failed verification can undo them, and the caller can see them.
                            createdGlobals = GxMcp.Worker.Parsers.TransactionDslParser.TakeCommittedGlobals();
                            objToUpdate.EnsureSave();
                            StampObjectRevisionDates(objToUpdate, objToUpdate.Model as global::Artech.Architecture.Common.Objects.KBModel);
                            // Friction-report 05-13 #2: a Structure write on an SDT or Transaction
                            // must commit synchronously, not via the debounced ScheduleFlush()
                            // timer. Subsequent requests (e.g. a Procedure that references
                            // &Var.Field) re-validate against the persisted KB. If the SDT items
                            // are still only in-memory when the next save runs, the validator
                            // reloads from disk (still seed-only) and fires `src0216 propriedade
                            // inválida` on the field access. Force the flush here so disk reflects
                            // the new items before we return Success.
                            ScheduleFlush(force: true);

                            // Friction-report 05-13 #2 deeper finding: the SDK persists the
                            // SDT to the Design model and to disk, but a parallel Prototype
                            // model (model id 2) — used by the validator when other objects
                            // consume this SDT — never gets the corresponding
                            // ModelEntityVersion rows for the SDTLevelEntity/SDTItemEntity
                            // names. IDE-created SDTs have those rows; SDK-create-via-MCP
                            // doesn't propagate them. Mirror Model 1 → Model 2 for our
                            // newly-saved SDT directly in SQL so the validator can resolve
                            // `&Var.<Field>` from the prototype model after this Structure
                            // write.
                            if (objToUpdate.TypeDescriptor.Name.Equals("SDT", StringComparison.OrdinalIgnoreCase))
                            {
                                try
                                {
                                    string kbPath = _objectService.GetKbService().GetKbPath();
                                    GxMcp.Worker.Helpers.SdtModelPropagation.TryPropagateToPrototypeModel(objToUpdate, kbPath);
                                }
                                catch (Exception propEx)
                                {
                                    Logger.Warn("[SDT-PROP] propagation failed for " + target + ": " + propEx.Message);
                                }
                            }

                            _objectService.MarkReadCacheDirty(objToUpdate, partName);

                            // Friction-report 05-13 #2: confirm the Save actually persisted the
                            // new items by re-reading the structure from a forced cache miss.
                            // If the DSL we just wrote doesn't round-trip, the SDT structure
                            // part is in the stale-tree failure mode and the validator on the
                            // next consumer (Procedure that references &Var.Field) will report
                            // `src0216` even though our Success response said otherwise.
                            bool roundTripMismatch = false;
                            string[] unappliedMembers = null;
                            try
                            {
                                var verifyObj = _objectService.FindObject(target, typeFilter);
                                if (verifyObj != null)
                                {
                                    _objectService.MarkReadCacheDirty(verifyObj, partName);
                                    string persisted = GxMcp.Worker.Helpers.StructureParser.SerializeToText(verifyObj);
                                    if (!StructureDslMatches(decodedCode, persisted))
                                    {
                                        roundTripMismatch = true;
                                        unappliedMembers = StructureRoundTripMissingLines(decodedCode, persisted);
                                        Logger.Warn("[DEBUG-SAVE] SDT Structure round-trip mismatch for " + target + ". expected=\"" + SdkReflection.Truncate(decodedCode, 200) + "\" persisted=\"" + SdkReflection.Truncate(persisted, 200) + "\"");
                                    }
                                }
                            }
                            catch (Exception verEx)
                            {
                                Logger.Debug("[DEBUG-SAVE] SDT round-trip verify threw: " + verEx.Message);
                            }

                            if (roundTripMismatch)
                            {
                                // issue #542: the SDK accepted the Save but dropped part of the
                                // request (e.g. a member type change, leaving VARCHAR(7) for a
                                // requested NUMERIC(7)). Restore the pre-write structure and prove
                                // the restore by re-reading it: `rolledBack` is that evidence, not
                                // the fact that a snapshot existed.
                                bool rollbackAttempted = preSnapshot != null;
                                bool rolledBack = false;
                                string rollbackError = null;
                                if (rollbackAttempted)
                                {
                                    try
                                    {
                                        StructureParser.ParseFromText(objToUpdate, preSnapshot);
                                        objToUpdate.EnsureSave();
                                        ScheduleFlush(force: true);
                                        _objectService.MarkReadCacheDirty(objToUpdate, partName);
                                        var restoredObj = _objectService.FindObject(target, typeFilter);
                                        if (restoredObj == null)
                                        {
                                            rollbackError = "The object could not be re-read after the rollback save.";
                                        }
                                        else
                                        {
                                            _objectService.MarkReadCacheDirty(restoredObj, partName);
                                            string restored = GxMcp.Worker.Helpers.StructureParser.SerializeToText(restoredObj);
                                            rolledBack = StructureDslMatches(preSnapshot, restored);
                                            if (!rolledBack)
                                                rollbackError = "The rollback save completed but the re-read structure still lacks: "
                                                    + string.Join("; ", StructureRoundTripMissingLines(preSnapshot, restored)) + ".";
                                        }
                                    }
                                    catch (Exception rbEx)
                                    {
                                        rollbackError = rbEx.Message;
                                        Logger.Warn("[DEBUG-SAVE] SDT rollback to preSnapshot failed: " + rbEx.Message);
                                    }
                                }
                                else
                                {
                                    rollbackError = "No pre-write Structure snapshot was captured for this object type; rollback was not attempted.";
                                }
                                string roundTripError = BuildStructureRoundTripMessage(unappliedMembers, rolledBack, rollbackError);
                                var notPersisted = new JObject
                                {
                                    ["persistedVerified"] = false,
                                    ["persistedVerifyError"] = roundTripError,
                                    ["unappliedMembers"] = new JArray(unappliedMembers ?? new string[0]),
                                    ["rollbackAttempted"] = rollbackAttempted,
                                    ["rolledBack"] = rolledBack
                                };
                                if (rollbackError != null) notPersisted["rollbackError"] = rollbackError;
                                AttachCreatedGlobals(notPersisted, createdGlobals);
                                return Models.McpResponse.Err(
                                    code: "WriteNotPersisted",
                                    message: roundTripError,
                                    hint: "Re-read with genexus_read part=Structure. To change an existing member's type, use genexus_structure action=update_visual mode=replace with expectedVersion; it reports the exact member and field the SDK rejected. If the SDK still refuses the type change, remove the member and add it again with the new type.",
                                    target: target,
                                    extra: notPersisted);
                            }

                            var okPayload = new JObject
                            {
                                ["details"] = "Structure DSL successfully applied",
                                ["persistedVerified"] = true
                            };
                            AttachCreatedGlobals(okPayload, createdGlobals);
                            return Models.McpResponse.Ok(
                                target: target,
                                code: "WriteApplied",
                                result: okPayload);
                        } catch (GxMcp.Worker.Parsers.StructureRemovalException remEx) {
                            // issue #36.1 — mode:full / remove_attribute is authoritative. When the
                            // SDK refuses to drop an attribute, abort the whole write (nothing is
                            // saved — EnsureSave never ran) and return a hard error instead of a
                            // silent additive merge reported as success.
                            Logger.Error("[DEBUG-SAVE] Structure removal failed for " + target + ": " + remEx.Message);
                            // B9: the cause is not always "key in use". When the SDK build
                            // exposes no removal API at all (SDK-API-UNSUPPORTED marker from
                            // TransactionDslParser), blaming an FK/relation sends the agent
                            // chasing a dependency that doesn't exist. Branch the hint.
                            bool apiUnsupported = remEx.Message?.IndexOf("SDK-API-UNSUPPORTED", StringComparison.OrdinalIgnoreCase) >= 0;
                            return Models.McpResponse.Err(
                                code: apiUnsupported ? "StructureAttributeRemovalUnsupported" : "StructureAttributeNotRemoved",
                                message: BuildStructureRemovalAbortMessage(remEx.Message),
                                hint: apiUnsupported
                                    ? "Removing an attribute from a Transaction is not writable through the standard SDK collection in this build. Try genexus_structure action=remove_attribute, or remove the attribute from the KB Explorer / Transaction Structure editor in the GeneXus IDE. (Renaming and adding attributes ARE supported via the MCP.)"
                                    : "mode:full and remove_attribute are authoritative — they will not silently keep an attribute. The SDK refused to drop the attribute(s) above, usually because a key is still referenced by a foreign key, relation, or index elsewhere. Try genexus_structure action=remove_attribute, or remove those usages first (or rename the attribute instead of replacing it), then retry.",
                                nextSteps: new JArray(McpResponse.NextStep(
                                    tool: "genexus_read",
                                    args: new JObject { ["name"] = target, ["part"] = "Structure" },
                                    why: "Returns the current Structure so you can see which attributes remain and plan the removal.")),
                                target: target);
                        } catch (Exception ex) {
                            Logger.Error("[DEBUG-SAVE] Error parsing Structure DSL: " + ex.Message);
                            // A failure after the parse (save step) leaves the parse's globals
                            // in the KB; keep them on the envelope so the rollback can undo them.
                            var syntaxExtra = new JObject();
                            AttachCreatedGlobals(syntaxExtra, createdGlobals);
                            return Models.McpResponse.Err(
                                code: "StructureSyntaxInvalid",
                                message: $"Invalid Structure Syntax: {ex.Message}",
                                hint: "Check the DSL for typos in attribute names or type identifiers. Re-read the object to see its current Structure before editing.",
                                nextSteps: new JArray(McpResponse.NextStep(
                                    tool: "genexus_read",
                                    args: new JObject { ["name"] = target, ["part"] = "Structure" },
                                    why: "Returns the current Structure DSL so you can diff against your attempted change.")),
                                target: target,
                                extra: syntaxExtra.HasValues ? syntaxExtra : null);
                        }
                    }
                }

                // issue #26 (Humberto DSO case): a Design System object keeps tokens and
                // styles in two separate ISource parts. When the caller writes the generic
                // "Source"/"Code" alias with a combined `tokens {…} styles {…}` blob, split it
                // and write the styles block to the Styles part here (side-effect), then
                // redirect the main write below to the Tokens block. A single obj.Save()
                // persists both dirtied parts. Without this the whole blob landed in Tokens
                // and Styles stayed empty. Non-DSO writes and explicit Tokens/Styles targets
                // are unaffected.
                if (GxMcp.Worker.Structure.PartAccessor.IsDesignSystem(obj)
                    && (partName.Equals("Source", StringComparison.OrdinalIgnoreCase)
                        || partName.Equals("Code", StringComparison.OrdinalIgnoreCase))
                    && GxMcp.Worker.Helpers.DesignSystemSourceSplitter.TrySplit(decodedCode, out string dsTokens, out string dsStyles))
                {
                    // A Design System keeps tokens and styles in two separate ISource parts.
                    // The generic "Source"/"Code" write carries one combined blob; split it and
                    // route each block to its own part. The main write path below handles ONE
                    // part (with the no-change guard + snapshot + save); the other block, when it
                    // has changed, is applied here as a side-effect and rides the single obj.Save().
                    //
                    // Critical: the main target must be a block that ACTUALLY changed, and the
                    // side-effect must only touch a part when it changed. Redirecting the main
                    // write to an unchanged block makes the no-change guard return WriteNoChange
                    // WITHOUT calling Save(), which silently drops the changed sibling written as
                    // a side-effect. GetPart("Tokens"/"Styles") resolves to the same instances
                    // used here, so comparisons/sets are on the real parts.
                    var tokensSrcPart = GxMcp.Worker.Structure.PartAccessor.GetDesignSystemPart(obj, styles: false) as global::Artech.Architecture.Common.Objects.ISource;
                    var stylesSrcPart = GxMcp.Worker.Structure.PartAccessor.GetDesignSystemPart(obj, styles: true) as global::Artech.Architecture.Common.Objects.ISource;

                    bool tokensChanged = dsTokens != null && tokensSrcPart != null
                        && !WritePolicy.IsUnchangedSourceWrite(tokensSrcPart.Source, dsTokens);
                    bool stylesChanged = dsStyles != null && stylesSrcPart != null
                        && !WritePolicy.IsUnchangedSourceWrite(stylesSrcPart.Source, dsStyles);

                    if (tokensChanged)
                    {
                        // Tokens is the main write. If styles also changed, apply it as a
                        // side-effect so both persist on the single save.
                        if (stylesChanged)
                        {
                            stylesSrcPart.Source = dsStyles;
                            Logger.Info("[DSO-SPLIT] Wrote styles block to Styles part as side-effect (" + dsStyles.Length + " chars).");
                        }
                        partName = "Tokens";
                        decodedCode = dsTokens;
                    }
                    else if (stylesChanged)
                    {
                        // Only styles changed — make it the main write directly; no side-effect,
                        // so the no-change guard compares the real (unwritten) Styles part.
                        partName = "Styles";
                        decodedCode = dsStyles;
                    }
                    else if (dsTokens != null)
                    {
                        // Neither block changed (or parts unresolved) — fall through with Tokens
                        // as the target so the guard returns a legitimate WriteNoChange.
                        partName = "Tokens";
                        decodedCode = dsTokens;
                    }
                    else if (dsStyles != null)
                    {
                        partName = "Styles";
                        decodedCode = dsStyles;
                    }
                }

                global::Artech.Architecture.Common.Objects.KBObjectPart part = GxMcp.Worker.Structure.PartAccessor.GetPart(obj, partName);

                if (part == null) {
                    Logger.Error("[DEBUG-SAVE] Part NOT FOUND in object: " + partName);
                    return CreateWriteError(
                        $"Part '{partName}' not found in {obj.TypeDescriptor.Name}",
                        target,
                        partName,
                        "The object does not expose the requested part.",
                        obj
                    );
                }

                if (part is global::Artech.Genexus.Common.Parts.EXOStructurePart)
                    return Models.McpResponse.Err(code: "ExternalObjectTypedAuthoringRequired",
                        message: "Generic part deserialization does not import External Object member collections.",
                        hint: "Use genexus_authoring action=add_external_method and verify with genexus_read part=EXOStructure or an official XPZ export.", target: target);

                // Issue #24 — skip the no-change short-circuit when a prior write to this
                // part persisted empty. The in-memory Source still holds the content the
                // SDK dropped, so it would falsely compare equal to the incoming code and
                // lock the caller into WriteNoChange forever. Re-attempt the save instead.
                if (part is global::Artech.Architecture.Common.Objects.ISource existingSourcePart &&
                    !IsEmptyPersistPending(target, partName) &&
                    WritePolicy.IsUnchangedSourceWrite(existingSourcePart.Source, decodedCode, exactSource))
                {
                    Logger.Info("[DEBUG-SAVE] Content is identical. Skipping validation and Save.");
                    return Models.McpResponse.Ok(
                        target: target,
                        code: "WriteNoChange",
                        result: new JObject { ["details"] = "No change" });
                }

                if (part is global::Artech.Genexus.Common.Parts.VariablesPart unchangedVariables)
                {
                    if (VariablesDeclarationSetEquals(VariableInjector.GetVariablesAsText(unchangedVariables), decodedCode))
                        return Models.McpResponse.Ok(target: target, code: "WriteNoChange",
                            result: new JObject { ["details"] = "Variables DSL is unchanged; no setters or Save were executed.",
                                ["savePathExercised"] = false, ["verificationScope"] = "variables-dsl", ["metadataVerified"] = false });
                }

                // Nirvana v19.4: Auto-Healing (Pre-save validation)
                if (autoValidate && _validationService != null && !partName.Equals("Variables", StringComparison.OrdinalIgnoreCase) && !partName.Equals("Structure", StringComparison.OrdinalIgnoreCase))
                {
                    string validationRes = _validationService.ValidateCode(target, partName, decodedCode);
                    var valJson = JObject.Parse(validationRes);
                    if (valJson["status"]?.ToString() == "Error")
                    {
                        string firstError = valJson["errors"]?[0]?["description"]?.ToString()
                            ?? valJson["error"]?.ToString()
                            ?? "Validation failed.";

                        // If the SDK only returned a generic "Erro" with no diagnostics, the pre-flight
                        // is uninformative. Fall through to the real save so the EnsureSave path can
                        // throw with the full SDK message ("src0059: …", etc).
                        bool isUninformative = string.Equals(firstError?.Trim(), "Erro", StringComparison.OrdinalIgnoreCase);
                        if (isUninformative)
                        {
                            Logger.Warn($"[AUTO-HEALING] Pre-flight returned generic 'Erro' for {target} ({partName}); proceeding to real save for detailed diagnostics.");
                        }
                        else
                        {
                            Logger.Warn($"[AUTO-HEALING] Blocked invalid code for {target} ({partName}): {firstError}");
                            return validationRes; // Return the error immediately to the LLM
                        }
                    }
                }

                // 1. SET CONTENT
                bool contentSet = false;
                IReadOnlyList<VariableInjector.InjectedVariable> autoCreatedVariables = null;
                if (part is global::Artech.Genexus.Common.Parts.VariablesPart varPart)
                {
                    VariableInjector.SetVariablesFromText(varPart, decodedCode);
                    contentSet = true;
                }
                else if (part is global::Artech.Architecture.Common.Objects.ISource sourcePart)
                {
                    sourcePart.Source = decodedCode;
                    
                    // Auto-inject variables based on the new code (Optimized with Index)
                    if (autoInjectVariables)
                    {
                        try {
                            var index = _objectService.GetKbService().GetIndexCache().GetIndex();
                            autoCreatedVariables = VariableInjector.InjectVariables(obj, decodedCode, index);
                        } catch (Exception ex) {
                            Logger.Warn("[DEBUG-SAVE] Auto-inject variables failed: " + ex.Message);
                        }
                    }
                    contentSet = true;
                }
                else if (TrySetDocumentationContent(part, decodedCode, out string docDiagnostic))
                {
                    Logger.Info("[DEBUG-SAVE] Documentation content set via " + docDiagnostic);
                    contentSet = true;
                }
                else
                {
                    try {
                        if (decodedCode.Trim().StartsWith("<") && !partName.Equals("Structure", StringComparison.OrdinalIgnoreCase)) {
                            part.DeserializeFromXml(decodedCode);
                            contentSet = true;
                        } else {
                            var contentProp = part.GetType().GetProperty("Source", BindingFlags.Public | BindingFlags.Instance)
                                           ?? part.GetType().GetProperty("Content", BindingFlags.Public | BindingFlags.Instance);
                            if (contentProp != null && contentProp.CanWrite) {
                                contentProp.SetValue(part, decodedCode);
                                contentSet = true;
                            }
                        }
                    } catch (Exception ex) {
                        // Surface the underlying error so the agent gets actionable feedback
                        // instead of a generic "could not set content" downstream.
                        Logger.Warn($"[DEBUG-SAVE] Content set failed for {target} ({partName}): {ex.Message}");
                    }
                }

                if (!contentSet) {
                    Logger.Warn("[DEBUG-SAVE] No suitable method found to update part content.");
                }

                // 2. FORCE DIRTY (Crucial)
                // SdkReflection.MarkDirty checks CanWrite and the property type before
                // SetValue. The previous code called SetValue unguarded, so on a major
                // that exposes a read-only `Dirty` the call threw, the outer catch
                // swallowed it, and BOTH the part and its object stayed clean — a
                // write that reported success and persisted nothing. A false return
                // is now visible instead of silent.
                bool partMarkedDirty = SdkReflection.MarkDirty(part);
                bool objectMarkedDirty = SdkReflection.MarkDirty(obj);
                if (!partMarkedDirty || !objectMarkedDirty)
                {
                    Logger.Debug("[DEBUG-SAVE] Force Dirty incomplete: part=" + partMarkedDirty
                        + " object=" + objectMarkedDirty
                        + " (no writable bool Dirty/IsDirty on "
                        + (partMarkedDirty ? obj.GetType().Name : part.GetType().Name) + ").");
                }

                // 3. PERSISTENCE SEQUENCE
                bool metadataStampPersisted = false;
                try
                {
                    EnsurePersistenceWarmup();

                    if (preferFastSourceSave &&
                        part is global::Artech.Architecture.Common.Objects.ISource &&
                        WritePolicy.IsLogicalSourcePart(partName))
                    {
                        try
                        {
                            var saveMethod = obj.GetType().GetMethod("Save", BindingFlags.Public | BindingFlags.Instance, null, Type.EmptyTypes, null);
                            if (saveMethod != null)
                            {
                                Logger.Info("[DEBUG-SAVE] Fast persistence path: obj.Save() without explicit transaction.");
                                saveMethod.Invoke(obj, null);
                                metadataStampPersisted = StampObjectRevisionDates(obj, _objectService.GetKbService().GetKB()?.DesignModel);
                                ScheduleFlush();
                                _objectService.MarkReadCacheDirty(obj, partName);
                                {
                                    var fpResult = new JObject
                                    {
                                        ["fastPath"] = "save_without_transaction",
                                        ["metadataStampPersisted"] = metadataStampPersisted
                                    };
                                    string fpMsgs = GetSdkMessagesSafe(part);
                                    if (!string.IsNullOrWhiteSpace(fpMsgs)) fpResult["sdkMessages"] = fpMsgs;
                                    WritePolicy.AddAutoCreatedVariables(fpResult, autoCreatedVariables);
                                    return Models.McpResponse.Ok(target: target, code: "WriteApplied", result: fpResult);
                                }
                            }

                            Logger.Info("[DEBUG-SAVE] Fast persistence path fallback: obj.EnsureSave(false) without explicit transaction.");
                            obj.EnsureSave(false);
                            metadataStampPersisted = StampObjectRevisionDates(obj, _objectService.GetKbService().GetKB()?.DesignModel);
                            ScheduleFlush();
                            _objectService.MarkReadCacheDirty(obj, partName);
                            {
                                var fpResult = new JObject
                                {
                                    ["fastPath"] = "ensure_save_without_transaction",
                                    ["metadataStampPersisted"] = metadataStampPersisted
                                };
                                string fpMsgs = GetSdkMessagesSafe(part);
                                if (!string.IsNullOrWhiteSpace(fpMsgs)) fpResult["sdkMessages"] = fpMsgs;
                                WritePolicy.AddAutoCreatedVariables(fpResult, autoCreatedVariables);
                                return Models.McpResponse.Ok(target: target, code: "WriteApplied", result: fpResult);
                            }
                        }
                        catch (Exception fastEx)
                        {
                            Logger.Warn("[DEBUG-SAVE] Fast persistence path failed. Falling back to full transaction path. Reason: " + fastEx.Message);
                        }
                    }

                    var kb = _objectService.GetKbService().GetKB();
                    if (kb == null) throw new Exception("KB not opened");

                    // 1. Start Transaction
                    Logger.Info("[DEBUG-SAVE] Starting SDK Transaction...");
                    var transaction = kb.BeginTransaction();
                    string failureStage = "transaction";
                    string retryStrategy = "standard";
                    string lastSdkMessages = string.Empty;
                    bool transactionCommitted = false;
                    bool transactionFinished = false;
                    string finalizeError = null;
                    // Block KbWatcher from polling DesignModel.Objects while we're inside the tx.
                    var writeGate = KbWatcherService.AcquireWriteGate();

                    try {
                        // 2. Checkout
                        try {
                            var checkoutMethod = obj.GetType().GetMethod("Checkout", BindingFlags.Public | BindingFlags.Instance);
                            checkoutMethod?.Invoke(obj, null);
                            Logger.Debug("[DEBUG-SAVE] SDK Checkout invoked.");
                        } catch (Exception coEx) {
                            // Checkout failure is usually benign (object not under VC), but
                            // a hard error here can cascade into "object not editable" later.
                            Logger.Debug("[DEBUG-SAVE] SDK Checkout skipped: " + coEx.Message);
                        }

                        // 3. Save Part (CRITICAL: Save the part explicitly first)
                        failureStage = "part_save";
                        Logger.Info(string.Format("[DEBUG-SAVE] Invoking part.Save() for {0}...", part.TypeDescriptor?.Name));
                        bool skippedPartSave = false;
                        if ((preferFastSourceSave || WritePolicy.IsLogicalSourcePart(partName)) &&
                            part is global::Artech.Architecture.Common.Objects.ISource)
                        {
                            skippedPartSave = true;
                            retryStrategy = "object_save_only_fast_path";
                            Logger.Info($"[DEBUG-SAVE] Fast source save path enabled for {target} ({partName}). Skipping part.Save().");
                        }
                        else
                        {
                            try {
                                part.Save();
                                Logger.Info("[DEBUG-SAVE] part.Save() completed.");
                            } catch (Exception exPart) {
                                string partMsgs = GetSdkMessagesSafe(part);
                                lastSdkMessages = partMsgs;
                                var saveIssues = SdkDiagnosticsHelper.GetDiagnostics(obj);
                                if (ShouldRetryWithoutPartSave(partName, part, exPart, partMsgs, saveIssues))
                                {
                                    skippedPartSave = true;
                                    retryStrategy = "object_save_only";
                                    Logger.Warn($"[DEBUG-SAVE] part.Save() failed generically for {target} ({partName}). Retrying with object-level save only.");
                                }
                                else
                                {
                                    string detailText = WritePolicy.BuildFailureDetails(partMsgs, saveIssues);
                                    Logger.Warn($"[DEBUG-SAVE] part.Save() threw exception: {exPart.Message}. Details: {detailText}");
                                    throw new Exception(
                                        string.IsNullOrWhiteSpace(detailText)
                                            ? $"Part save failed: {exPart.Message}"
                                            : $"Part save failed: {exPart.Message}. Details: {detailText}",
                                        exPart);
                                }
                            }
                        }

                        // Check for messages even if it didn't throw (some SDK errors are non-throwing)
                        string checkMsgs = GetSdkMessagesSafe(part);
                        lastSdkMessages = checkMsgs;
                        if (!skippedPartSave && !string.IsNullOrEmpty(checkMsgs) && (checkMsgs.Contains("Erro") || checkMsgs.Contains("Error"))) {
                            Logger.Warn($"[DEBUG-SAVE] part.Save() reported internal errors: {checkMsgs}");
                            throw new Exception($"Part save reported errors: {checkMsgs}");
                        }

                        // 4. Save Object (Unified approach)
                        try 
                        {
                            failureStage = "object_save";
                            Logger.Info($"[DEBUG-SAVE] Invoking obj.EnsureSave(check: {autoValidate.ToString().ToLowerInvariant()})...");
                            // PatchService deliberately passes autoValidate=false: a best-effort
                            // source patch must not run a full-object Validate pass and block the
                            // single STA worker on unrelated legacy errors. The previous hardcoded
                            // true made the public validation mode ineffective.
                            obj.EnsureSave(autoValidate);
                            Logger.Info($"[DEBUG-SAVE] obj.EnsureSave({autoValidate.ToString().ToLowerInvariant()}) completed.");
                        }
                        catch (Exception ex) when (autoValidate && (ex.Message.Contains("Validation failed") || ex.Message.Contains("Save failed")))
                        {
                            Logger.Warn($"[DEBUG-SAVE] Standard save failed: {ex.Message}. Retrying with check=false...");
                            // RETRY WITHOUT VALIDATION (User request)
                            retryStrategy = retryStrategy == "standard" ? "ensure_save_without_validation" : $"{retryStrategy}+ensure_save_without_validation";
                            obj.EnsureSave(false);
                            Logger.Info("[DEBUG-SAVE] obj.EnsureSave(false) completed successfully.");
                        }
                        
                        // 5. Transaction Commit
                        failureStage = "commit";
                        Logger.Info("[DEBUG-SAVE] Committing SDK Transaction...");
                        transaction.Commit();
                        transactionCommitted = true;
                        transactionFinished = true;
                        metadataStampPersisted = StampObjectRevisionDates(obj, kb.DesignModel);
                        Logger.Info("[DEBUG-SAVE] SDK Transaction Committed.");
                    }
                    catch (Exception ex)
                    {
                        Logger.Error("[DEBUG-SAVE] SDK TRANSACTION ERROR: " + ex.ToString());
                        var issues = SdkDiagnosticsHelper.GetDiagnostics(obj);
                        // After a Commit-stage failure, the transaction may already be in a
                        // half-finalized state where Rollback throws. Guard it so we still
                        // return the structured error JSON instead of crashing the worker.
                        if (!transactionCommitted)
                        {
                            try { transaction.Rollback(); }
                            catch (Exception rbEx)
                            {
                                Logger.Warn("[DEBUG-SAVE] Rollback after error also failed: " + rbEx.Message);
                                finalizeError = rbEx.Message;
                            }
                        }
                        transactionFinished = true;
                        lastSdkMessages = string.IsNullOrWhiteSpace(lastSdkMessages) ? GetSdkMessagesSafe(part) : lastSdkMessages;
                        return CreateTransactionErrorResponse(target, partName, failureStage, ex, issues, retryStrategy, lastSdkMessages, obj, decodedCode).ToString();
                    }
                    finally
                    {
                        // Defense in depth: ensure the transaction is never left undisposed,
                        // even if Commit/Rollback escaped via a path we didn't anticipate.
                        if (!transactionFinished && !transactionCommitted)
                        {
                            try { transaction.Rollback(); }
                            catch (Exception rollbackEx) { Logger.Debug("[WRITE] Transaction rollback in finally failed: " + rollbackEx.Message); }
                        }
                        try { (transaction as IDisposable)?.Dispose(); } catch { }
                        try { writeGate.Dispose(); } catch { }
                        if (finalizeError != null)
                        {
                            Logger.Debug("[DEBUG-SAVE] Transaction finalize note: " + finalizeError);
                        }
                    }

                    // FAST SAVE: Run heavy indexing in background. UpdateEntry reads
                    // live SDK/COM object state (obj.Guid/Name/TypeDescriptor, attribute
                    // types, transaction structure, parts), so it MUST run on the STA
                    // background queue inside SdkGate — not a raw Task.Run pool thread,
                    // which would race concurrent SDK activity (see SdkGate.cs invariant
                    // and the matching pattern in IndexCacheService.UpdateEntry's enrich step).
                    var objToIndex = obj;
                    Program.EnqueueBackground(() => {
                        try {
                            using (SdkGate.Enter())
                            {
                                // This job runs after the command that queued it. A save_as that failed on a later
                                // part is rolled back and its target deleted inside that same command, so by now the
                                // object can be gone, and indexing it would bring back an entry that no read can
                                // resolve (IndexedObjectUnavailable) (#702).
                                if (_objectService.IsAbsentFromModel(objToIndex)) return;
                                _objectService.GetKbService().GetIndexCache().UpdateEntry(objToIndex);
                            }
                        } catch (Exception ex) { Logger.Error("[DEBUG-SAVE] Background Index update failed: " + ex.Message); }
                    });
                    
                    // Final persistence with debounce to avoid sync commit on every write.
                    ScheduleFlush();

                    Logger.Info("[DEBUG-SAVE] SAVE & COMMIT COMPLETE.");
                    _objectService.MarkReadCacheDirty(obj, partName);

                    // Item 7 (friction-report 2026-05-22): spc0150 preflight — attribute writes
                    // inside For each/endfor in a WebPanel Events part compile clean in the MCP
                    // write but fail at KB build time with "Attribute cannot be assigned in this
                    // context". Warn immediately so the agent can restructure before building.
                    try
                    {
                        if (string.Equals(partName, "Events", StringComparison.OrdinalIgnoreCase)
                            && obj != null
                            && string.Equals(obj.TypeDescriptor?.Name, "WebPanel", StringComparison.OrdinalIgnoreCase))
                        {
                            var spcFindings = GxMcp.Worker.Helpers.Spc0150PreflightScanner.Scan(decodedCode);
                            if (spcFindings != null && spcFindings.Count > 0)
                            {
                                var warnPayload = new JObject
                                {
                                    ["warnings"] = new JArray
                                    {
                                        new JObject
                                        {
                                            // Friction 2026-05-22 #62: was "PreflightSpc0150"; renamed to the
                                            // canonical Lint* form so the audit-test enumerator picks it up.
                                            ["code"] = GotchaCodes.LintSpc0150ForEachAttributeWrite,
                                            ["docUrl"] = GotchaCodes.DocUrlFor(GotchaCodes.LintSpc0150ForEachAttributeWrite),
                                            ["message"] = "WebPanel Events with attribute writes inside `For each` → spc0150 at build time. Move to a Procedure (recipe extract_to_procedure).",
                                            ["suggested_recipe"] = "extract_to_procedure"
                                        }
                                    },
                                    ["sdkSaveCompleted"] = true,
                                    ["objectSaved"] = true,
                                    ["metadataStampPersisted"] = metadataStampPersisted
                                };
                                WritePolicy.AddAutoCreatedVariables(warnPayload, autoCreatedVariables);
                                return Models.McpResponse.Ok(
                                    target: target,
                                    code: "WriteApplied",
                                    result: warnPayload);
                            }
                        }
                    }
                    catch (Exception spcEx)
                    {
                        Logger.Debug("[SPC0150] preflight scan skipped: " + spcEx.Message);
                    }

                    // This point is reached only after EnsureSave and Commit returned.
                    return BuildWriteAppliedResponse(
                        target,
                        metadataStampPersisted,
                        explicitBase64 || usedBase64Sniff,
                        retryStrategy,
                        autoCreatedVariables);
                }
                catch (Exception saveEx)
                {
                    Logger.Error("[DEBUG-SAVE] CRITICAL SDK EXCEPTION: " + saveEx.ToString());
                    return BuildEnrichedSaveError("SDK Save failed", saveEx, obj, target, partName).ToString();
                }
            }
            catch (Exception ex)
            {
                Logger.Error("[DEBUG-SAVE] OUTER EXCEPTION: " + ex.ToString());
                // obj may not have been bound yet (exception before FindObject).
                return BuildEnrichedSaveError(null, ex, null, target, partName).ToString();
            }
        }

        // Success envelope of WriteObjectInternal, built only after EnsureSave and Commit
        // returned. Includes retryStrategy and warnings when validation was bypassed.
        private static string BuildWriteAppliedResponse(
            string target,
            bool metadataStampPersisted,
            bool decodedBase64,
            string retryStrategy,
            IReadOnlyList<VariableInjector.InjectedVariable> autoCreatedVariables)
        {
            var writeResult = new JObject
            {
                ["sdkSaveCompleted"] = true,
                ["objectSaved"] = true,
                ["metadataStampPersisted"] = metadataStampPersisted
            };
            var writeWarnings = new JArray();
            if (decodedBase64)
                writeResult["decodedBase64"] = true;
            if (!string.Equals(retryStrategy, "standard", StringComparison.Ordinal))
            {
                writeResult["retryStrategy"] = retryStrategy;
                if (retryStrategy.Contains("ensure_save_without_validation"))
                    writeWarnings.Add("validation was bypassed on save; run a build to verify");
                if (retryStrategy.Contains("object_save_only"))
                    writeWarnings.Add("part-level save was skipped; only object-level save succeeded");
            }
            if (writeWarnings.Count > 0)
                writeResult["warnings"] = writeWarnings;
            WritePolicy.AddAutoCreatedVariables(writeResult, autoCreatedVariables);
            return Models.McpResponse.Ok(
                target: target,
                code: "WriteApplied",
                result: writeResult.Count > 0 ? writeResult : null);
        }

        // Friction-report #2: when the bare-error catches fire (outside the transaction's own
        // catch), still consult SdkDiagnosticsHelper + GetSdkMessages so an "Erro" exception
        // doesn't escape to the agent unenriched.
        private static JObject BuildEnrichedSaveError(string prefix, Exception ex, global::Artech.Architecture.Common.Objects.KBObject obj, string target, string partName)
        {
            JArray issues = null;
            string sdkMsgs = null;
            if (obj != null)
            {
                try { issues = SdkDiagnosticsHelper.GetDiagnostics(obj); } catch { }
                try { sdkMsgs = obj.GetSdkMessages(); } catch { }
            }
            string baseMessage = ex?.Message ?? string.Empty;
            string enriched = WritePolicy.PreferDetailedMessage(baseMessage, sdkMsgs, issues);
            string display = string.IsNullOrEmpty(prefix) ? enriched : prefix + ": " + enriched;

            var extra = new JObject();
            if (!string.IsNullOrWhiteSpace(partName)) extra["part"] = partName;
            if (!string.IsNullOrWhiteSpace(sdkMsgs)) extra["sdkMessages"] = sdkMsgs;
            if (issues != null && issues.Count > 0) extra["issues"] = issues;
            if (!string.Equals(enriched, baseMessage.Trim(), System.StringComparison.Ordinal))
                extra["originalError"] = baseMessage;

            var nextSteps = new JArray(
                McpResponse.NextStep(
                    tool: "genexus_build",
                    args: target != null ? new JObject { ["target"] = target } : null,
                    why: "Building surfaces full SDK diagnostics for the failing object."));

            string errJson = McpResponse.Err(
                code: "SdkSaveFailed",
                message: display,
                hint: "Check sdkMessages and issues for the root SDK error; fix and retry.",
                nextSteps: nextSteps,
                target: target,
                extra: extra);
            return JObject.Parse(errJson);
        }

        /// <summary>
        /// The hint of a failed save: the most specific cause first (an undeclared variable, an invalid rule, a Conditions
        /// text the SDK refused), the SDK's own details last.
        /// </summary>
        internal static string ChooseSaveFailureHint(string undeclaredHint, string invalidRuleHint, string conditionsHint, string detailText)
            => undeclaredHint
                ?? invalidRuleHint
                ?? conditionsHint
                ?? (string.IsNullOrWhiteSpace(detailText) ? null : detailText);

        private string CreateWriteError(
            string error,
            string target,
            string partName,
            string details,
            global::Artech.Architecture.Common.Objects.KBObject obj = null,
            GxMcp.Worker.Helpers.XmlEquivalenceDiff structuredDiff = null,
            string code = null,
            string customHint = null)
        {
            // Build verifyDiff for extra block when a structured diff is available.
            JObject verifyDiffObj = structuredDiff != null ? BuildVerifyDiff(structuredDiff) : null;

            // Build hint from suggestion and nextSteps from availableParts.
            string hint = customHint ?? BuildSuggestion(error, partName, structuredDiff);

            // C17: enrich Events-part SDK failures (src0208 auto-stub collision;
            // src0233/src0216 control-not-yet-projected) with the actionable cause.
            string eventHint = WritePolicy.BuildEventDiagnosticHint(details) ?? WritePolicy.BuildEventDiagnosticHint(error);
            if (eventHint != null)
                hint = string.IsNullOrEmpty(hint) ? eventHint : hint + " " + eventHint;

            JArray nextSteps = null;
            JArray availablePartsArr = null;
            if (obj != null)
            {
                var apArr = GxMcp.Worker.Structure.PartAccessor.GetAvailableParts(obj);
                if (apArr.Length > 0)
                {
                    availablePartsArr = new JArray(apArr);
                    if (hint == null)
                        hint = "This object exposes parts: " + string.Join(", ", apArr) + ". Pass one of these as 'part'.";
                    nextSteps = new JArray(
                        McpResponse.NextStep(
                            tool: "genexus_read",
                            args: new JObject { ["name"] = obj.Name },
                            why: "Returns availableParts so the next write picks a valid part name."));
                }
            }
            if (nextSteps == null)
            {
                nextSteps = new JArray(
                    McpResponse.NextStep(
                        tool: "genexus_read",
                        args: target != null ? new JObject { ["name"] = target } : null,
                        why: "Inspect the object to determine the correct part or type."));
            }

            var extra = new JObject();
            if (!string.IsNullOrWhiteSpace(partName)) extra["part"] = partName;
            if (!string.IsNullOrWhiteSpace(details)) extra["details"] = details;
            if (obj != null)
            {
                extra["objectName"] = obj.Name;
                extra["objectType"] = obj.TypeDescriptor?.Name;
            }
            if (availablePartsArr != null) extra["availableParts"] = availablePartsArr;
            if (verifyDiffObj != null) extra["verifyDiff"] = verifyDiffObj;

            return McpResponse.Err(
                code: code ?? "WriteFailed",
                message: error,
                hint: hint,
                nextSteps: nextSteps,
                target: target,
                extra: extra);
        }

        /// <summary>
        /// The <c>verifyDiff</c> block of a verification failure: where the persisted XML differs from the requested one,
        /// and which attributes and child nodes the SDK dropped (rejected) or injected (added). A child count that
        /// differs used to leave this block empty, so a dropped node was named nowhere (issue #830).
        /// </summary>
        internal static JObject BuildVerifyDiff(GxMcp.Worker.Helpers.XmlEquivalenceDiff structuredDiff)
        {
            var verifyDiff = new JObject();
            if (structuredDiff == null) return verifyDiff;
            if (!string.IsNullOrEmpty(structuredDiff.ElementName)) verifyDiff["element"] = structuredDiff.ElementName;
            if (!string.IsNullOrEmpty(structuredDiff.Path)) verifyDiff["path"] = structuredDiff.Path;
            if (structuredDiff.RejectedAttributes != null && structuredDiff.RejectedAttributes.Length > 0)
                verifyDiff["rejectedAttributes"] = new JArray(structuredDiff.RejectedAttributes);
            if (structuredDiff.AddedAttributes != null && structuredDiff.AddedAttributes.Length > 0)
                verifyDiff["addedAttributes"] = new JArray(structuredDiff.AddedAttributes);
            if (structuredDiff.LeftAttributes != null) verifyDiff["persistedAttributes"] = new JArray(structuredDiff.LeftAttributes);
            if (structuredDiff.RightAttributes != null) verifyDiff["requestedAttributes"] = new JArray(structuredDiff.RightAttributes);
            // A table can hold hundreds of children: each list is capped, with its total beside it when it was.
            if (structuredDiff.RejectedChildren != null && structuredDiff.RejectedChildren.Length > 0)
                AddCappedNames(verifyDiff, "rejectedChildren", structuredDiff.RejectedChildren);
            if (structuredDiff.AddedChildren != null && structuredDiff.AddedChildren.Length > 0)
                AddCappedNames(verifyDiff, "addedChildren", structuredDiff.AddedChildren);
            if (structuredDiff.LeftChildren != null) AddCappedNames(verifyDiff, "persistedChildren", structuredDiff.LeftChildren);
            if (structuredDiff.RightChildren != null) AddCappedNames(verifyDiff, "requestedChildren", structuredDiff.RightChildren);
            return verifyDiff;
        }

        internal const int MaxVerifyDiffChildren = 20;

        private static void AddCappedNames(JObject target, string key, string[] names)
        {
            target[key] = new JArray(names.Take(MaxVerifyDiffChildren));
            if (names.Length > MaxVerifyDiffChildren) target[key + "Total"] = names.Length;
        }

        /// <summary>
        /// The hint of a visual verification failure. A difference in child elements is not the schema-trimmed attributes
        /// that the standing advice is about (the SDK keeps the children its element defines, and nothing is "dropped to a
        /// Theme class"), so it gets its own sentence.
        /// </summary>
        internal static string BuildVerificationFailureSuggestion(GxMcp.Worker.Helpers.XmlEquivalenceDiff diff)
        {
            bool attributes = (diff?.RejectedAttributes?.Length ?? 0) > 0 || (diff?.AddedAttributes?.Length ?? 0) > 0;
            bool children = (diff?.RejectedChildren?.Length ?? 0) > 0 || (diff?.AddedChildren?.Length ?? 0) > 0;
            if (children && !attributes)
                return "See 'verifyDiff' for the child elements the SDK dropped (rejectedChildren) or added (addedChildren). "
                    + "The SDK keeps only the child elements that its schema defines for that element: put the content in the property or part that holds it.";
            return "See 'verifyDiff' for rejected/added attrs. SDK sanitises attrs outside its element schema (e.g. 'style' on classref-bound elements). Drop those attrs or move them to a Theme class.";
        }

        private static string BuildSuggestion(string error, string partName, GxMcp.Worker.Helpers.XmlEquivalenceDiff structuredDiff = null)
        {
            if (string.IsNullOrEmpty(error)) return null;
            if (error.IndexOf("Part not found", StringComparison.OrdinalIgnoreCase) >= 0)
                return "Try mode='full', or read the object first to see availableParts.";
            if (error.IndexOf("does not expose text source", StringComparison.OrdinalIgnoreCase) >= 0)
                return "Resolve via parent Transaction (e.g., type='Transaction') or use mode='full'.";
            if (error.IndexOf("verification failed", StringComparison.OrdinalIgnoreCase) >= 0)
                return BuildVerificationFailureSuggestion(structuredDiff);
            if (error.IndexOf("Invalid", StringComparison.OrdinalIgnoreCase) >= 0)
                return "Check XML well-formedness; verify single root element and quoted attribute values.";
            if (error.IndexOf("Object not found", StringComparison.OrdinalIgnoreCase) >= 0)
                return "Disambiguate with type=<Transaction|Procedure|...> or list_objects to confirm the name.";
            return null;
        }


    }
}
