using System;
using System.Collections;
using System.Linq;
using System.Xml.Linq;
using Artech.Architecture.Common.Objects;
using GxMcp.Worker.Services;
using Newtonsoft.Json.Linq;

namespace GxMcp.Worker.Compatibility
{
    internal static partial class WorkWithSdkAdapter
    {
        public static bool RemoveAction(
            KBObject instanceObj,
            PatternAnalysisService patterns,
            WriteService write,
            string tabCode,
            string actionName,
            bool dryRun,
            out JObject result,
            out string errorCode,
            out string errorMessage)
        {
            result = null;
            errorCode = null;
            errorMessage = null;

            if (!ExecuteActionMutation(
                instanceObj,
                patterns,
                write,
                tabCode,
                actionName,
                dryRun,
                operationName: "RemoveAction",
                verificationReadFailedMessage: "Action was removed, but verification re-read failed.",
                validateInputs: (out string inputErrorCode, out string inputErrorMessage) =>
                {
                    inputErrorCode = null;
                    inputErrorMessage = null;

                    if (string.IsNullOrWhiteSpace(tabCode))
                    {
                        inputErrorCode = "MissingTab";
                        inputErrorMessage = "tab is required for remove_action.";
                        return false;
                    }

                    if (string.IsNullOrWhiteSpace(actionName))
                    {
                        inputErrorCode = "MissingActionName";
                        inputErrorMessage = "actionName is required for remove_action.";
                        return false;
                    }

                    return true;
                },
                buildPlan: (JObject targetTab, JArray existingActions, out JObject plan, out string planErrorCode, out string planErrorMessage) =>
                {
                    plan = null;
                    planErrorCode = null;
                    planErrorMessage = null;

                    var targetAction = existingActions?.FirstOrDefault(a => string.Equals(a["name"]?.ToString(), actionName, StringComparison.OrdinalIgnoreCase)) as JObject;
                    if (targetAction == null)
                    {
                        planErrorCode = "ActionNotFound";
                        string available = existingActions != null && existingActions.Count > 0
                            ? string.Join(", ", existingActions.Select(a => a["name"]?.ToString()))
                            : "(none)";
                        planErrorMessage = $"Action '{actionName}' was not found on tab '{tabCode}' in WorkWith instance '{instanceObj.Name}'. Available actions: {available}.";
                        return false;
                    }

                    var validations = new JObject
                    {
                        ["targetObjectResolved"] = true,
                        ["workWithInstanceResolved"] = true,
                        ["tabExists"] = true,
                        ["actionFound"] = true
                    };

                    plan = new JObject
                    {
                        ["instance"] = instanceObj.Name,
                        ["tab"] = tabCode,
                        ["actionName"] = actionName,
                        ["action"] = targetAction,
                        ["valid"] = true,
                        ["validations"] = validations,
                        ["route"] = IsNativeSdkAvailable ? "native-sdk" : "xml-fallback",
                        ["defaultNormalization"] = IsNativeSdkAvailable ? NativeDefaultNormalization : FallbackDefaultNormalization
                    };
                    return true;
                },
                mutateNativeTab: sdkTab =>
                {
                    var removeActionMethod = sdkTab.GetType().GetMethod("RemoveAction", new[] { typeof(string) });
                    if (removeActionMethod != null)
                    {
                        removeActionMethod.Invoke(sdkTab, new object[] { actionName });
                    }
                    else
                    {
                        var actionsProp = sdkTab.GetType().GetProperty("Actions");
                        var actionsList = actionsProp?.GetValue(sdkTab, null) as IEnumerable;
                        if (actionsList != null)
                        {
                            object actionToRemove = null;
                            foreach (var act in actionsList)
                            {
                                string name = act.GetType().GetProperty("Name")?.GetValue(act, null) as string;
                                if (string.Equals(name, actionName, StringComparison.OrdinalIgnoreCase))
                                {
                                    actionToRemove = act;
                                    break;
                                }
                            }
                            if (actionToRemove != null)
                            {
                                var removeMethod = actionsList.GetType().GetMethod("Remove", new[] { actionToRemove.GetType() })
                                    ?? actionsList.GetType().GetMethod("Remove");
                                removeMethod?.Invoke(actionsList, new object[] { actionToRemove });
                            }
                        }
                    }

                    return true;
                },
                mutateXml: (string currentXml, out string newXml, out string xmlErrorCode, out string xmlErrorMessage) =>
                    TryRemoveActionFromXml(currentXml, tabCode, actionName, out newXml, out xmlErrorCode, out xmlErrorMessage),
                out var outcome,
                out errorCode,
                out errorMessage))
            {
                return false;
            }

            if (outcome.DryRun)
            {
                result = outcome.Plan;
                return true;
            }

            if (outcome.VerifiedAction != null)
            {
                errorCode = "VerificationFailed";
                errorMessage = $"Action '{actionName}' was still present in the verified post-write state.";
                return false;
            }

            var existingActionsBeforeWrite = outcome.ExistingActions;
            var verifiedActions = outcome.VerifiedActions;
            if (existingActionsBeforeWrite != null)
            {
                foreach (var neighbor in existingActionsBeforeWrite)
                {
                    string neighborName = neighbor["name"]?.ToString();
                    if (string.Equals(neighborName, actionName, StringComparison.OrdinalIgnoreCase)) continue;
                    if (verifiedActions == null || !verifiedActions.Any(a => string.Equals(a["name"]?.ToString(), neighborName, StringComparison.OrdinalIgnoreCase)))
                    {
                        errorCode = "VerificationFailed";
                        errorMessage = $"Neighbor action '{neighborName}' was unexpectedly lost after removing '{actionName}'.";
                        return false;
                    }
                }
            }

            result = new JObject
            {
                ["instance"] = instanceObj.Name,
                ["tab"] = tabCode,
                ["removedAction"] = actionName,
                ["remainingActions"] = verifiedActions ?? new JArray(),
                ["verified"] = true,
                ["route"] = outcome.NativeSucceeded ? "native-sdk" : "xml-fallback",
                ["verificationScope"] = "removed action absence, neighbor actions integrity, and post-write reread of the received in-memory instance",
                ["defaultNormalization"] = outcome.NativeSucceeded ? NativeDefaultNormalization : FallbackDefaultNormalization,
                ["persistenceEvidence"] = BuildPersistenceEvidence()
            };

            return true;
        }

        internal static bool TryRemoveActionFromXml(
            string xml,
            string tabCode,
            string actionName,
            out string newXml,
            out string errorCode,
            out string errorMessage)
        {
            return TryMutateActionXml(
                xml,
                tabCode,
                actionName,
                (XElement tabElem, XElement actionsElem, XElement existingAct, out string errCode, out string errMsg) =>
                {
                    errCode = null;
                    errMsg = null;

                    if (existingAct == null)
                    {
                        errCode = "ActionNotFound";
                        errMsg = $"Action '{actionName}' not found on tab '{tabCode}'.";
                        return false;
                    }

                    existingAct.Remove();
                    return true;
                },
                out newXml,
                out errorCode,
                out errorMessage);
        }
    }
}
