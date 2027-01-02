using System;
using System.Collections.Generic;
using System.Linq;
using System.Text;
using GxMcp.Worker.Helpers;
using Artech.Architecture.Common.Objects;
using Newtonsoft.Json.Linq;
using GxMcp.Worker.Models;

namespace GxMcp.Worker.Services
{
    public class InjectionService
    {
        private readonly KbService _kbService;
        private readonly ObjectService _objectService;

        public InjectionService(KbService kbService, ObjectService objectService, AnalyzeService analyzeService)
        {
            _kbService = kbService;
            _objectService = objectService;
        }

        public string InjectContext(string targetName, bool recursive = false, string typeFilter = null)
        {
            var sb = new StringBuilder();
            var processed = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            var depsList = new List<DependencyInfo>();

            try
            {
                var kb = _kbService.GetKB();
                if (kb == null) return McpResponse.Err(
                    code: "KbNotOpened",
                    message: "No Knowledge Base is open.",
                    hint: "Open a Knowledge Base before requesting dependency injection.",
                    nextSteps: new JArray(McpResponse.NextStep(
                        tool: "genexus_kb",
                        args: new JObject { ["action"] = "open" },
                        why: "Opens a KB so context injection can proceed.")),
                    retryAfterMs: 2000);

                var obj = _objectService.FindObject(targetName, typeFilter);
                if (obj == null) return McpResponse.Err(
                    code: "ObjectNotFound",
                    message: "Object not found.",
                    hint: "The requested object is not available in the active Knowledge Base.",
                    nextSteps: new JArray(McpResponse.NextStep(
                        tool: "genexus_list_objects",
                        args: new JObject(),
                        why: "Lists available objects so you can confirm the correct name.")),
                    target: targetName);

                sb.AppendLine($"# Context for {obj.TypeDescriptor.Name} {obj.Name}");
                sb.AppendLine();

                // Self signature / Structure
                try {
                    var sigResult = _objectService.GetParametersInternal(obj);
                    if (!string.IsNullOrEmpty(sigResult.parmRule))
                    {
                        sb.AppendLine("## Signature");
                        sb.AppendLine("```");
                        sb.AppendLine(sigResult.parmRule);
                        sb.AppendLine("```");
                        sb.AppendLine();
                    }

                    // Elite: If target is BC, inject its structure too
                    if (obj.TypeDescriptor.Name == "Transaction") {
                        try {
                            dynamic trn = obj;
                            if (trn.IsBusinessComponent) {
                                string bcStruct = StructureParser.SerializeToText(obj);
                                if (!string.IsNullOrEmpty(bcStruct)) {
                                    sb.AppendLine("## Business Component Structure");
                                    sb.AppendLine("```");
                                    sb.AppendLine(bcStruct);
                                    sb.AppendLine("```");
                                    sb.AppendLine();
                                }
                            }
                        } catch {}
                    }
                } catch (Exception sigEx) {
                    Logger.Error("InjectContext sig/bc error: " + sigEx.Message);
                }

                // Collect dependencies
                var index = _objectService.GetLoadedIndexOrNull();
                var seenRefKeys = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                CollectDependencies(obj, kb, index, processed, seenRefKeys, depsList, recursive ? 2 : 1);

                Logger.Info($"InjectContext: {targetName} -> {depsList.Count} deps injected (recursive={recursive})");

                if (depsList.Count > 0)
                {
                    sb.AppendLine("## Dependencies");
                    foreach (var dep in depsList)
                    {
                        sb.AppendLine($"### {dep.Type}: {dep.Name}");
                        sb.AppendLine("```");
                        sb.AppendLine(dep.Content);
                        sb.AppendLine("```");
                        sb.AppendLine();
                    }
                }

                return sb.ToString();
            }
            catch (Exception ex)
            {
                Logger.Error("InjectContext fatal: " + ex.Message);
                sb.AppendLine($"> Fatal Error: {ex.Message}");
                return sb.Length > 0 ? sb.ToString() : McpResponse.Err(
                    code: "InjectContextFailed",
                    message: ex.Message,
                    hint: "Check that the KB is open and the object is accessible.",
                    target: targetName);
            }
        }

        internal sealed class DependencyEdgeCandidate<TKey>
        {
            public TKey RawKey { get; set; }
            public ResolvedReferenceEdge Edge { get; set; }
        }

        internal static bool IsUsefulDependencyType(string type)
        {
            return string.Equals(type, "SDT", StringComparison.OrdinalIgnoreCase)
                || string.Equals(type, "Procedure", StringComparison.OrdinalIgnoreCase)
                || string.Equals(type, "Transaction", StringComparison.OrdinalIgnoreCase)
                || string.Equals(type, "DataProvider", StringComparison.OrdinalIgnoreCase);
        }

        internal static IEnumerable<DependencyEdgeCandidate<TKey>> EnumerateUsefulDependencyEdges<TKey>(
            IEnumerable<TKey> targetKeys,
            Func<TKey, string, ResolvedReferenceEdge> resolveMetadata,
            ISet<string> processed,
            ISet<string> seenRefKeys)
        {
            if (targetKeys == null || resolveMetadata == null) yield break;

            foreach (var rawKey in targetKeys)
            {
                ResolvedReferenceEdge edge = null;
                try
                {
                    if (rawKey == null) continue;
                    string refKey = ReferenceEdgeResolver.SafeKeyText(rawKey);
                    if (!string.IsNullOrEmpty(refKey) && seenRefKeys != null && seenRefKeys.Contains(refKey))
                        continue;

                    edge = resolveMetadata(rawKey, refKey);
                    // Marked only once the entity resolved: the resolvers turn a failed SDK lookup into null, so
                    // an unresolved key is retried by the next reference instead of dropping the dependency.
                    if (edge != null && !string.IsNullOrEmpty(refKey)) seenRefKeys?.Add(refKey);
                }
                catch
                {
                    continue;
                }

                if (edge == null || string.IsNullOrEmpty(edge.Name)) continue;

                string tName = edge.Name;
                string type = edge.Type ?? string.Empty;

                // Only include SDTs, Procedures, Transactions, DataProviders
                if (!IsUsefulDependencyType(type)) continue;

                // Skip if already processed
                if (processed != null && !processed.Add(tName)) continue;

                yield return new DependencyEdgeCandidate<TKey>
                {
                    RawKey = rawKey,
                    Edge = edge
                };
            }
        }

        private void CollectDependencies(
            KBObject obj,
            dynamic kb,
            SearchIndex index,
            HashSet<string> processed,
            HashSet<string> seenRefKeys,
            List<DependencyInfo> depsList,
            int depth)
        {
            if (depth <= 0) return;
            if (depsList.Count >= 20) return; // Limit to avoid token bloom

            var rawReferences = obj.GetReferences();
            if (rawReferences == null) return;

            foreach (var candidate in EnumerateUsefulDependencyEdges(
                ReferenceEdgeResolver.SelectTargetKeys(rawReferences, r => (object)r?.To),
                (rawKey, keyText) => ReferenceEdgeResolver.ResolveMetadata(index, kb, rawKey, keyText),
                processed,
                seenRefKeys))
            {
                try
                {
                    var edge = candidate.Edge;
                    string tName = edge.Name;
                    string type = edge.Type ?? string.Empty;
                    string content = null;
                    string displayType = type;

                    KBObject target = edge.SdkObject;
                    KBObject EnsureTarget()
                    {
                        if (target == null && kb != null && candidate.RawKey != null)
                        {
                            try { target = kb.DesignModel.Objects.Get((dynamic)candidate.RawKey) as KBObject; }
                            catch { }
                        }
                        return target;
                    }

                    if (string.Equals(type, "SDT", StringComparison.OrdinalIgnoreCase))
                    {
                        content = GetSDTContent(EnsureTarget, tName, index, edge.IndexEntry);
                    }
                    else if (string.Equals(type, "Transaction", StringComparison.OrdinalIgnoreCase))
                    {
                        var hydrated = EnsureTarget();
                        if (hydrated != null)
                        {
                            // Check if it's a Business Component
                            try
                            {
                                if (hydrated is global::Artech.Genexus.Common.Objects.Transaction trnObj && trnObj.IsBusinessComponent)
                                {
                                    displayType = "BusinessComponent";
                                    content = StructureParser.SerializeToText(hydrated);
                                }
                            }
                            catch { }

                            // If not BC or structure extraction failed, just get parm
                            if (string.IsNullOrEmpty(content))
                                content = GetSignatureContent(hydrated);
                        }
                    }
                    else
                    {
                        // Procedure / DataProvider: Smart Pruning based on Complexity
                        var entry = edge.IndexEntry;
                        if (entry == null && index != null)
                        {
                            string key = $"{type}:{tName}";
                            index.Objects.TryGetValue(key, out entry);
                        }
                        bool isSmall = entry != null && entry.Complexity > 0 && entry.Complexity < 100;

                        if (isSmall)
                        {
                            // Inject Full Source for small utilities
                            string sourceJson = _objectService.ReadObjectSource(tName, "Source", null, null, "mcp");
                            var sObj = JObject.Parse(sourceJson);
                            content = sObj["source"]?.ToString();
                            displayType = $"{type} (Full Source)";
                        }

                        // Fallback to signature if full source extraction failed or if it's large
                        if (string.IsNullOrEmpty(content))
                        {
                            var hydrated = EnsureTarget();
                            if (hydrated != null)
                                content = GetSignatureContent(hydrated);
                        }
                    }

                    if (!string.IsNullOrEmpty(content))
                    {
                        depsList.Add(new DependencyInfo { Name = tName, Type = displayType, Content = content });

                        // Recurse if needed
                        if (depth > 1)
                        {
                            var hydrated = EnsureTarget();
                            if (hydrated != null)
                            {
                                CollectDependencies(hydrated, kb, index, processed, seenRefKeys, depsList, depth - 1);
                            }
                        }
                    }
                }
                catch { }

                if (depsList.Count >= 20) break;
            }
        }

        private string GetSDTContent(Func<KBObject> ensureTarget, string tName, SearchIndex index, SearchIndex.IndexEntry cachedEntry)
        {
            string content = null;
            // Use the index cache snippet if available
            if (cachedEntry != null && !string.IsNullOrEmpty(cachedEntry.SourceSnippet))
            {
                return cachedEntry.SourceSnippet;
            }

            if (cachedEntry == null && index != null)
            {
                string key = string.Format("SDT:{0}", tName);
                if (index.Objects.TryGetValue(key, out var entry) && !string.IsNullOrEmpty(entry.SourceSnippet))
                {
                    return entry.SourceSnippet;
                }
            }

            // Fallback 1: StructureParser
            try
            {
                var target = ensureTarget?.Invoke();
                if (target != null)
                    content = StructureParser.SerializeToText(target);
            }
            catch { }

            // Fallback 2: SDTService
            if (string.IsNullOrEmpty(content))
            {
                try
                {
                    var sdtSvc = new SDTService(_objectService);
                    string sdtJson = sdtSvc.GetSDTStructure(tName);
                    if (!string.IsNullOrEmpty(sdtJson) && !sdtJson.StartsWith("{\"error\""))
                        content = sdtJson;
                }
                catch { }
            }

            return content ?? $"SDT {tName} (structure unavailable)";
        }

        private string GetSignatureContent(KBObject target)
        {
            try {
                var pResult = _objectService.GetParametersInternal(target);
                if (!string.IsNullOrEmpty(pResult.parmRule))
                {
                    var paramSb = new StringBuilder();
                    paramSb.AppendLine(pResult.parmRule);
                    foreach (var p in pResult.parameters)
                        paramSb.AppendLine($"  {p.Accessor} {p.Name} : {p.Type}");
                    return paramSb.ToString().TrimEnd();
                }
            } catch { }
            return null;
        }

        private class DependencyInfo
        {
            public string Name { get; set; }
            public string Type { get; set; }
            public string Content { get; set; }
        }
    }
}
