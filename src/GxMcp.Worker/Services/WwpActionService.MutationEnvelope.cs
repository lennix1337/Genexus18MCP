using System;
using Artech.Architecture.Common.Objects;
using GxMcp.Worker.Helpers;
using GxMcp.Worker.Models;
using Newtonsoft.Json.Linq;

namespace GxMcp.Worker.Services
{
    public sealed partial class WwpActionService
    {
        private sealed class WwpMutationContext
        {
            private readonly WwpActionService _service;
            private bool _parentResolved;

            internal WwpMutationContext(WwpActionService service, string target, KBObject currentInstance,
                KBObjectPart currentPart, string currentXml, string currentVersion)
            {
                _service = service;
                Target = target;
                CurrentInstance = currentInstance;
                CurrentPart = currentPart;
                CurrentXml = currentXml;
                CurrentVersion = currentVersion;
            }

            internal string Target { get; }
            internal KBObject CurrentInstance { get; }
            internal KBObjectPart CurrentPart { get; }
            internal string CurrentXml { get; }
            internal string CurrentVersion { get; }

            internal KBObject Parent { get; private set; }
            internal string ParentWebFormBefore { get; private set; }
            internal byte[] NativeBytes { get; private set; }
            internal SnapshotBundle Snapshots { get; private set; }
            internal string ApplyOnSaveBefore { get; private set; }
            internal bool PersistenceStarted { get; private set; }

            internal KBObject EnsureParentResolved()
            {
                if (!_parentResolved)
                {
                    Parent = WwpProjectionHelper.ResolveHostParent(CurrentInstance, _service._objects, CurrentXml);
                    _parentResolved = true;
                }
                return Parent;
            }

            internal void CaptureBeforeMutationState()
            {
                KBObject parent = EnsureParentResolved();
                ParentWebFormBefore = _service.ReadPart(parent, "WebForm");
                NativeBytes = ReadPartBytes(CurrentPart);
                Snapshots = _service.CaptureSnapshots(CurrentInstance, CurrentXml, parent, ParentWebFormBefore);
                ApplyOnSaveBefore = ReadObjectProperty(CurrentInstance, "SDPlus_Editor_Apply_On_Save");
            }

            internal void MarkPersistenceStarted() => PersistenceStarted = true;
        }

        private sealed class WwpMutationOptions
        {
            internal string Target;
            internal KBObject RequestedObject;
            internal string ExpectedVersion;
            internal bool RequireExpectedVersion;
            internal bool ResolvePartOwnerFromTarget;
            internal string StaleMessage;
            internal bool RollbackOnFailure = true;
            internal string LogPrefix;
            internal string DefaultErrorCode;

            internal Func<WwpMutationContext, string> PlanLocked;
            internal Func<WwpMutationContext, string> BuildSnapshotRequired;
            internal Func<WwpMutationContext, string> BeforeExecute;
            internal Func<WwpMutationContext, string> Execute;

            internal Action<WwpMutationContext, Exception> BeforeRollbackLog;
            internal Func<WwpMutationContext, JObject> CustomRestore;
            internal Func<WwpMutationContext, Exception, JObject, string> BuildError;
        }

        private static string ReadExpectedVersion(JObject args) =>
            args?["baseVersion"]?.ToString()
            ?? args?["expectedVersion"]?.ToString()
            ?? args?["versionToken"]?.ToString();

        private string ExecuteLockedMutation(WwpMutationOptions options)
        {
            string target = options.Target;
            lock (WriteService.AcquirePerTargetLock(target))
            {
                KBObject lockedTarget = _objects.FindObject(target) ?? options.RequestedObject;
                KBObject currentInstance;
                KBObjectPart currentPart;
                string currentXml;

                if (options.ResolvePartOwnerFromTarget)
                {
                    string readXml = _patterns.ReadPatternPartXml(lockedTarget, "PatternInstance", PatternRegistry.WorkWithPlusPatternId,
                        out _, out _);
                    // The instance that is saved, snapshotted and re-read must be the object that owns
                    // the part being changed. For a Transaction/WebPanel target the read and the envelope
                    // each resolve their own copy of the WorkWithPlus object, so the part's owner is used
                    // for everything below; saving a different copy would leave the change unpersisted.
                    _patterns.BuildPatternPartEnvelope(lockedTarget, "PatternInstance", readXml, PatternRegistry.WorkWithPlusPatternId,
                        out currentInstance, out currentPart);
                    if (currentInstance == null || currentPart == null || string.IsNullOrWhiteSpace(readXml))
                        return BuildWwpInstanceNotResolvable(target);
                    currentXml = _patterns.ReadPatternPartXml(currentInstance, "PatternInstance", PatternRegistry.WorkWithPlusPatternId,
                        out _, out _);
                    if (string.IsNullOrWhiteSpace(currentXml)) currentXml = readXml;
                }
                else
                {
                    currentXml = _patterns.ReadPatternPartXml(lockedTarget, "PatternInstance", PatternRegistry.WorkWithPlusPatternId,
                        out currentInstance, out _);
                    if (currentInstance == null || string.IsNullOrWhiteSpace(currentXml))
                        return BuildWwpInstanceNotResolvable(target);
                    // The part is resolved from the instance that was read (issue #638): resolving it from
                    // the requested host yields another copy of the WorkWithPlus object, and saving one copy
                    // with the other's part persists nothing.
                    _patterns.BuildPatternPartEnvelope(currentInstance, "PatternInstance", currentXml, PatternRegistry.WorkWithPlusPatternId,
                        out currentInstance, out currentPart);
                    if (currentInstance == null || currentPart == null || string.IsNullOrWhiteSpace(currentXml))
                        return BuildWwpInstanceNotResolvable(target);
                }

                string expectedVersion = options.ExpectedVersion;
                string currentVersion = WriteService.ComputeContentVersionToken(currentInstance, currentXml);
                bool stale = options.RequireExpectedVersion
                    ? !string.Equals(expectedVersion, currentVersion, StringComparison.Ordinal)
                    : !string.IsNullOrWhiteSpace(expectedVersion)
                        && !string.Equals(expectedVersion, currentVersion, StringComparison.Ordinal);
                if (stale)
                    return BuildWwpStaleObject(target, expectedVersion, currentVersion, options.StaleMessage);

                var ctx = new WwpMutationContext(this, target, currentInstance, currentPart, currentXml, currentVersion);

                if (options.PlanLocked != null)
                {
                    string planResponse = options.PlanLocked(ctx);
                    if (planResponse != null) return planResponse;
                }

                ctx.CaptureBeforeMutationState();
                if (WwpSnapshotsIncomplete(ctx.NativeBytes, ctx.Parent, ctx.ParentWebFormBefore, ctx.Snapshots))
                    return options.BuildSnapshotRequired(ctx);

                if (options.BeforeExecute != null)
                {
                    string beforeResponse = options.BeforeExecute(ctx);
                    if (beforeResponse != null) return beforeResponse;
                }

                try
                {
                    return options.Execute(ctx);
                }
                catch (Exception ex)
                {
                    options.BeforeRollbackLog?.Invoke(ctx, ex);
                    JObject rollback = options.CustomRestore != null
                        ? options.CustomRestore(ctx)
                        : options.RollbackOnFailure
                            ? RestoreSnapshots(ctx.CurrentInstance, ctx.CurrentPart, ctx.NativeBytes,
                                ctx.CurrentXml, ctx.Parent, ctx.ParentWebFormBefore, ctx.ApplyOnSaveBefore)
                            : BuildSkippedRollback();
                    ExceptionRoot.Log(options.LogPrefix, ex);
                    if (options.BuildError != null)
                        return options.BuildError(ctx, ex, rollback);

                    WwpTabException typed = ex as WwpTabException;
                    return McpResponse.Err(
                        code: typed?.Code ?? options.DefaultErrorCode,
                        message: ExceptionRoot.Message(ex),
                        target: target,
                        extra: BuildBasicMutationFailureExtra(ctx, ex, rollback));
                }
            }
        }

        private static JObject BuildSkippedRollback() => new JObject
        {
            ["performed"] = false,
            ["skipped"] = true,
            ["exact"] = false
        };

        private static JObject BuildBasicMutationFailureExtra(WwpMutationContext ctx, Exception ex, JObject rollback) =>
            new JObject
            {
                ["exceptionType"] = ExceptionRoot.Unwrap(ex)?.GetType().Name,
                ["failureTrace"] = ExceptionRoot.FailureTrace(ex),
                ["persisted"] = false,
                ["patternReReadConfirmed"] = false,
                ["webFormProjectionConfirmed"] = false,
                ["snapshot"] = ctx.Snapshots.ToJson(),
                ["rollback"] = rollback,
                ["lifecycleExecuted"] = false
            };

        private static JObject BuildTrackedMutationFailureExtra(WwpMutationContext ctx, Exception ex, JObject rollback,
            bool rollbackOnFailure) => new JObject
        {
            ["exceptionType"] = ExceptionRoot.Unwrap(ex)?.GetType().Name,
            ["failureTrace"] = ExceptionRoot.FailureTrace(ex),
            ["persisted"] = false,
            ["saved"] = false,
            ["partialPersistenceDetected"] = PartialPersistenceAfterRollback(ctx.PersistenceStarted, rollback),
            ["patternReReadConfirmed"] = false,
            ["webFormProjectionConfirmed"] = false,
            ["rollback"] = rollback,
            ["rollbackPerformed"] = rollbackOnFailure,
            ["stateRestoredExactly"] = rollback["exact"]?.DeepClone() ?? false,
            ["snapshot"] = ctx.Snapshots.ToJson(),
            ["rollbackOnFailure"] = rollbackOnFailure,
            ["lifecycleExecuted"] = false
        };
    }
}
