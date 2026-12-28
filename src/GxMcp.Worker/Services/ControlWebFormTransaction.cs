using System;
using System.Xml.Linq;
using Artech.Architecture.Common.Objects;
using GxMcp.Worker.Helpers;
using GxMcp.Worker.Models;
using Newtonsoft.Json.Linq;

namespace GxMcp.Worker.Services
{
    /// <summary>
    /// Shared transactional WebForm write, post-write verification, cache invalidation, and verified
    /// rollback coordinator for typed layout-control property edits (<see cref="ControlConditionsService"/>
    /// and <see cref="ControlParametersService"/>).
    /// </summary>
    internal sealed class ControlWebFormTransaction
    {
        private readonly ObjectService _objectService;
        private readonly WriteService _writeService;

        internal ControlWebFormTransaction(ObjectService objectService, WriteService writeService)
        {
            _objectService = objectService;
            _writeService = writeService;
        }

        internal readonly struct FreshReadResult
        {
            internal readonly ControlParametersService.ControlContext Fresh;
            internal readonly KBObject FreshObject;
            internal readonly string FailureReason;

            internal FreshReadResult(ControlParametersService.ControlContext fresh, KBObject freshObject, string failureReason)
            {
                Fresh = fresh;
                FreshObject = freshObject;
                FailureReason = failureReason;
            }
        }

        internal sealed class Options
        {
            public string PropertyName { get; set; }
            public string LogTag { get; set; }
            public string Noun { get; set; }
            public string UnreadableWriteSubject { get; set; }
            public string SnapshotFailedCode { get; set; }
            public string WriteFailedCode { get; set; }
            public string VerificationFailedCode { get; set; }
            public string AppliedCode { get; set; }
            public Action<JObject> EnrichPipelineFailure { get; set; }
            public Func<string> InjectedVerificationFailure { get; set; }
            public Func<FreshReadResult> ReadFresh { get; set; }
            public Func<ControlParametersService.ControlContext, string> VerifyPersistedValue { get; set; }
            public Func<string, string, Func<XElement, bool>, string> DescribeLayoutDifference { get; set; }
            public Action<JObject, ControlParametersService.ControlContext, ObjectMoveSnapshot> EnrichSuccessResult { get; set; }
        }

        internal string Apply(string target, string typeFilter, ControlParametersService.ControlContext before,
            string newXml, JObject result, Options options)
        {
            ObjectMoveSnapshot snapshot;
            try { snapshot = ObjectMoveSnapshot.Capture(before.Object); }
            catch (Exception ex)
            {
                return McpResponse.Err(code: options.SnapshotFailedCode, target: target,
                    message: "The complete object could not be captured before editing, so nothing was written: " + ex.Message,
                    extra: new JObject { ["persisted"] = false });
            }

            string raw = _writeService.WriteObject(
                target, "WebForm", newXml, typeFilter,
                autoValidate: true, preferFastSourceSave: false, autoInjectVariables: false, dryRun: false,
                explicitBase64: false, strictVerify: true, rollbackOnFailure: true, forceWrite: false,
                baseVersion: before.CurrentVersion);

            if (!ControlParametersService.TryParseWriteResponse(raw, out JObject write, out string unreadable))
            {
                Logger.Error(options.LogTag + " the write pipeline answered something that is not JSON: " + unreadable);
                return McpResponse.Err(code: options.WriteFailedCode, target: target,
                    message: "The write pipeline's answer could not be read, so " + options.UnreadableWriteSubject + " may or may not be persisted: " + unreadable,
                    hint: "Read the control's " + options.Noun + " again to see what is persisted before retrying.",
                    extra: new JObject { ["persistenceStateKnown"] = false });
            }

            bool pipelineOk = string.Equals(write["status"]?.ToString(), "ok", StringComparison.OrdinalIgnoreCase)
                || string.Equals(write["status"]?.ToString(), "success", StringComparison.OrdinalIgnoreCase);
            if (!pipelineOk)
            {
                write["property"] = options.PropertyName;
                options.EnrichPipelineFailure?.Invoke(write);
                return write.ToString(Newtonsoft.Json.Formatting.None);
            }

            string injected = options.InjectedVerificationFailure?.Invoke();
            if (injected != null) return RollBack(target, typeFilter, before, snapshot, options, injected);

            var freshRead = options.ReadFresh();
            var fresh = freshRead.Fresh;
            if (fresh == null)
                return RollBack(target, typeFilter, before, snapshot, options, freshRead.FailureReason);

            string valueMismatch = options.VerifyPersistedValue(fresh);
            if (valueMismatch != null)
                return RollBack(target, typeFilter, before, snapshot, options, valueMismatch);

            var freshObject = freshRead.FreshObject;
            if (freshObject != null)
            {
                var otherParts = snapshot.CompareParts(freshObject, "WebForm");
                if (!otherParts.Equal)
                    return RollBack(target, typeFilter, before, snapshot, options,
                        "The save changed another part of the object (" + string.Join(", ", otherParts.ChangedPartKeys ?? new string[0]) + ").");
            }

            string layoutDifference = options.DescribeLayoutDifference(
                before.CurrentXml, fresh.CurrentXml, ControlParametersService.MatchControlElement(before.Control));
            if (layoutDifference != null)
                return RollBack(target, typeFilter, before, snapshot, options,
                    "The save changed something other than the control's " + options.Noun + ": " + layoutDifference);

            PropertyService.InvalidatePropertyCache(before.Object);
            if (freshObject != null) PropertyService.InvalidatePropertyCache(freshObject);

            result["persisted"] = true;
            result["sdkSaveCompleted"] = true;
            result["reReadConfirmed"] = true;
            result["verified"] = true;
            result["versionToken"] = fresh.CurrentVersion;
            result["previousVersion"] = before.CurrentVersion;
            result["layoutPreserved"] = true;
            result["otherPartsPreserved"] = true;
            options.EnrichSuccessResult?.Invoke(result, fresh, snapshot);
            return JObject.Parse(McpResponse.Ok(target: target, code: options.AppliedCode, result: result))
                .ToString(Newtonsoft.Json.Formatting.None);
        }

        // The pipeline accepted the write but the control-level check did not: put the form back
        // as it was, then prove with a fresh read that it IS back. Whatever cannot be proven is
        // said so; "rolled back" is never asserted without that read.
        private string RollBack(string target, string typeFilter, ControlParametersService.ControlContext before,
            ObjectMoveSnapshot snapshot, Options options, string reason)
        {
            bool attempted = false, restored = false, verified = false;
            string rollbackNote = null;
            try
            {
                attempted = true;
                string raw = _writeService.WriteObject(
                    target, "WebForm", before.CurrentXml, typeFilter,
                    autoValidate: true, preferFastSourceSave: false, autoInjectVariables: false, dryRun: false,
                    explicitBase64: false, strictVerify: true, rollbackOnFailure: false, forceWrite: false);
                var restoreResponse = JObject.Parse(raw);
                restored = string.Equals(restoreResponse["status"]?.ToString(), "ok", StringComparison.OrdinalIgnoreCase)
                    || string.Equals(restoreResponse["status"]?.ToString(), "success", StringComparison.OrdinalIgnoreCase);
                if (!restored) rollbackNote = restoreResponse["error"]?["message"]?.ToString() ?? restoreResponse["message"]?.ToString();

                var currentJson = JObject.Parse(_objectService.ReadObjectSourceForVerification(target, "WebForm", typeFilter));
                string currentXml = currentJson["source"]?.ToString();
                var freshObject = _objectService.FindObjectFreshByIdentity(before.Object);
                verified = restored && currentXml != null
                    && ControlParametersService.DescribeLayoutDifference(before.CurrentXml, currentXml, includeTarget: true) == null
                    && freshObject != null && snapshot.Compare(freshObject).Equal;
            }
            catch (Exception ex)
            {
                rollbackNote = ex.Message;
            }

            PropertyService.InvalidatePropertyCache(before.Object);

            return McpResponse.Err(
                code: options.VerificationFailedCode, target: target,
                message: reason + (verified
                    ? " The complete object was restored and verified by a fresh read."
                    : " The restore could not be verified: read the control again before deciding on another edit."),
                hint: verified ? "Nothing changed; correct the request and retry." : "Do not retry automatically; read the control's " + options.Noun + " and the WebForm first.",
                extra: new JObject
                {
                    ["persisted"] = !verified,
                    ["persistenceStateKnown"] = verified,
                    ["rollback"] = new JObject
                    {
                        ["attempted"] = attempted,
                        ["restored"] = restored,
                        ["verified"] = verified,
                        ["note"] = rollbackNote
                    }
                });
        }
    }
}
