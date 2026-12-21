using System;
using System.Collections;
using System.Linq;
using System.Reflection;
using System.Xml.Linq;
using Artech.Architecture.Common.Objects;
using GxMcp.Worker.Helpers;
using GxMcp.Worker.Services;
using Newtonsoft.Json.Linq;

namespace GxMcp.Worker.Compatibility
{
    internal static partial class WorkWithSdkAdapter
    {
        private delegate bool ActionInputValidator(out string errorCode, out string errorMessage);

        private delegate bool ActionPlanBuilder(
            JObject targetTab,
            JArray existingActions,
            out JObject plan,
            out string errorCode,
            out string errorMessage);

        private delegate bool ActionXmlMutator(
            string currentXml,
            out string newXml,
            out string errorCode,
            out string errorMessage);

        private delegate bool ActionXmlTabMutator(
            XElement tabElem,
            XElement actionsElem,
            XElement existingAct,
            out string errorCode,
            out string errorMessage);

        private sealed class ActionMutationOutcome
        {
            public bool DryRun { get; set; }
            public JObject Plan { get; set; }
            public bool NativeSucceeded { get; set; }
            public WorkWithReadSource PreCheckSource { get; set; }
            public WorkWithReadSource ObservedSource { get; set; }
            public JArray ExistingActions { get; set; }
            public JArray VerifiedActions { get; set; }
            public JObject VerifiedAction { get; set; }
        }

        private static JObject FindActionTab(JArray tabs, string tabCode)
        {
            return tabs.FirstOrDefault(t =>
                string.Equals(t["code"]?.ToString(), tabCode, StringComparison.OrdinalIgnoreCase) ||
                string.Equals(t["name"]?.ToString(), tabCode, StringComparison.OrdinalIgnoreCase)) as JObject;
        }

        private static bool ExecuteActionMutation(
            KBObject instanceObj,
            PatternAnalysisService patterns,
            WriteService write,
            string tabCode,
            string actionName,
            bool dryRun,
            string operationName,
            string verificationReadFailedMessage,
            ActionInputValidator validateInputs,
            ActionPlanBuilder buildPlan,
            Func<object, bool> mutateNativeTab,
            ActionXmlMutator mutateXml,
            out ActionMutationOutcome outcome,
            out string errorCode,
            out string errorMessage)
        {
            outcome = null;
            errorCode = null;
            errorMessage = null;

            if (instanceObj == null)
            {
                errorCode = "NullInstance";
                errorMessage = "WorkWith PatternInstance object is null.";
                return false;
            }

            if (validateInputs != null && !validateInputs(out errorCode, out errorMessage))
            {
                return false;
            }

            // Step 1: Pre-check tab existence
            if (!ListActions(instanceObj, patterns, out var tabs, out var preCheckSource, out var listError))
            {
                errorCode = listError ?? "ListActionsFailed";
                errorMessage = $"Could not inspect tabs for WorkWith instance '{instanceObj.Name}': {listError}";
                return false;
            }

            var targetTab = FindActionTab(tabs, tabCode);
            if (targetTab == null)
            {
                errorCode = "TabNotFound";
                errorMessage = $"Tab '{tabCode}' was not found in WorkWith instance '{instanceObj.Name}'. Available tabs: {string.Join(", ", tabs.Select(t => t["code"]?.ToString()))}.";
                return false;
            }

            var existingActions = targetTab["actions"] as JArray;

            // Step 2: Operation-specific validation, plan construction, and dry-run early return
            if (!buildPlan(targetTab, existingActions, out var plan, out errorCode, out errorMessage))
            {
                if (plan != null)
                {
                    outcome = new ActionMutationOutcome { Plan = plan };
                }
                return false;
            }

            if (dryRun)
            {
                outcome = new ActionMutationOutcome
                {
                    DryRun = true,
                    Plan = plan
                };
                return true;
            }

            // Step 3: Native SDK write with XML fallback
            bool nativeSucceeded = false;
            var asm = GetWorkWithAssembly();
            if (asm != null)
            {
                try
                {
                    var wwiType = asm.GetType("Artech.Patterns.WorkWith.WorkWithInstance");
                    var loadMethod = wwiType?.GetMethod("Load", BindingFlags.Public | BindingFlags.Static);
                    object wwi = loadMethod?.Invoke(null, new object[] { instanceObj });
                    if (wwi != null)
                    {
                        var levels = wwiType.GetProperty("Levels")?.GetValue(wwi, null) as IEnumerable;
                        object sdkTab = null;
                        if (levels != null)
                        {
                            foreach (var level in levels)
                            {
                                var view = level.GetType().GetProperty("View")?.GetValue(level, null);
                                if (view == null) continue;
                                var tabColl = view.GetType().GetProperty("Tabs")?.GetValue(view, null);
                                if (tabColl == null) continue;
                                var findTabMethod = tabColl.GetType().GetMethod("FindTab", new[] { typeof(string) });
                                sdkTab = findTabMethod?.Invoke(tabColl, new object[] { tabCode });
                                if (sdkTab != null) break;
                            }
                        }

                        if (sdkTab != null && mutateNativeTab(sdkTab))
                        {
                            var saveToMethod = wwiType.GetMethod("SaveTo", new[] { instanceObj.GetType() })
                                ?? wwiType.GetMethod("SaveTo");
                            saveToMethod?.Invoke(wwi, new object[] { instanceObj });

                            instanceObj.Save();
                            nativeSucceeded = true;
                        }
                    }
                }
                catch (Exception ex)
                {
                    Logger.Warn($"[WorkWithSdkAdapter] Native {operationName} failed, falling back to XML: " + ex.Message);
                }
            }

            if (!nativeSucceeded)
            {
                string currentXml = patterns?.ReadPatternPartXml(instanceObj, "PatternInstance", PatternRegistry.WorkWithPatternId, out _, out _);
                if (string.IsNullOrWhiteSpace(currentXml))
                {
                    errorCode = "PatternInstanceXmlEmpty";
                    errorMessage = "Could not read PatternInstance XML for " + instanceObj.Name;
                    return false;
                }

                if (!mutateXml(currentXml, out string newXml, out errorCode, out errorMessage))
                {
                    return false;
                }

                if (write != null)
                {
                    var writeResult = write.WriteObject(instanceObj.Name, "PatternInstance", newXml, dryRun: false, allowGridStructure: true);
                    var writeJson = JObject.Parse(writeResult);
                    if (writeJson["error"] != null)
                    {
                        errorCode = writeJson["error"]?["code"]?.ToString() ?? "PatternSaveFailed";
                        errorMessage = writeJson["error"]?["message"]?.ToString() ?? "Failed to save PatternInstance";
                        return false;
                    }
                }
                else
                {
                    instanceObj.Save();
                }
            }

            // Step 4: Verification reread
            if (!ListActions(instanceObj, patterns, out var verifyTabs, out var observedSource, out _))
            {
                errorCode = "VerificationReadFailed";
                errorMessage = verificationReadFailedMessage;
                return false;
            }

            if (verifyTabs.Count < tabs.Count)
            {
                errorCode = "VerificationFailed";
                errorMessage = $"Instance tabs were truncated after write: expected at least {tabs.Count} tabs, found {verifyTabs.Count}.";
                return false;
            }

            var verifiedTab = FindActionTab(verifyTabs, tabCode);
            var verifiedActions = verifiedTab?["actions"] as JArray;
            var verifiedAct = verifiedActions?.FirstOrDefault(a => string.Equals(a["name"]?.ToString(), actionName, StringComparison.OrdinalIgnoreCase)) as JObject;

            outcome = new ActionMutationOutcome
            {
                DryRun = false,
                Plan = plan,
                NativeSucceeded = nativeSucceeded,
                PreCheckSource = preCheckSource,
                ObservedSource = observedSource,
                ExistingActions = existingActions,
                VerifiedActions = verifiedActions,
                VerifiedAction = verifiedAct
            };
            return true;
        }

        private static bool TryMutateActionXml(
            string xml,
            string tabCode,
            string actionName,
            ActionXmlTabMutator mutateTab,
            out string newXml,
            out string errorCode,
            out string errorMessage)
        {
            newXml = null;
            errorCode = null;
            errorMessage = null;

            try
            {
                var doc = XDocument.Parse(xml, LoadOptions.PreserveWhitespace);
                var tabElem = doc.Descendants().FirstOrDefault(e =>
                    string.Equals(e.Name.LocalName, "tab", StringComparison.OrdinalIgnoreCase) &&
                    (string.Equals((string)e.Attribute("code"), tabCode, StringComparison.OrdinalIgnoreCase) ||
                     string.Equals((string)e.Attribute("name"), tabCode, StringComparison.OrdinalIgnoreCase)));

                if (tabElem == null)
                {
                    errorCode = "TabNotFound";
                    errorMessage = $"Tab '{tabCode}' not found in XML.";
                    return false;
                }

                var actionsElem = tabElem.Elements().FirstOrDefault(e => string.Equals(e.Name.LocalName, "actions", StringComparison.OrdinalIgnoreCase));
                var existingAct = actionsElem?.Elements().FirstOrDefault(e =>
                    string.Equals(e.Name.LocalName, "action", StringComparison.OrdinalIgnoreCase) &&
                    string.Equals((string)e.Attribute("name"), actionName, StringComparison.OrdinalIgnoreCase));

                if (!mutateTab(tabElem, actionsElem, existingAct, out errorCode, out errorMessage))
                {
                    return false;
                }

                newXml = doc.ToString(SaveOptions.DisableFormatting);
                return true;
            }
            catch (Exception ex)
            {
                errorCode = "XmlMutationFailed";
                errorMessage = ex.Message;
                return false;
            }
        }
    }
}
