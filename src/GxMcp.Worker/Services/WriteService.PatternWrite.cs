using System;
using System.Linq;
using System.Reflection;
using Newtonsoft.Json.Linq;
using GxMcp.Worker.Helpers;

namespace GxMcp.Worker.Services
{
    // Pattern-part write path (WritePatternPart + DeserializeDataFrom application
    // helpers) extracted from WriteService.cs (plan 007). Pure move, no logic changes
    // — see plans/007-decompose-writeservice.md.
    public partial class WriteService
    {
        /// <summary>
        /// Normalizes a pattern payload to the line endings the SDK stores, so the
        /// structural preflight compares like with like. Issue #350: the plan used to
        /// receive whatever the caller had, which meant a patch preview and a full
        /// write could be comparing the same edit in different encodings.
        /// </summary>
        internal static string ToSdkPatternLineEndings(string xml)
        {
            if (string.IsNullOrEmpty(xml)) return xml;
            return xml.Replace("\r\n", "\n").Replace("\r", "\n").Replace("\n", "\r\n");
        }

        private string WritePatternPart(global::Artech.Architecture.Common.Objects.KBObject obj, string target, string partName, string xml, bool dryRun = false, bool strictVerify = true, bool allowGridStructure = false)
        {
            string currentXml;
            global::Artech.Architecture.Common.Objects.KBObject currentInstance;
            JObject resolutionDiagnostic;
            try
            {
                currentXml = _patternAnalysisService.ReadPatternPartXml(obj, partName, null, out currentInstance, out _, out resolutionDiagnostic);
            }
            catch (Exception ex)
            {
                return CreateWriteError("Pattern precheck failed", target, partName, ex.Message, obj, code: "PatternReadFailed");
            }

            // Issue #260: several pattern instances (e.g. K2BEntityServices + K2BPrompt) share the
            // parent; refuse to guess which one to write.
            if (resolutionDiagnostic != null)
                return CreatePatternResolutionError(target, partName, resolutionDiagnostic, obj);

            // Pin the envelope build and verification reads to the pattern resolved here.
            var currentPattern = _patternAnalysisService.MatchInstancePattern(currentInstance);
            Guid? resolvedPatternId = currentPattern?.Id;
            string patternLabel = currentPattern?.Name ?? "pattern";

            string normalizedInput;
            if (string.Equals(partName, "PatternInstance", StringComparison.OrdinalIgnoreCase))
            {
                // Issue #350: normalize here rather than relying on each caller to have
                // done it. The patch route handed the plan ToSdkLineEndings(content)
                // while a full write handed it the raw decoded content, so the same
                // logical edit could compare CRLF against LF and report a difference
                // that the SDK would never see - or miss one it would. Normalizing at
                // the single point where the plan is built makes "the preview matches
                // the write" true for both routes.
                var plan = PatternXmlEditPlan.Create(currentXml, ToSdkPatternLineEndings(xml), allowGridStructure,
                    _patternAnalysisService.TryGetSpecView(currentInstance, partName));
                if (plan.ErrorCode != null)
                {
                    // Issue #545: the scope sentence lives on the plan, which is what decides it.
                    string rejectionHint = (currentPattern != null && currentPattern.IsWorkWith)
                        ? "genexus_workwith action=add_action authors an action through the standard WorkWith SDK; " + PatternXmlEditPlan.RawXmlEditScopeHint
                        : (currentPattern != null && currentPattern.IsWorkWithPlus)
                        ? "genexus_wwp action=add_user_action authors a form user action through the WorkWithPlus SDK; " + PatternXmlEditPlan.RawXmlEditScopeHint
                        : currentPattern != null
                        ? $"{currentPattern.Name} structural pattern edits require the GeneXus IDE or a pattern-specific typed authoring action; " + PatternXmlEditPlan.RawXmlEditScopeHint
                        : "Structural pattern edits require the GeneXus IDE or a pattern-specific typed authoring action; " + PatternXmlEditPlan.RawXmlEditScopeHint;

                    return CreateWriteError("Pattern edit rejected", target, partName,
                        plan.Error + " Use the appropriate SDK pattern authoring action for structural edits; this does not certify save isolation.",
                        obj, code: plan.ErrorCode, customHint: rejectionHint);
                }
                var nativePart = _patternAnalysisService.FindPatternPart(currentInstance, partName);
                var nativeRoot = nativePart?.GetType().GetProperty("RootElement")?.GetValue(nativePart)
                    as Artech.Packages.Patterns.Objects.PatternInstanceElement;
                string unsupportedProperty = PatternPropertyPreflight.Validate(nativeRoot,
                    System.Xml.Linq.XElement.Parse(currentXml), System.Xml.Linq.XElement.Parse(xml));
                // Same condition and code as RejectAttributesOutsideSdkSpecification (an attribute the
                // specification does not declare, changed or new). It runs before any save.
                if (unsupportedProperty != null)
                    return CreateWriteError("Pattern edit rejected", target, partName,
                        "The installed pattern specification does not define " + unsupportedProperty + ". No save was attempted.",
                        obj, code: "PatternAttributeNotInSdkSpecification",
                        customHint: "Use the attribute names the pattern specification declares.");
                if (plan.IsNoChange)
                    return Models.McpResponse.Ok(target: target, code: "WriteNoChange", result: new JObject
                    {
                        ["part"] = partName,
                        ["details"] = dryRun ? "Dry-run: no change would be applied." : "No change",
                        ["savePathExercised"] = false
                    });
                // The SDK keeps only the attributes the pattern specification declares: refuse the
                // others now, in the preview as well, instead of saving and failing the verification.
                string undeclaredAttributes = RejectAttributesOutsideSdkSpecification(obj, target, partName, plan.Xml, currentXml,
                    resolvedPatternId, patternLabel, currentPattern != null && currentPattern.IsWorkWithPlus, out bool specificationChecked);
                if (undeclaredAttributes != null) return undeclaredAttributes;
                if (dryRun)
                {
                    var dryRunResult = new JObject
                    {
                        ["part"] = partName,
                        ["details"] = "Dry-run: property changes validated; metadata preserved. Save skipped.",
                        ["verified"] = new JArray("xmlParse", "metadataPreserved", "structurePreserved", "diffVsCurrent"),
                        ["changes"] = plan.Changes,
                        ["savePathExercised"] = false,
                        ["warning"] = currentPattern == null
                            ? "Pattern saves can still be rejected by the pattern's validator on save. This preview does not certify save isolation."
                            : currentPattern.IsWorkWithPlus
                            ? "WorkWithPlus pattern saves can still be rejected by the WWP validator on save. This preview does not certify save isolation."
                            : currentPattern.Name + " pattern saves can still be rejected by the pattern's validator on save. This preview does not certify save isolation."
                    };
                    // Only claimed when the specification was actually read and every attribute passed.
                    if (specificationChecked) ((JArray)dryRunResult["verified"]).Add("sdkAttributeNames");
                    return Models.McpResponse.Ok(target: target, code: "WriteDryRun", result: dryRunResult);
                }
                normalizedInput = plan.Xml;
            }
            else
            {
                // PatternVirtual retains its structural SDK authoring contract.
                if (XmlEquivalence.AreEquivalent(currentXml, xml, out _))
                    return Models.McpResponse.Ok(target: target, code: "WriteNoChange", result: new JObject
                    {
                        ["part"] = partName,
                        ["details"] = dryRun ? "Dry-run: no change would be applied." : "No change",
                        ["savePathExercised"] = false
                    });
                if (dryRun)
                    return Models.McpResponse.Ok(target: target, code: "WriteDryRun", result: new JObject
                    {
                        ["part"] = partName,
                        ["details"] = "Dry-run: structural PatternVirtual edit parsed; save skipped.",
                        ["verified"] = new JArray("xmlParse", "diffVsCurrent"),
                        ["savePathExercised"] = false
                    });
                normalizedInput = xml;
            }

            LogRequestedPatternPayloadIfEnabled(normalizedInput);

            string snapshotPath = null;
            try
            {
                var preXml = _patternAnalysisService.ReadPatternPartXml(obj, partName, resolvedPatternId, out _, out _);
                if (!string.IsNullOrWhiteSpace(preXml))
                {
                    var snap = PatternSnapshotStore.SaveSnapshot(obj.Guid.ToString(), partName, preXml);
                    snapshotPath = snap;
                    if (!string.IsNullOrEmpty(snap)) Logger.Debug("[PatternSnapshot] Saved pre-write snapshot: " + snap);
                }
            }
            catch (Exception ex) { Logger.Debug("[PatternSnapshot] skipped: " + ex.Message); }

            var envelope = _patternAnalysisService.BuildPatternPartEnvelope(obj, partName, normalizedInput, resolvedPatternId, out var resolvedObject, out var resolvedPart, out var envelopeDiagnostic);
            if (envelopeDiagnostic != null)
                return CreatePatternResolutionError(target, partName, envelopeDiagnostic, obj);
            if (resolvedObject == null || resolvedPart == null || string.IsNullOrWhiteSpace(envelope))
            {
                return CreateWriteError(
                    "Pattern part not found",
                    target,
                    partName,
                    "The authoritative " + patternLabel + " pattern part could not be resolved for writing.",
                    obj,
                    code: "PatternPartNotFound");
            }

            LogPatternDiagnosticsIfEnabled(obj, resolvedObject, resolvedPart, normalizedInput);

            var kb = _objectService.GetKbService().GetKB();
            if (kb == null)
            {
                return CreateWriteError("KB not opened", target, partName, "Open a Knowledge Base before writing pattern metadata.", obj);
            }

            // A WWP edit includes the parent projection. Commit neither object until
            // that save and an independent read of both objects have succeeded.
            if (string.Equals(resolvedObject.TypeDescriptor?.Name, "WorkWithPlus", StringComparison.OrdinalIgnoreCase))
                return WriteProjectedPatternPart(resolvedObject, resolvedPart, target, partName,
                    envelope, normalizedInput, resolvedPatternId);

            // Friction 2026-05-26 — the part-level Save() exception used to be
            // silently swallowed, so verification failures had no SDK trace to
            // attach. We now capture the first non-null throw and bubble it on
            // the verify-failed envelope as `sdkSaveError` so the agent sees the
            // actual SDK rejection (typically a property/validator complaint)
            // instead of just "Pattern write verification failed".
            JObject sdkSaveError = null;
            bool committed = false;
            string observedXml = null;
            string observedVersion = null;
            using (var transaction = kb.BeginTransaction())
            {
                try
                {
                    LogPatternValidationState("before apply", resolvedObject);
                    // The SDK round-trip is: SerializeToXml() -> <Part><Data><![CDATA[<instance>...]]></Data></Part>.
                    // DeserializeFromXml expects the same wrapper. Passing the bare <instance>...</instance>
                    // (innerXml / normalizedInput) caused the SDK to ignore the payload, leaving the part
                    // unchanged in memory — Save() was a no-op and persistedHash kept matching the pre-write
                    // value. BuildPatternPartEnvelope already produced the wrapped form; route it through.
                    ApplyPatternEnvelope(resolvedPart, envelope, normalizedInput);
                    int semanticGxObjectRepairs = PatternSemanticAttributeWriter.ApplyGxObjectAttributes(resolvedPart, normalizedInput);
                    if (semanticGxObjectRepairs > 0)
                    {
                        Logger.Info("[PATTERN-WRITE] Repaired " + semanticGxObjectRepairs + " userAction gxobject attribute(s) through the Pattern change command.");
                    }
                    LogPatternInMemoryStateIfEnabled(obj, resolvedPart, partName, normalizedInput);
                    LogPatternValidationState("after apply before presave", resolvedObject);
                    RunPatternPreSaveExperimentIfEnabled(resolvedObject, resolvedPart, normalizedInput);

                    try
                    {
                        resolvedPart.Save();
                    }
                    catch (Exception partSaveEx)
                    {
                        // Capture; do not rethrow — the outer obj.Save(prefs)
                        // path may still succeed (it has different bookkeeping)
                        // and we want the verification step to be the source of
                        // truth for "did the bytes actually land". The captured
                        // error is attached only when verification fails.
                        var rootEx = partSaveEx.InnerException ?? partSaveEx;
                        sdkSaveError = new JObject
                        {
                            ["type"] = rootEx.GetType().FullName,
                            ["message"] = rootEx.Message,
                            ["where"] = "resolvedPart.Save()"
                        };
                        var chain = FormatExceptionChain(partSaveEx);
                        if (!string.IsNullOrEmpty(chain) && !string.Equals(chain, rootEx.Message, StringComparison.Ordinal))
                        {
                            sdkSaveError["chain"] = chain;
                        }
                        Logger.Info("[PATTERN-WRITE] resolvedPart.Save() threw: " + rootEx.GetType().Name + ": " + rootEx.Message + " — captured for verify-failed envelope.");
                    }

                    // KBObjectManager.PrepareSave silently skips persistence when kbObject.Mode == Mode.Unchanged.
                    // DeserializeFromXml mutates internal state but does NOT propagate to obj.Mode in the
                    // headless worker, so EnsureSave(true) was a no-op (persistedHash stayed identical across
                    // runs). Mirror the WriteVisualPart fix (line ~1924): invalidate the part's last-modification
                    // snapshot so dirty tracking notices, then call obj.Save(ForceSave=true) which bypasses the
                    // Mode.Unchanged short-circuit — same path the SDK uses for generated objects.
                    InvalidatePartLastModification(resolvedPart);

                    if (!TryPatternDirectSaveExperiment(resolvedObject))
                    {
                        bool forceSaved = false;
                        try
                        {
                            var prefs = new global::Artech.Architecture.Common.Objects.KBObjectSavePreferences
                            {
                                ForceSave = true,
                                ForceSaveDefaultParts = true,
                                SkipValidation = true
                            };
                            resolvedObject.Save(prefs);
                            forceSaved = true;
                            Logger.Info("[PATTERN-WRITE] resolvedObject.Save(KBObjectSavePreferences{ForceSave=true}) completed.");
                        }
                        catch (Exception fsEx)
                        {
                            var inner = fsEx.InnerException ?? fsEx;
                            Logger.Info("[PATTERN-WRITE] ForceSave threw: " + inner.GetType().Name + ": " + inner.Message + " — falling back to EnsureSave(true).");
                        }

                        if (!forceSaved)
                        {
                            resolvedObject.EnsureSave(true);
                        }
                    }
                    transaction.Commit();
                    // Marks the object the tool addressed. resolvedObject is what the SDK
                    // save above acted on (:214/:226); the two coincide in the normal
                    // PatternInstance case, and target is the convention the sibling
                    // partials (EventsIsolation, Variables) already follow.
                    NotePerTargetWrite(target);
                    committed = true;
                    // Force synchronous flush so the bytes hit disk before the verification read; the default
                    // timer-based ScheduleFlush() can lose writes if the worker is recycled before it fires.
                    ScheduleFlush(force: true);

                    // Async follow-up (next-major item #2): ReadPatternPartXml + the XML diff below
                    // dominate wall-clock on large PatternInstance writes and are the cause of client
                    // timeouts. Best-effort skips this early diff, but still performs the
                    // final independent read below to return persisted state and its token.
                    global::Artech.Architecture.Common.Objects.KBObject refreshedObject = null;
                    if (strictVerify)
                    {
                    string persistedXml = _patternAnalysisService.ReadPatternPartXmlFresh(obj, partName, resolvedPatternId, out refreshedObject, out _, out var readDiagnostic);
                    if (readDiagnostic != null || refreshedObject == null || ReferenceEquals(refreshedObject, resolvedObject)
                        || refreshedObject.Guid != resolvedObject.Guid || string.IsNullOrWhiteSpace(persistedXml))
                        throw new InvalidOperationException("Fresh pattern verification unavailable; the save may already have persisted. "
                            + (readDiagnostic ?? _objectService?.GetLastResolutionDiagnostic())?.ToString(Newtonsoft.Json.Formatting.None));
                    observedXml = persistedXml;
                    observedVersion = ComputeContentVersionToken(refreshedObject, persistedXml);

                    if (!XmlEquivalence.AreEquivalent(persistedXml, normalizedInput, out var patternDiff, out var patternStructured))
                    {
                        // Friction 2026-05-25 item #5 — return rich diagnostics
                        // so the agent can see exactly what the SDK normalised
                        // away. Without persisted/requested snippets the agent
                        // had to guess which attribute/child was rejected; with
                        // them it can do a textual compare and fix the next
                        // call. Keep snippets capped (~800 chars) so they
                        // survive the TrimErrorEnvelope allowlist without
                        // blowing the wire budget.
                        const int snippetCap = 800;
                        string persistedSnippet = string.IsNullOrEmpty(persistedXml)
                            ? null
                            : (persistedXml.Length > snippetCap ? persistedXml.Substring(0, snippetCap) + "…[truncated]" : persistedXml);
                        string requestedSnippet = string.IsNullOrEmpty(normalizedInput)
                            ? null
                            : (normalizedInput.Length > snippetCap ? normalizedInput.Substring(0, snippetCap) + "…[truncated]" : normalizedInput);

                        var verifyErr = CreateWriteError(
                            "Pattern write verification failed",
                            target,
                            partName,
                            "The SDK save path completed, but the persisted " + patternLabel + " pattern XML does not match the requested content. Compare 'persistedSnippet' (what the SDK kept) vs 'requestedSnippet' (what you sent) to see which attribute/child was sanitised. Diff: " + (patternDiff ?? "n/a"),
                            refreshedObject ?? resolvedObject,
                            patternStructured,
                            code: "PatternVerificationMismatch");
                        // Inject snippets + the captured SDK save exception into
                        // the error sub-object so the canonical envelope shape is maintained.
                        // sdkSaveError is where the actual SDK validator complaint lives when
                        // the part-level Save() threw before the outer obj.Save(prefs) succeeded.
                        try
                        {
                            var verifyJobj = JObject.Parse(verifyErr);
                            PatternWriteReceipt.Apply(verifyJobj, committed, currentXml, normalizedInput, observedXml, snapshotPath, versionToken: observedVersion);
                            var errObj = verifyJobj["error"] as JObject;
                            if (errObj != null)
                            {
                                if (persistedSnippet != null) errObj["persistedSnippet"] = persistedSnippet;
                                if (requestedSnippet != null) errObj["requestedSnippet"] = requestedSnippet;
                                if (sdkSaveError != null) errObj["sdkSaveError"] = sdkSaveError;
                                // Move verifyDiff from top-level into error sub-object per v2.8.0 spec.
                                if (verifyJobj["verifyDiff"] != null && errObj["verifyDiff"] == null)
                                {
                                    errObj["verifyDiff"] = verifyJobj["verifyDiff"];
                                    verifyJobj.Remove("verifyDiff");
                                }
                            }
                            else
                            {
                                // Fallback: attach at top level if error obj is missing.
                                if (persistedSnippet != null) verifyJobj["persistedSnippet"] = persistedSnippet;
                                if (requestedSnippet != null) verifyJobj["requestedSnippet"] = requestedSnippet;
                                if (sdkSaveError != null) verifyJobj["sdkSaveError"] = sdkSaveError;
                            }
                            // Inject restore nextStep so the caller knows how to roll back.
                            {
                                var nsArr = verifyJobj["nextSteps"] as JArray ?? new JArray();
                                nsArr.Add(new JObject
                                {
                                    ["tool"] = "genexus_read",
                                    ["args"] = new JObject { ["name"] = target, ["part"] = partName, ["limit"] = 0 },
                                    ["why"] = "The write committed. Read the current state and version before planning recovery; do not retry or restore blindly."
                                });
                                verifyJobj["nextSteps"] = nsArr;
                            }
                            return verifyJobj.ToString();
                        }
                        catch
                        {
                            return verifyErr;
                        }
                    }
                    } // end if (strictVerify)
                    else if (sdkSaveError != null)
                    {
                        // best-effort: skip the diff but never swallow a real SDK save failure.
                        var sdkErr = CreateWriteError(
                            "Pattern write reported an SDK save error",
                            target,
                            partName,
                            "The SDK save path returned an error (post-write XML diff was skipped because validate=best-effort).",
                            resolvedObject,
                            null,
                            code: "PatternVerificationMismatch");
                        try
                        {
                            var sdkErrJobj = JObject.Parse(sdkErr);
                            PatternWriteReceipt.Apply(sdkErrJobj, committed, currentXml, normalizedInput, null, snapshotPath);
                            var errObj = sdkErrJobj["error"] as JObject ?? sdkErrJobj;
                            errObj["sdkSaveError"] = sdkSaveError;
                            var nsArr = sdkErrJobj["nextSteps"] as JArray ?? new JArray();
                            nsArr.Add(new JObject
                            {
                                ["tool"] = "genexus_read",
                                ["args"] = new JObject { ["name"] = target, ["part"] = partName, ["limit"] = 0 },
                                ["why"] = "Save committed but verification was skipped. Read current state and version before recovery."
                            });
                            sdkErrJobj["nextSteps"] = nsArr;
                            return sdkErrJobj.ToString();
                        }
                        catch { return sdkErr; }
                    }

                    var success = new JObject
                    {
                        ["part"] = partName,
                        ["details"] = strictVerify
                            ? "Pattern XML updated and verified."
                            : "Pattern XML updated (early comparison with the request skipped: validate=best-effort; the saved instance was still re-read). Build to confirm generation."
                    };

                    if (resolvedObject.Guid != obj.Guid)
                    {
                        success["resolvedObject"] = resolvedObject.Name;
                        success["resolvedType"] = resolvedObject.TypeDescriptor?.Name;
                    }
                    if (currentPattern != null) success["patternName"] = currentPattern.Name;
                    if (currentPattern != null && !currentPattern.IsWorkWithPlus)
                    {
                        // Issue #353. This used to assert `generatedObjectsRegenerated = false`
                        // as a flat fact, from evidence recorded on GX17 U4 + K2BTools 13.1
                        // about the ApplyPattern overloads. That assertion is now falsified on
                        // GX18: saving a standard WorkWith instance through
                        // genexus_edit part=PatternInstance DOES regenerate the derived
                        // objects, three times in a row and in both directions, with the
                        // change visible in a generated control. Evidence in
                        // docs/sdk-probe/workwith-regeneration-candidate.md.
                        //
                        // So the field is removed rather than flipped. Flipping it to true
                        // would be the same error wearing the other hat - asserting a
                        // regeneration nobody measured from this call site - and it would
                        // also be wrong on the GX17 U4 + K2BTools combination the original
                        // evidence came from, which this build still supports. What is true
                        // everywhere is that this call site does not know, so it says the
                        // recorded provenance and stops claiming a result.
                        //
                        // Measuring it properly means re-reading the derived family inside
                        // the write and deciding what a mismatch does to a write that has
                        // already committed - a separate change, not a string edit.
                        success["derivedObjectRegeneration"] = new JObject
                        {
                            ["measuredAtThisCallSite"] = false,
                            ["recordedEvidence"] = "GX17 U4 + K2BTools 13.1: ApplyPattern(PatternInstance, ApplySettings) "
                                + "throws NullReferenceException headless; ApplyPattern(KBObject, PatternDefinition) re-saves "
                                + "the instance with derived objects at their previous version.",
                            ["contradictedOn"] = "GX18 18.0.10.184260: a genexus_edit part=PatternInstance save regenerated "
                                + "the derived objects (WW<Trn> and View<Trn> followed selection/@description both ways).",
                            ["reapplyStillRefused"] = true,
                            ["note"] = "This call site does not measure regeneration, so it does not report one. "
                                + "Reapply of a non-WorkWithPlus pattern remains refused; see routeCapabilities."
                        };
                        success["warning"] = "The " + currentPattern.Name + " instance was saved. Whether its generated objects "
                            + "were regenerated is not measured at this call site: see derivedObjectRegeneration. If they were not, "
                            + "apply the pattern in the GeneXus IDE to regenerate them.";
                    }

                    // The receipt reports the state of one independent read made after the commit.
                    // validate=best-effort skipped the early comparison above, so this is its only
                    // read; the strict path already read and compared the same saved state and
                    // reads it once more here.
                    {
                        // Even best-effort writes need independent persistence evidence.
                        observedXml = _patternAnalysisService.ReadPatternPartXmlFresh(obj, partName, resolvedPatternId,
                            out var finalHost, out _, out var finalDiagnostic);
                        if (finalDiagnostic != null || finalHost == null || ReferenceEquals(finalHost, resolvedObject)
                            || finalHost.Guid != resolvedObject.Guid || string.IsNullOrWhiteSpace(observedXml))
                            throw new InvalidOperationException("Final fresh pattern verification unavailable after projection. "
                                + (finalDiagnostic ?? _objectService?.GetLastResolutionDiagnostic())?.ToString(Newtonsoft.Json.Formatting.None));
                        observedVersion = ComputeContentVersionToken(finalHost, observedXml);
                        if (strictVerify && !XmlEquivalence.AreEquivalent(observedXml, normalizedInput, out _))
                        {
                            var failure = JObject.Parse(CreateWriteError("Pattern changed after projection", target,
                                partName, "Final pattern XML does not match the request; read the current state before recovery.",
                                finalHost, code: "PatternVerificationMismatch"));
                            PatternWriteReceipt.Apply(failure, committed, currentXml, normalizedInput, observedXml,
                                snapshotPath, versionToken: observedVersion);
                            return failure.ToString();
                        }
                    }
                    PatternWriteReceipt.Apply(success, committed, currentXml, normalizedInput, observedXml,
                        snapshotPath, versionToken: observedVersion);
                    return PatternWriteReceipt.Complete(target, success);
                }
                catch (Exception ex)
                {
                    bool rollbackAttempted = !committed;
                    string rollbackError = null;
                    if (rollbackAttempted)
                    {
                        try { transaction.Rollback(); }
                        catch (Exception rollbackEx) { rollbackError = rollbackEx.Message; }
                    }
                    // Never compensate a committed save with an unconditional second write.
                    var failure = JObject.Parse(CreateWriteError("Pattern write failed", target, partName,
                        ex.Message, resolvedObject ?? obj, code: committed ? "PatternVerificationUnavailable" : "PatternSaveFailed"));
                    PatternWriteReceipt.Apply(failure, committed, currentXml, normalizedInput, null,
                        snapshotPath, rollbackAttempted, rollbackError);
                    return failure.ToString();
                }
            }
        }

        /// <summary>
        /// Refuses a requested PatternInstance that carries XML attributes its element types do not
        /// declare. The pattern deserializer (<c>PatternInstanceElementAttributes.FromXml</c>) reads
        /// only declared attributes, so those would be dropped by the save and the write would end in
        /// <c>PatternVerificationMismatch</c> after the part was saved. Returns null when nothing is
        /// undeclared or when the specification cannot be read (the check never blocks a write by failing).
        /// </summary>
        private string RejectAttributesOutsideSdkSpecification(global::Artech.Architecture.Common.Objects.KBObject obj, string target,
            string partName, string requestedXml, string currentXml, Guid? patternId, string patternName, bool workWithPlus,
            out bool specificationChecked)
        {
            specificationChecked = false;
            try
            {
                _patternAnalysisService.BuildPatternPartEnvelope(obj, partName, currentXml, patternId, out _,
                    out global::Artech.Architecture.Common.Objects.KBObjectPart specPart);
                var specification = (specPart as global::Artech.Packages.Patterns.Objects.PatternInstancePart)?.RootElement?.Specification?.Specification;
                if (specification == null) return null;

                var found = PatternSdkAttributeCheck.Find(
                    System.Xml.Linq.XDocument.Parse(requestedXml, System.Xml.Linq.LoadOptions.PreserveWhitespace),
                    new SdkPatternSpecView(specification),
                    workWithPlus ? (Func<string, string>)(name => WwpComboProperties.Suggest(name)?.SdkName) : null);
                specificationChecked = true;
                if (found.Count == 0) return null;

                JObject description = PatternSdkAttributeCheck.Describe(found, patternName);
                DiscardedAttribute first = found[0];
                string hint = "Use the attribute names the pattern specification declares (see 'details')."
                    + (workWithPlus && found.Any(f => WwpComboProperties.Suggest(f.Attribute) != null)
                        ? " genexus_wwp action=set_combo_properties configures the DVelop combo properties (Parameters, LoadDataDynamically, ConditionsDynamicAttsOrVars) under the SDK names controlInputDPParameters, controlLoadDynamically and conditionDynAtts, with a dry-run, a fresh re-read and a verified rollback."
                        : string.Empty);
                string actionHint = PatternSdkAttributeCheck.ActionConditionHint(found);
                if (actionHint != null) hint += " " + actionHint;
                return CreateWriteError("Pattern edit rejected", target, partName, (string)description["message"], obj,
                    new XmlEquivalenceDiff
                    {
                        ElementName = first.Element,
                        Path = first.ElementPath,
                        RejectedAttributes = found.Where(f => f.ElementPath == first.ElementPath).Select(f => f.Attribute).ToArray()
                    },
                    code: "PatternAttributeNotInSdkSpecification", customHint: hint);
            }
            catch (Exception ex)
            {
                Logger.Debug("[PATTERN-WRITE] SDK attribute-name check skipped: " + ex.Message);
                return null;
            }
        }

        // Ambiguity (PatternInstanceAmbiguous) or mismatch (PatternMismatch) from pattern
        // instance resolution, surfaced with the candidates and one read nextStep each.
        private string CreatePatternResolutionError(string target, string partName, JObject diagnostic, global::Artech.Architecture.Common.Objects.KBObject obj)
        {
            string code = diagnostic["code"]?.ToString() ?? "PatternInstanceAmbiguous";
            string error = CreateWriteError(
                code == "PatternMismatch" ? "Pattern mismatch" : "Pattern instance ambiguous",
                target,
                partName,
                diagnostic["message"]?.ToString() ?? "The pattern instance to write could not be selected.",
                obj,
                code: code);
            try
            {
                var json = JObject.Parse(error);
                var errObj = json["error"] as JObject ?? json;
                if (diagnostic["candidates"] is JArray candidates)
                {
                    errObj["candidates"] = candidates;
                    var steps = new JArray();
                    foreach (var candidate in candidates)
                    {
                        string name = candidate["name"]?.ToString();
                        if (string.IsNullOrWhiteSpace(name)) continue;
                        steps.Add(Models.McpResponse.NextStep(
                            tool: "genexus_read",
                            args: new JObject { ["name"] = name, ["part"] = partName },
                            why: "Read the " + candidate["pattern"] + " instance '" + name + "', then edit it by name."));
                    }
                    if (steps.Count > 0) errObj["nextSteps"] = steps;
                }
                return json.ToString();
            }
            catch
            {
                return error;
            }
        }

        // Public so PatternApplyService.TryDirectAttachPatternInstance can reuse the
        // same Dirty/Mode bookkeeping when seeding a freshly-constructed PatternInstance.
        public static void ForcePatternPartDirty(global::Artech.Architecture.Common.Objects.KBObjectPart part) => InvalidatePartLastModification(part);

        // Public for the same reason — direct-attach needs to seed the pattern data
        // via the same DeserializeDataFrom(XmlElement) path used by the regular write.
        public static bool ApplyPatternDataFromXml(global::Artech.Architecture.Common.Objects.KBObjectPart resolvedPart, string innerXml) =>
            TryApplyPatternDataFromXml(resolvedPart, innerXml);

        private static void InvalidatePartLastModification(global::Artech.Architecture.Common.Objects.KBObjectPart part)
        {
            if (part == null) return;

            // PatternInstancePart does not implement InvalidateLastModification (the WebForm
            // dirty-tracking hook) and does not expose any string setter ("Source",
            // "EditableContent", "InstanceXml") — only DeserializeFromXml(string), which
            // mutates internal state but leaves the part's Mode = Unchanged. Without setting
            // Dirty/Mode the SDK's KBObjectManager.PrepareSave short-circuits even under
            // KBObjectSavePreferences.ForceSave because the entity-level dirty check on the
            // PART (not the object) wins. Force both flags explicitly.
            var flags = BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance;

            try
            {
                var invalidate = part.GetType().GetMethod("InvalidateLastModification", flags, null, Type.EmptyTypes, null);
                if (invalidate != null)
                {
                    invalidate.Invoke(part, null);
                    Logger.Info("[PATTERN-WRITE] Invoked InvalidateLastModification on pattern part.");
                }
            }
            catch (Exception ex)
            {
                Logger.Info("[PATTERN-WRITE] InvalidateLastModification skipped: " + ex.Message);
            }

            Logger.Info("[PATTERN-WRITE] " + (SdkReflection.MarkDirty(part)
                ? "Forced part.Dirty = true."
                : "No writable bool Dirty/IsDirty on " + part.GetType().Name + "; the save may not see the change."));

            try
            {
                var modeProp = part.GetType().GetProperty("Mode", flags);
                if (modeProp != null && modeProp.CanWrite)
                {
                    // Mode is an enum: Unchanged | Added | Modified | Deleted. Lift to Modified.
                    var modified = Enum.Parse(modeProp.PropertyType, "Modified", ignoreCase: true);
                    modeProp.SetValue(part, modified);
                    Logger.Info("[PATTERN-WRITE] Forced part.Mode = Modified.");
                }
            }
            catch (Exception ex) { Logger.Info("[PATTERN-WRITE] Set Mode=Modified skipped: " + ex.Message); }
        }

        private static bool TryApplyPatternDataFromXml(global::Artech.Architecture.Common.Objects.KBObjectPart resolvedPart, string innerXml)
        {
            if (resolvedPart == null || string.IsNullOrWhiteSpace(innerXml)) return false;

            try
            {
                var flags = BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance;
                var method = resolvedPart.GetType()
                    .GetMethods(flags)
                    .FirstOrDefault(m =>
                        string.Equals(m.Name, "DeserializeDataFrom", StringComparison.Ordinal) &&
                        m.GetParameters().Length == 1 &&
                        typeof(System.Xml.XmlElement).IsAssignableFrom(m.GetParameters()[0].ParameterType));
                if (method == null)
                {
                    Logger.Info("[PATTERN-WRITE] DeserializeDataFrom(XmlElement) not found on " + resolvedPart.GetType().FullName);
                    return false;
                }

                // SerializeDataTo(XmlElement target) writes the pattern data AS CHILDREN of target.
                // The inverse, DeserializeDataFrom, reads from the same shape — i.e. expects to be
                // passed the PARENT element whose first/only child is the <instance>. Passing
                // <instance> directly causes the SDK to read its (non-existent) <instance> child
                // and persist an empty <instance/>. Wrap the innerXml in a transient parent;
                // use a temp doc for parsing then ImportNode (preserving whitespace would inject
                // XmlWhitespace nodes that fail the SDK's strict XmlElement cast).
                var sourceDoc = new System.Xml.XmlDocument { PreserveWhitespace = false };
                sourceDoc.LoadXml(innerXml);

                var hostDoc = new System.Xml.XmlDocument { PreserveWhitespace = false };
                var parent = hostDoc.CreateElement("Data");
                hostDoc.AppendChild(parent);
                var imported = hostDoc.ImportNode(sourceDoc.DocumentElement, deep: true);
                parent.AppendChild(imported);

                method.Invoke(resolvedPart, new object[] { parent });
                return true;
            }
            catch (Exception ex)
            {
                var inner = ex.InnerException ?? ex;
                Logger.Warn("[PATTERN-WRITE] DeserializeDataFrom(XmlElement) threw: " + inner.GetType().Name + ": " + inner.Message);
                return false;
            }
        }

        private void ApplyPatternEnvelope(global::Artech.Architecture.Common.Objects.KBObjectPart resolvedPart, string envelopeXml, string innerXml)
        {
            // The canonical pattern-part data mutation is DeserializeDataFrom(XmlElement).
            // SerializeToXml/DeserializeFromXml only round-trip the <Properties> bag (IsDefault etc),
            // NOT the actual pattern XML. Discovered via runtime reflection — see
            // src/GxMcp.Worker/Services/WriteService.cs commit history for the inspection trail.
            if (TryApplyPatternDataFromXml(resolvedPart, innerXml))
            {
                Logger.Info("[PATTERN-WRITE] DeserializeDataFrom(XmlElement) applied with " + (innerXml?.Length ?? 0) + " chars.");
                return;
            }

            if (TryApplyNativePatternMutationExperiment(resolvedPart, innerXml))
            {
                Logger.Info("[PATTERN-DEBUG] Native pattern mutation experiment applied.");
                return;
            }

            // SerializeToXml/DeserializeFromXml on KBObjectPart round-trip the wrapped envelope
            // (<Part type="..."><Data><![CDATA[...]]></Data></Part>). Passing the bare inner XML
            // is silently ignored, so prefer the envelope and fall back to innerXml only if
            // envelope construction failed upstream.
            string payload = !string.IsNullOrWhiteSpace(envelopeXml) ? envelopeXml : innerXml;

            var executeUpdateMethod = resolvedPart.GetType().GetMethod(
                "ExecuteUpdate",
                BindingFlags.Public | BindingFlags.Instance,
                null,
                new[] { typeof(string), typeof(Action) },
                null);

            if (executeUpdateMethod != null)
            {
                Action updateAction = () => resolvedPart.DeserializeFromXml(payload);
                executeUpdateMethod.Invoke(resolvedPart, new object[] { "MCP pattern update", updateAction });
                return;
            }

            resolvedPart.DeserializeFromXml(payload);
        }
    }
}
