using System;
using System.Collections.Generic;
using System.Diagnostics;
using Newtonsoft.Json.Linq;

namespace GxMcp.Worker.Services
{
    /// <summary>
    /// Bounds for the SDK reference walk inside <see cref="AnalyzeService.Get360Context"/>.
    /// Keeps STA worker latency predictable before <see cref="ContextBundleService.Apply"/>
    /// trims excess rows, while expanding a paged section's cap when a cursor is requested.
    /// </summary>
    internal sealed class Context360CollectionOptions
    {
        public const int DefaultMaxCalledSignatures = 25;
        public const int DefaultMaxReferencedTables = 20;
        public const int DefaultMaxReferencedSdts = 20;
        public const int DefaultMaxCallers = 10;
        public const int DefaultMaxOutgoingReferencesScanned = 2000;
        public const int DefaultMaxIncomingReferencesScanned = 500;
        public const int MaxCursorExpandedCap = 500;

        public int MaxCalledSignatures { get; set; } = DefaultMaxCalledSignatures;
        public int MaxReferencedTables { get; set; } = DefaultMaxReferencedTables;
        public int MaxReferencedSdts { get; set; } = DefaultMaxReferencedSdts;
        public int MaxCallers { get; set; } = DefaultMaxCallers;
        public int MaxOutgoingReferencesScanned { get; set; } = DefaultMaxOutgoingReferencesScanned;
        public int MaxIncomingReferencesScanned { get; set; } = DefaultMaxIncomingReferencesScanned;
        public TimeSpan TimeBudget { get; set; } = TimeSpan.FromSeconds(5);
        public int DeadlineCheckInterval { get; set; } = 8;
        public Func<TimeSpan> ElapsedProvider { get; set; }

        public static Context360CollectionOptions CreateForCursor(
            string cursor,
            TimeSpan? timeBudget = null,
            int deadlineCheckInterval = 8)
        {
            var options = new Context360CollectionOptions
            {
                TimeBudget = timeBudget ?? TimeSpan.FromSeconds(5),
                DeadlineCheckInterval = Math.Max(1, deadlineCheckInterval)
            };

            ContextBundleService.ParseCursor(cursor, out string cursorSection, out int cursorOffset);
            if (!string.IsNullOrEmpty(cursorSection))
            {
                // Collect one item past the requested page so ContextBundleService.PageCollection
                // can still emit nextCursor when additional pages remain.
                long desired = (long)cursorOffset + ContextBundleService.DefaultPageSize + 1;
                int required = (int)Math.Min(MaxCursorExpandedCap, desired);

                if (string.Equals(cursorSection, "calledSignatures", StringComparison.OrdinalIgnoreCase))
                    options.MaxCalledSignatures = Math.Max(options.MaxCalledSignatures, required);
                else if (string.Equals(cursorSection, "referencedTables", StringComparison.OrdinalIgnoreCase))
                    options.MaxReferencedTables = Math.Max(options.MaxReferencedTables, required);
                else if (string.Equals(cursorSection, "referencedSDTs", StringComparison.OrdinalIgnoreCase))
                    options.MaxReferencedSdts = Math.Max(options.MaxReferencedSdts, required);
                else if (string.Equals(cursorSection, "callers", StringComparison.OrdinalIgnoreCase))
                    options.MaxCallers = Math.Max(options.MaxCallers, required);

                options.MaxOutgoingReferencesScanned = Math.Max(
                    options.MaxOutgoingReferencesScanned,
                    (options.MaxCalledSignatures + options.MaxReferencedTables + options.MaxReferencedSdts) * 8);
                options.MaxIncomingReferencesScanned = Math.Max(
                    options.MaxIncomingReferencesScanned,
                    options.MaxCallers * 10);
            }

            return options;
        }
    }

    internal sealed class Context360CollectionResult
    {
        public JArray CalledSignatures { get; } = new JArray();
        public JArray ReferencedTables { get; } = new JArray();
        public JArray ReferencedSdts { get; } = new JArray();
        public JArray Callers { get; } = new JArray();
        public bool BudgetExceeded { get; set; }
        public int OutgoingReferencesScanned { get; set; }
        public int IncomingReferencesScanned { get; set; }
    }

    /// <summary>
    /// SDK-free reference collection kernel used by <see cref="AnalyzeService.Get360Context"/>.
    /// Deduplicates reference keys before resolving objects, skips extraction for capped
    /// categories, and stops early on count caps or wall-clock budget expiry.
    /// </summary>
    internal static class Context360ReferenceCollector
    {
        public static Context360CollectionResult Collect<TOutRef, TInRef, TObject>(
            string targetObjectName,
            IEnumerable<TOutRef> outgoingReferences,
            Func<TOutRef, string> getOutgoingRefKey,
            Func<TOutRef, TObject> resolveOutgoingObject,
            Func<TObject, string> getObjectName,
            Func<TObject, string> getObjectType,
            Func<TObject, string> getCalleeParmRule,
            Func<TObject, JObject> getTableStructure,
            Func<TObject, JObject> getSdtStructure,
            JArray variables,
            Func<string, TObject> findSdtByName,
            IEnumerable<TInRef> incomingReferences,
            Func<TInRef, string> getIncomingRefKey,
            Func<TInRef, TObject> resolveIncomingObject,
            Context360CollectionOptions options = null)
        {
            var effectiveOptions = options ?? new Context360CollectionOptions();
            var result = new Context360CollectionResult();
            int checkInterval = Math.Max(1, effectiveOptions.DeadlineCheckInterval);

            Stopwatch stopwatch = effectiveOptions.ElapsedProvider == null ? Stopwatch.StartNew() : null;
            Func<bool> isOverBudget = () =>
            {
                TimeSpan elapsed = effectiveOptions.ElapsedProvider != null
                    ? effectiveOptions.ElapsedProvider()
                    : stopwatch.Elapsed;
                return elapsed >= effectiveOptions.TimeBudget;
            };

            var seenOutgoingKeys = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            var seenCalled = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            var seenTables = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            var seenSdts = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

            // 2a. Outgoing references
            if (outgoingReferences != null && !isOverBudget())
            {
                try
                {
                    foreach (var reference in outgoingReferences)
                    {
                        if (result.CalledSignatures.Count >= effectiveOptions.MaxCalledSignatures &&
                            result.ReferencedTables.Count >= effectiveOptions.MaxReferencedTables &&
                            result.ReferencedSdts.Count >= effectiveOptions.MaxReferencedSdts)
                        {
                            break;
                        }

                        if (result.OutgoingReferencesScanned >= effectiveOptions.MaxOutgoingReferencesScanned)
                        {
                            break;
                        }

                        result.OutgoingReferencesScanned++;
                        if (result.OutgoingReferencesScanned % checkInterval == 0 && isOverBudget())
                        {
                            result.BudgetExceeded = true;
                            break;
                        }

                        string refKey = null;
                        try { refKey = getOutgoingRefKey != null ? getOutgoingRefKey(reference) : null; } catch { }
                        if (!string.IsNullOrWhiteSpace(refKey) && !seenOutgoingKeys.Add(refKey))
                        {
                            continue;
                        }

                        try
                        {
                            var refObj = resolveOutgoingObject != null ? resolveOutgoingObject(reference) : default(TObject);
                            if (refObj == null) continue;

                            string rName = getObjectName != null ? getObjectName(refObj) : null;
                            if (string.IsNullOrEmpty(rName)) continue;

                            string rType = getObjectType != null ? getObjectType(refObj) : null;

                            if (IsCallableType(rType))
                            {
                                if (result.CalledSignatures.Count >= effectiveOptions.MaxCalledSignatures) continue;

                                if (!string.Equals(rName, targetObjectName, StringComparison.OrdinalIgnoreCase) &&
                                    seenCalled.Add(rName))
                                {
                                    string parmRule = getCalleeParmRule != null ? getCalleeParmRule(refObj) : null;
                                    var cObj = new JObject
                                    {
                                        ["name"] = rName,
                                        ["type"] = rType
                                    };
                                    if (!string.IsNullOrEmpty(parmRule)) cObj["parmRule"] = parmRule;
                                    result.CalledSignatures.Add(cObj);
                                }
                            }
                            else if (string.Equals(rType, "Table", StringComparison.Ordinal) ||
                                     string.Equals(rType, "Transaction", StringComparison.Ordinal))
                            {
                                if (result.ReferencedTables.Count >= effectiveOptions.MaxReferencedTables) continue;

                                if (seenTables.Add(rName))
                                {
                                    var tblStruct = getTableStructure != null ? getTableStructure(refObj) : null;
                                    if (tblStruct != null) result.ReferencedTables.Add(tblStruct);
                                }
                            }
                            else if (string.Equals(rType, "SDT", StringComparison.Ordinal))
                            {
                                if (result.ReferencedSdts.Count >= effectiveOptions.MaxReferencedSdts) continue;

                                if (seenSdts.Add(rName))
                                {
                                    var sdtStruct = getSdtStructure != null ? getSdtStructure(refObj) : null;
                                    if (sdtStruct != null) result.ReferencedSdts.Add(sdtStruct);
                                }
                            }
                        }
                        catch { }
                    }
                }
                catch { }
            }
            else if (outgoingReferences != null)
            {
                result.BudgetExceeded = true;
            }

            // 2b. Scan variables for SDT references that might not be in direct references
            if (variables != null &&
                !result.BudgetExceeded &&
                result.ReferencedSdts.Count < effectiveOptions.MaxReferencedSdts)
            {
                if (isOverBudget())
                {
                    result.BudgetExceeded = true;
                }
                else
                {
                    int variablesScanned = 0;
                    foreach (var v in variables)
                    {
                        if (result.ReferencedSdts.Count >= effectiveOptions.MaxReferencedSdts) break;

                        variablesScanned++;
                        if (variablesScanned % checkInterval == 0 && isOverBudget())
                        {
                            result.BudgetExceeded = true;
                            break;
                        }

                        try
                        {
                            string sdtName = (v as JObject)?["sdt"]?.ToString();
                            if (!string.IsNullOrEmpty(sdtName) && seenSdts.Add(sdtName))
                            {
                                var sdtObj = findSdtByName != null ? findSdtByName(sdtName) : default(TObject);
                                if (sdtObj != null)
                                {
                                    var sdtStruct = getSdtStructure != null ? getSdtStructure(sdtObj) : null;
                                    if (sdtStruct != null) result.ReferencedSdts.Add(sdtStruct);
                                }
                            }
                        }
                        catch { }
                    }
                }
            }

            // 2c. Incoming callers
            if (incomingReferences != null &&
                !result.BudgetExceeded &&
                result.Callers.Count < effectiveOptions.MaxCallers)
            {
                if (isOverBudget())
                {
                    result.BudgetExceeded = true;
                }
                else
                {
                    var seenIncomingKeys = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                    var seenCallerNames = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                    try
                    {
                        foreach (var reference in incomingReferences)
                        {
                            if (result.Callers.Count >= effectiveOptions.MaxCallers) break;
                            if (result.IncomingReferencesScanned >= effectiveOptions.MaxIncomingReferencesScanned) break;

                            result.IncomingReferencesScanned++;
                            if (result.IncomingReferencesScanned % checkInterval == 0 && isOverBudget())
                            {
                                result.BudgetExceeded = true;
                                break;
                            }

                            string refKey = null;
                            try { refKey = getIncomingRefKey != null ? getIncomingRefKey(reference) : null; } catch { }
                            if (!string.IsNullOrWhiteSpace(refKey) && !seenIncomingKeys.Add(refKey))
                            {
                                continue;
                            }

                            try
                            {
                                var sourceObj = resolveIncomingObject != null ? resolveIncomingObject(reference) : default(TObject);
                                if (sourceObj == null) continue;

                                string sourceName = getObjectName != null ? getObjectName(sourceObj) : null;
                                if (!string.IsNullOrEmpty(sourceName) && seenCallerNames.Add(sourceName))
                                {
                                    result.Callers.Add(new JObject
                                    {
                                        ["name"] = sourceName,
                                        ["type"] = getObjectType != null ? getObjectType(sourceObj) : null
                                    });
                                    if (result.Callers.Count >= effectiveOptions.MaxCallers) break;
                                }
                            }
                            catch { }
                        }
                    }
                    catch { }
                }
            }

            return result;
        }

        private static bool IsCallableType(string objectType)
        {
            return string.Equals(objectType, "Procedure", StringComparison.Ordinal) ||
                   string.Equals(objectType, "WebPanel", StringComparison.Ordinal) ||
                   string.Equals(objectType, "DataProvider", StringComparison.Ordinal) ||
                   string.Equals(objectType, "WebComponent", StringComparison.Ordinal);
        }
    }
}
