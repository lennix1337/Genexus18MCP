using System;
using System.Collections;
using System.Collections.Generic;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Reflection;
using System.Xml;
using System.Xml.Linq;
using GxMcp.Worker.Helpers;
using Artech.Architecture.Common.Objects;
using Artech.Architecture.Common.Descriptors;
using Artech.Architecture.Common.Services;
using GxMcp.Worker.Models;
using Newtonsoft.Json.Linq;

namespace GxMcp.Worker.Services
{
    /// <summary>
    /// genexus_transfer — real XPZ export / import over the SDK's
    /// <c>IKnowledgeManagerService</c> (P0 #1). Unlike genexus_io / genexus_kb_import
    /// (filesystem part-file copies that don't resolve dependencies), this is the IDE
    /// Export/Import code path: dependency-aware, identity-mapped.
    ///
    /// Actions:
    ///   • export  — targets[] + outputFile → dependency-aware .xpz. Read of KB, writes a file.
    ///   • inspect — explore an .xpz (ExploreExport) without importing. Read-only.
    ///   • import  — apply an .xpz into the active KB. DESTRUCTIVE; dryRun defaults true
    ///               (dryRun=true is an inspect); dryRun=false requires confirm=true.
    ///
    /// <c>IKnowledgeManagerService</c> implements <c>IGxService</c> → resolved via the
    /// generic <see cref="SdkServiceResolver"/>. Missing service → clean <c>*Unavailable</c>.
    /// </summary>
    public class TransferService
    {
        private readonly KbService _kb;
        private readonly ObjectService _objects;
        private readonly IndexCacheService _indexCache;
        private readonly WriteService _writeService;

        public TransferService(KbService kb, ObjectService objects, IndexCacheService indexCache = null,
            WriteService writeService = null)
        {
            _kb = kb;
            _objects = objects;
            _indexCache = indexCache;
            _writeService = writeService;
        }

        public string Run(JObject args)
        {
            string action = (args?["action"]?.ToString() ?? "").Trim().ToLowerInvariant();
            if (action != "export" && action != "import" && action != "inspect")
                return McpResponse.Err(
                    code: "BadAction",
                    message: "Unknown action '" + action + "'. Expected export, inspect, or import.",
                    hint: "genexus_transfer action=export|inspect|import.");

            if (!KbModelGuard.TryGetDesignModel(_kb, out var model, out var kbErr))
                return kbErr;

            var svc = SdkServiceResolver.Resolve<IKnowledgeManagerService>();
            if (svc == null)
                return McpResponse.Err(
                    code: "KnowledgeManagerServiceUnavailable",
                    message: "The GeneXus SDK's IKnowledgeManagerService is not registered in this worker session.",
                    hint: "Restart the worker (genexus_worker_reload mode=hard) and retry.");

            try
            {
                if (action == "export") return Export(svc, model, args);
                if (action == "inspect") return Inspect(svc, model, args, isDryRunImport: false);
                return Import(svc, model, args);
            }
            catch (Exception ex)
            {
                return McpResponse.Err(code: "TransferFailed", message: ex.Message, hint: "Check the worker log for the full stack trace.");
            }
        }

        internal static string DescribeMissingExportDirectory(string outputFile)
        {
            string dir;
            try { dir = System.IO.Path.GetDirectoryName(System.IO.Path.GetFullPath(outputFile)); }
            catch (Exception) { return null; }
            if (string.IsNullOrEmpty(dir) || System.IO.Directory.Exists(dir)) return null;
            return "Output directory does not exist or is not accessible: " + dir;
        }

        private string Export(IKnowledgeManagerService svc, KBModel model, JObject args)
        {
            string outputFile = args?["outputFile"]?.ToString();
            if (string.IsNullOrWhiteSpace(outputFile))
                return McpResponse.Err(code: "BadArgs", message: "action=export requires outputFile.", hint: "Pass outputFile=<absolute .xpz path>.");

            var outputDirError = DescribeMissingExportDirectory(outputFile);
            if (outputDirError != null)
                return McpResponse.Err(code: "OutputDirectoryNotFound", message: outputDirError, hint: "Create the directory, check the worker account can access it, or pass an outputFile inside an existing one.");

            var targets = args?["targets"] as JArray;
            if (targets == null || targets.Count == 0)
                return McpResponse.Err(code: "BadArgs", message: "action=export requires targets[] (object names).", hint: "Pass targets=[\"ObjName1\",\"ObjName2\"].");

            string typeFilter = args?["type"]?.ToString();
            bool includeDependencies = args?["includeDependencies"]?.ToObject<bool?>()
                                    ?? args?["withDependencies"]?.ToObject<bool?>()
                                    ?? false;

            var objs = new List<KBObject>();
            var missing = new JArray();
            var lookupErrors = new JArray();
            foreach (var t in targets)
            {
                string name = t?.ToString();
                if (string.IsNullOrWhiteSpace(name)) continue;
                KBObject o = null;
                try { o = _objects?.FindObject(name, typeFilter); }
                catch (Exception ex) { lookupErrors.Add(new JObject { ["name"] = name, ["error"] = ex.Message }); continue; }
                if (o == null) missing.Add(name); else objs.Add(o);
            }

            if (objs.Count == 0)
                return McpResponse.Err(
                    code: "ObjectsNotFound",
                    message: "None of the requested objects were found.",
                    hint: "Check the names (genexus_query).",
                    target: string.Join(",", missing),
                    errorExtra: lookupErrors.Count > 0 ? new JObject { ["lookupErrors"] = lookupErrors } : null);

            int seedCount = objs.Count;
            var resolvedDependencies = new List<string>();

            if (includeDependencies && _indexCache != null)
            {
                var index = _indexCache.GetIndex();
                if (index != null && index.Objects != null)
                {
                    var visitedGuids = new HashSet<Guid>(objs.Select(o => o.Guid));
                    var visitedNames = new HashSet<string>(objs.Select(o => o.Name), StringComparer.OrdinalIgnoreCase);
                    var queue = new Queue<KBObject>(objs);

                    while (queue.Count > 0)
                    {
                        var current = queue.Dequeue();
                        string typeName = current.TypeDescriptor?.Name ?? "Object";
                        string storageKey = typeName + ":" + current.Name;

                        SearchIndex.IndexEntry entry = null;
                        if (!index.Objects.TryGetValue(storageKey, out entry))
                        {
                            entry = index.FindByName(current.Name).FirstOrDefault();
                        }

                        if (entry != null)
                        {
                            var depNames = new List<string>();
                            if (entry.Calls != null) depNames.AddRange(entry.Calls);
                            if (entry.Tables != null) depNames.AddRange(entry.Tables);

                            foreach (var depName in depNames)
                            {
                                if (string.IsNullOrWhiteSpace(depName) || visitedNames.Contains(depName)) continue;
                                visitedNames.Add(depName);

                                KBObject depObj = null;
                                try { depObj = _objects?.FindObject(depName); } catch { }
                                if (depObj != null && !visitedGuids.Contains(depObj.Guid))
                                {
                                    visitedGuids.Add(depObj.Guid);
                                    objs.Add(depObj);
                                    resolvedDependencies.Add(depObj.Name);
                                    queue.Enqueue(depObj);
                                }
                            }
                        }
                    }
                }
            }

            var options = SilentExportOptions();
            bool ok = svc.Export(model, objs, outputFile, options);

            return McpResponse.Ok(
                code: ok ? "TransferExported" : "TransferExportDeclined",
                result: new JObject
                {
                    ["success"] = ok,
                    ["outputFile"] = outputFile,
                    ["exportedCount"] = objs.Count,
                    ["seedCount"] = seedCount,
                    ["includeDependencies"] = includeDependencies,
                    ["dependenciesAdded"] = resolvedDependencies.Count,
                    ["resolvedDependencies"] = new JArray(resolvedDependencies),
                    ["notFound"] = missing,
                    ["lookupErrors"] = lookupErrors,
                    ["dependencyAware"] = true,
                    ["source"] = "sdk:IKnowledgeManagerService.Export"
                });
        }

        private string Inspect(IKnowledgeManagerService svc, KBModel model, JObject args, bool isDryRunImport)
        {
            string file = args?["file"]?.ToString() ?? args?["inputPath"]?.ToString();
            if (string.IsNullOrWhiteSpace(file))
                return McpResponse.Err(code: "BadArgs", message: "action=inspect requires file.", hint: "Pass file=<absolute .xpz path>.");
            if (!System.IO.File.Exists(file))
                return McpResponse.Err(code: "FileNotFound", message: "XPZ file not found: " + file, hint: "Pass an absolute path to an existing .xpz.");

            var opts = new ExploreExportOptions();
            svc.ExploreExport(file, model, opts, out var objects, out var actions, out var idMap);

            var items = new JArray();
            bool identityMissing = false;
            var exportItems = AsEnumerable(objects).ToList();
            foreach (var o in exportItems)
            {
                var descriptor = DescribeExportItem(o);
                identityMissing |= !(descriptor["identityAvailable"]?.Value<bool>() ?? false);
                items.Add(descriptor);
            }

            if (exportItems.Count > 0 && identityMissing)
                return McpResponse.Err(
                    code: "TransferImportPreviewUnavailable",
                    message: "The SDK exposed XPZ entries but did not expose a stable object identity; no import was attempted.",
                    hint: "Use an XPZ produced by the GeneXus Export path supported by this Worker and retry inspect first.");

            var result = new JObject
            {
                ["file"] = file,
                ["objectCount"] = exportItems.Count,
                ["actionCount"] = Math.Max(Count(actions), exportItems.Count),
                ["packageActionCount"] = Count(actions),
                ["objects"] = items,
                ["wouldImport"] = isDryRunImport,
                ["source"] = "sdk:IKnowledgeManagerService.ExploreExport"
            };
            if (isDryRunImport) AddImportPreviewGuidance(result, args);
            AddEmptyListingWarning(result, exportItems.Count, file);

            return McpResponse.Ok(
                code: isDryRunImport ? "TransferImportPreview" : "TransferInspected",
                result: result);
        }

        /// <summary>
        /// The SDK listed no objects, but the package XML carries some (issue #1146: a 2-object XPZ
        /// previewed as objectCount 0 with wouldImport true). Say so instead of promising an import.
        /// </summary>
        internal static void AddEmptyListingWarning(JObject result, int sdkObjectCount, string file)
        {
            if (sdkObjectCount > 0) return;
            int packageObjects;
            bool incomplete;
            try { packageObjects = CountPackageObjects(file, out incomplete); }
            catch (Exception ex) when (ex is InvalidDataException || ex is IOException) { return; }
            if (packageObjects == 0 && !incomplete) return;
            result["packageObjectCount"] = packageObjects;
            result["wouldImport"] = false;
            // No readable XML entry yields a count of 0: say the count is undetermined rather than "at least 0".
            string found = packageObjects == 0
                ? "an undetermined number of Object elements (no XML entry could be read)"
                : (incomplete ? "at least " : "") + packageObjects + " Object element(s)" + (incomplete ? " (some XML entries could not be read, so the count may be incomplete)" : "");
            result["warning"] = "The SDK listed 0 objects, but the package XML holds " + found
                + ". The SDK listing is empty, so this preview does not confirm that an import would bring them in. Check that the KB has the types and patterns they need (for example WorkWithPlus for a PatternInstance).";
        }

        internal static int CountPackageObjects(string file, out bool incomplete)
        {
            int count = 0;
            incomplete = false;
            using (var archive = ZipFile.OpenRead(file))
            {
                foreach (var entry in archive.Entries.Where(e => e.FullName.EndsWith(".xml", StringComparison.OrdinalIgnoreCase)))
                {
                    if (entry.Length > 8L * 1024 * 1024) { incomplete = true; continue; }
                    try
                    {
                        using (var stream = entry.Open())
                        using (var reader = XmlReader.Create(stream, new XmlReaderSettings { DtdProcessing = DtdProcessing.Prohibit, XmlResolver = null }))
                        {
                            var document = XDocument.Load(reader);
                            count += document.Descendants().Count(e => string.Equals(e.Name.LocalName, "Object", StringComparison.OrdinalIgnoreCase)
                                && e.Parent != null && string.Equals(e.Parent.Name.LocalName, "Objects", StringComparison.OrdinalIgnoreCase));
                        }
                    }
                    catch (Exception ex) when (ex is XmlException || ex is InvalidDataException || ex is IOException) { incomplete = true; }
                }
            }
            return count;
        }

        /// <summary>
        /// An import that ran as a preview (dryRun omitted or true) changed nothing. Say so,
        /// and say how to really import; confirm=true alone does NOT import.
        /// </summary>
        internal static void AddImportPreviewGuidance(JObject result, JObject args)
        {
            bool confirm = args?["confirm"]?.ToObject<bool?>() ?? false;
            bool dryRunExplicit = args?["dryRun"]?.Type == JTokenType.Boolean;
            result["previewOnly"] = true;
            result["imported"] = false;
            result["nextAction"] = new JObject
            {
                ["tool"] = "genexus_transfer",
                ["args"] = new JObject { ["action"] = "import", ["file"] = args?["file"] ?? args?["inputPath"], ["dryRun"] = false, ["confirm"] = true }
            };
            if (confirm && !dryRunExplicit)
                result["warning"] = "confirm=true alone does NOT import: dryRun defaults to true, so this call was a preview and NOTHING was imported into the KB.";
            result["hint"] = "Preview only; nothing was imported. To apply, re-issue action=import with dryRun=false and confirm=true.";
        }

        internal static JObject DescribeExportItem(object raw)
        {
            var native = raw as KBObject;
            string name = native?.Name ?? ReadExportProperty(raw, "Name", "ObjectName", "QualifiedName");
            string type = native?.TypeDescriptor?.Name ?? ReadExportProperty(raw, "TypeName", "ObjectType", "Type");
            string qualifiedName = ReadExportProperty(raw, "QualifiedName", "FullName");
            string displayName = ReadExportProperty(raw, "DisplayName", "Caption");
            string guid = native != null ? native.Guid.ToString("D") : ReadExportProperty(raw, "Guid", "ObjectGuid", "Id");
            string baseOperation = ReadExportProperty(raw, "BaseOperation", "Operation");
            string status = ReadExportProperty(raw, "Status", "State");
            string typeDescriptor = native?.TypeDescriptor?.Name;
            bool identityAvailable = !string.IsNullOrWhiteSpace(name) || !string.IsNullOrWhiteSpace(guid);
            return new JObject
            {
                ["name"] = name,
                ["type"] = type,
                ["qualifiedName"] = qualifiedName,
                ["displayName"] = displayName,
                ["guid"] = guid,
                ["baseOperation"] = baseOperation,
                ["status"] = status,
                ["typeDescriptor"] = typeDescriptor,
                ["identityAvailable"] = identityAvailable,
                ["sdkItemType"] = raw?.GetType().FullName
            };
        }

        private static string ReadExportProperty(object raw, params string[] names)
        {
            if (raw == null) return null;
            foreach (string name in names)
            {
                try
                {
                    var property = raw.GetType().GetProperty(name, BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic);
                    var value = property?.GetValue(raw, null);
                    if (value is KBObject obj) return obj.Name;
                    string text = value?.ToString();
                    if (!string.IsNullOrWhiteSpace(text) && !string.Equals(text, raw.GetType().Name, StringComparison.Ordinal))
                        return text;
                }
                catch { }
            }
            return null;
        }

        private string Import(IKnowledgeManagerService svc, KBModel model, JObject args)
        {
            string file = args?["file"]?.ToString() ?? args?["inputPath"]?.ToString();
            if (string.IsNullOrWhiteSpace(file))
                return McpResponse.Err(code: "BadArgs", message: "action=import requires file.", hint: "Pass file=<absolute .xpz path>.");
            if (!System.IO.File.Exists(file))
                return McpResponse.Err(code: "FileNotFound", message: "XPZ file not found: " + file, hint: "Pass an absolute path to an existing .xpz.");

            // dryRun defaults TRUE — an import mutates the KB. dryRun=true previews via ExploreExport.
            bool dryRun = args?["dryRun"]?.ToObject<bool?>() ?? true;
            if (dryRun) return Inspect(svc, model, args, isDryRunImport: true);

            bool confirm = args?["confirm"]?.ToObject<bool?>() ?? false;
            if (!confirm)
                return McpResponse.Err(
                    code: "ConfirmRequired",
                    message: "action=import with dryRun=false requires confirm=true (it mutates the KB).",
                    hint: "Preview first with dryRun=true, then pass confirm=true to apply.");

            ImportOptions options;
            try
            {
                options = SilentImportOptions(args);
            }
            catch (Exception ex)
            {
                return McpResponse.Err(
                    code: "InvalidTransferOptions",
                    message: "The requested XPZ import options could not be applied; no import was attempted. " + ex.Message,
                    hint: "Use the supported conflict/theme option values or omit them to use the safe defaults.");
            }
            using (var diagnostics = TransferDiagnostics.ForSdk())
            {
            ImportFidelityPlan fidelityPlan;
            try
            {
                fidelityPlan = CaptureImportFidelity(file);
            }
            catch (Exception ex)
            {
                return BuildImportFidelityFailure(ex.Message, ImportDiagnostics(diagnostics, imported: false));
            }

            bool ok;
            try { ok = svc.ImportFile(file, model, options); }
            catch (Exception ex)
            {
                diagnostics.Record("Error", ex.Message, ex.GetType().Name);
                return McpResponse.Err(code: "TransferImportFailed", message: "The SDK import threw an exception.",
                    hint: "Inspect SDK diagnostics and persisted objects before retrying; preview is not proof of import.",
                    extra: ImportDiagnostics(diagnostics, imported: null));
            }

            if (!ok)
            {
                return ImportDeclined(file, diagnostics, FindUnresolvedPackageImageReferences(file));
            }

            var fidelity = VerifyImportedWebForms(fidelityPlan);
            if (!fidelity.Verified)
            {
                return McpResponse.Err(
                    code: "TransferImportFidelityFailed",
                    message: "The XPZ import completed, but one or more WebForm parts did not survive the SDK import unchanged.",
                    hint: "The affected existing objects were restored when possible; inspect the fidelity block before retrying.",
                    extra: new JObject
                    {
                        ["imported"] = true,
                        ["file"] = file,
                        ["sdkDiagnostics"] = diagnostics.Messages,
                        ["fidelityVerified"] = false,
                        ["fidelity"] = fidelity.Result
                    });
            }

            return McpResponse.Ok(
                code: "TransferImported",
                result: new JObject
                {
                    ["success"] = true,
                    ["file"] = file,
                    ["source"] = "sdk:IKnowledgeManagerService.ImportFile",
                    ["sdkDiagnostics"] = diagnostics.Messages,
                    ["fidelityVerified"] = true,
                    ["fidelity"] = fidelity.Result
                });
            }
        }

        internal static string BuildImportFidelityFailure(string reason, JObject diagnostics)
        {
            var failure = (JObject)diagnostics.DeepClone();
            failure["imported"] = false;
            failure["persistedState"] = "unchanged";
            return McpResponse.Err(
                code: "TransferImportVerificationUnavailable",
                message: "The XPZ could not be inspected for WebForm preservation; ImportFile was not called. " + reason,
                hint: "Inspect the XPZ metadata and correct the reported problem before retrying.",
                extra: failure);
        }

        internal static string ImportDeclined(string file, TransferDiagnostics diagnostics, IReadOnlyList<string> unresolvedImageReferences = null)
        {
            var extra = new JObject
            {
                ["success"] = false,
                ["file"] = file,
                ["source"] = "sdk:IKnowledgeManagerService.ImportFile",
                ["imported"] = false,
                ["sdkDiagnostics"] = diagnostics.Messages,
                ["diagnosticsAvailable"] = diagnostics.Available,
                ["diagnosticsTruncated"] = diagnostics.Truncated,
                ["fidelityVerified"] = false,
                ["fidelity"] = new JObject { ["objectsChecked"] = 0 }
            };
            string hint = "Inspect sdkDiagnostics; an empty list means the SDK supplied no output diagnostic. Verify persisted objects before retrying.";
            if (unresolvedImageReferences != null && unresolvedImageReferences.Count > 0)
            {
                var names = new JArray();
                foreach (string name in unresolvedImageReferences) names.Add(name);
                extra["unresolvedImageReferences"] = names;
                hint = "The package refers, through gx-image(), to Image objects that are neither in the package nor in the Knowledge Base ("
                    + string.Join(", ", unresolvedImageReferences) + "; see unresolvedImageReferences). The SDK refuses a style source with an unresolved "
                    + "reference and does not always say so: import or create those Image objects first, then repeat the import. " + hint;
            }
            return McpResponse.Err(
                    code: "TransferImportDeclined",
                    message: "GeneXus ImportFile returned false; import was not confirmed.",
                    hint: hint,
                    extra: extra);
        }

        // After a declined import: name the gx-image() references of the package's style sources (Design Systems and Themes)
        // that point at no Image object, neither one the package carries nor one the Knowledge Base has. Best effort; it
        // never changes the answer's outcome.
        private IReadOnlyList<string> FindUnresolvedPackageImageReferences(string file)
        {
            try
            {
                return FindUnresolvedPackageImageReferences(file, type =>
                {
                    try { return KBObjectDescriptor.Get(type)?.Name; }
                    catch { return null; }
                }, name =>
                {
                    if (_objects == null) return (bool?)null;
                    try { return _objects.FindObject(name, "Image") != null; }
                    catch { return (bool?)null; }
                });
            }
            catch (Exception ex)
            {
                Logger.Debug("[TRANSFER] unresolved image references not computed: " + ex.Message);
                return new string[0];
            }
        }

        // Only the objects that hold a style source are read for gx-image(): the text of a Procedure or a WebPanel that happens
        // to contain the same words is not a reference that stops a Design System from being imported.
        private static bool HoldsStyleSource(string typeName) =>
            string.Equals(typeName, "DesignSystem", StringComparison.OrdinalIgnoreCase)
            || string.Equals(typeName, "Theme", StringComparison.OrdinalIgnoreCase);

        internal const int MaxPackageEntriesScannedForImages = 2048;

        // A reference may be module-qualified ("Module.Logo") while the package lists the image by its own name: when the
        // exact name is not there, the part after the last dot is tried. Lenient on purpose - a name listed as missing must
        // really be missing.
        private static bool CarriedByPackage(ICollection<string> inPackage, string reference)
        {
            if (inPackage.Contains(reference)) return true;
            int dot = reference.LastIndexOf('.');
            return dot >= 0 && inPackage.Contains(reference.Substring(dot + 1));
        }

        internal static IReadOnlyList<string> FindUnresolvedPackageImageReferences(string file, Func<Guid, string> typeNameOf, Func<string, bool?> existsInKb)
        {
            var referenced = new List<string>();
            var inPackage = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            int xmlEntries = 0;
            using (var archive = ZipFile.OpenRead(file))
            foreach (var entry in archive.Entries.Where(e => e.FullName.EndsWith(".xml", StringComparison.OrdinalIgnoreCase)))
            {
                if (++xmlEntries > MaxPackageEntriesScannedForImages) break;
                using (var stream = entry.Open())
                using (var reader = XmlReader.Create(stream, new XmlReaderSettings { DtdProcessing = DtdProcessing.Prohibit, XmlResolver = null, MaxCharactersFromEntities = 0 }))
                {
                    reader.MoveToContent();
                    if (reader.NodeType != XmlNodeType.Element || !string.Equals(reader.LocalName, "ExportFile", StringComparison.OrdinalIgnoreCase)) continue;
                    int containers = 0;
                    // One object at a time, as the fidelity capture does: a single Theme in a package can exceed 20 MB.
                    foreach (var obj in ReadExportObjects(reader, () => ++containers))
                    {
                        string name = (string)obj.Attribute("name");
                        string typeName = Guid.TryParse((string)obj.Attribute("type"), out var type) ? typeNameOf(type) : null;
                        if (string.Equals(typeName, "Image", StringComparison.OrdinalIgnoreCase))
                        {
                            if (!string.IsNullOrWhiteSpace(name)) inPackage.Add(name.Trim());
                            continue;
                        }
                        if (!HoldsStyleSource(typeName)) continue;
                        // Text nodes one by one (CDATA included): the concatenated Value of a large object would double its memory.
                        foreach (XText node in obj.DescendantNodes().OfType<XText>())
                        {
                            string text = node.Value;
                            if (text == null || text.IndexOf("gx-image", StringComparison.OrdinalIgnoreCase) < 0) continue;
                            foreach (string image in DesignSystemSourceParser.ExtractImageNames(text))
                                if (!referenced.Contains(image, StringComparer.OrdinalIgnoreCase)) referenced.Add(image);
                        }
                    }
                }
            }

            var unresolved = new List<string>();
            foreach (string image in referenced)
            {
                if (CarriedByPackage(inPackage, image)) continue;
                bool? exists;
                try { exists = existsInKb(image); }
                catch { exists = null; }
                if (exists == false) unresolved.Add(image);
            }
            return unresolved;
        }

        private static JObject ImportDiagnostics(TransferDiagnostics diagnostics, bool? imported)
        {
            return new JObject { ["imported"] = imported, ["success"] = false,
                ["sdkDiagnostics"] = diagnostics.Messages, ["diagnosticsAvailable"] = diagnostics.Available,
                ["diagnosticsTruncated"] = diagnostics.Truncated };
        }

        private ImportFidelityPlan CaptureImportFidelity(string file)
        {
            return CaptureImportFidelity(file, type =>
            {
                var descriptor = KBObjectDescriptor.Get(type);
                return descriptor == null ? null
                    : Tuple.Create(descriptor.Name, descriptor.Parts != null && descriptor.Parts.Contains(WebFormPartId));
            }, (name, type) =>
            {
                var existing = _objects?.FindObjectFresh(name, type);
                return existing == null ? null : Tuple.Create(WebFormXmlHelper.ReadEditableXml(existing));
            });
        }

        internal static ImportFidelityPlan CaptureImportFidelity(string file, Func<Guid, Tuple<string, bool>> resolve,
            Func<string, string, Tuple<string>> readExisting)
        {
            var plan = new ImportFidelityPlan();
            foreach (var item in ReadRawImportWebForms(file, resolve))
            {
                var existing = readExisting(item.Name, item.TypeFilter);
                item.BeforeXml = existing?.Item1;
                item.ExistingBefore = existing != null;
                plan.Items.Add(item);
            }
            return plan;
        }

        private static readonly Guid WebFormPartId = new Guid("d24a58ad-57ba-41b7-9e6e-eaca3543c778");

        private static List<ImportWebFormSnapshot> ReadRawImportWebForms(string file, Func<Guid, Tuple<string, bool>> resolve)
        {
            var forms = new List<ImportWebFormSnapshot>();
            var identities = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            var formIdentities = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            int xmlEntries = 0;
            using (var archive = ZipFile.OpenRead(file))
            foreach (var entry in archive.Entries.Where(e => e.FullName.EndsWith(".xml", StringComparison.OrdinalIgnoreCase)))
            {
                if (++xmlEntries > 2048)
                    throw new InvalidDataException("The XPZ contains too many XML entries for safe fidelity inspection.");
                // Objects are read one at a time: a single Theme in Startup/Web/DefaultStyle.xpz exceeds 20 MB.
                using (var stream = entry.Open())
                using (var reader = XmlReader.Create(stream, new XmlReaderSettings { DtdProcessing = DtdProcessing.Prohibit, XmlResolver = null, MaxCharactersFromEntities = 0 }))
                {
                    reader.MoveToContent();
                    if (reader.NodeType != XmlNodeType.Element || !string.Equals(reader.LocalName, "ExportFile", StringComparison.OrdinalIgnoreCase))
                        throw new InvalidDataException("The XPZ contains an unrecognized XML document.");
                    // An XPZ with only delete actions (GAM_Lib_Delete.xpz) has no object list.
                    int containers = 0;
                    foreach (var obj in ReadExportObjects(reader, () => ++containers))
                    {
                        ImportWebFormSnapshot form = ReadRawImportWebForm(obj, resolve, identities);
                        if (form == null) continue;
                        if (!formIdentities.Add(form.TypeFilter + "|" + form.Name))
                            throw new InvalidDataException("The XPZ contains two WebForms for " + form.Name);
                        forms.Add(form);
                    }
                }
            }
            return forms;
        }

        private static IEnumerable<XElement> ReadExportObjects(XmlReader reader, Func<int> containerSeen)
        {
            if (reader.IsEmptyElement) yield break;
            reader.Read();
            while (!reader.EOF && !(reader.NodeType == XmlNodeType.EndElement && reader.Depth == 0))
            {
                if (reader.NodeType != XmlNodeType.Element || reader.Depth != 1) { reader.Read(); continue; }
                if (reader.LocalName != "Objects") { reader.Skip(); continue; }
                if (containerSeen() > 1) throw new InvalidDataException("The XPZ object list is ambiguous.");
                foreach (var obj in ReadObjectList(reader)) yield return obj;
            }
        }

        private static IEnumerable<XElement> ReadObjectList(XmlReader reader)
        {
            if (reader.IsEmptyElement) { reader.Read(); yield break; }
            reader.Read();
            while (!reader.EOF && !(reader.NodeType == XmlNodeType.EndElement && reader.Depth == 1))
            {
                if (reader.NodeType != XmlNodeType.Element) { reader.Read(); continue; }
                if (reader.LocalName != "Object") throw new InvalidDataException("Unrecognized XPZ object metadata.");
                yield return (XElement)XNode.ReadFrom(reader);
            }
            reader.Read();
        }

        private static ImportWebFormSnapshot ReadRawImportWebForm(XElement obj, Func<Guid, Tuple<string, bool>> resolve, HashSet<string> identities)
        {
            string name = (string)obj.Attribute("name");
            // The guid is the identity: GeneXus 16 themes carry several classes named Text.
            string guid = (string)obj.Attribute("guid");
            if (string.IsNullOrWhiteSpace(name) || !Guid.TryParse((string)obj.Attribute("type"), out var type) || type == Guid.Empty
                || !identities.Add(string.IsNullOrWhiteSpace(guid) ? type + "|" + name : guid))
                throw new InvalidDataException("The XPZ contains an invalid or duplicate object identity.");
            XElement webForm = FindWebFormPart(obj, name);
            // Without a serialized WebForm source there is no payload whose survival needs checking:
            // Finance.xpz exports the Quote transaction's WebForm with Properties only.
            var sources = webForm?.Elements().Where(e => e.Name.LocalName == "Source").ToList();
            if (sources == null || sources.Count == 0 || sources.All(e => string.IsNullOrWhiteSpace(e.Value))) return null;
            var descriptor = resolve(type);
            if (descriptor == null || string.IsNullOrWhiteSpace(descriptor.Item1))
                throw new InvalidDataException("The XPZ contains a WebForm of an unknown object type: " + type);
            if (!descriptor.Item2)
                throw new InvalidDataException("The XPZ contains an unexpected WebForm part for " + name);
            string xml = sources.Count == 1 ? sources[0].Value : null;
            if (string.IsNullOrWhiteSpace(xml) || !IsWebFormPayload(xml))
                throw new InvalidDataException("The XPZ has no unambiguous raw WebForm source for " + name);
            return new ImportWebFormSnapshot { Name = name, TypeFilter = descriptor.Item1, PartName = "WebForm", ExpectedXml = xml.Trim() };
        }

        private static XElement FindWebFormPart(XElement obj, string name)
        {
            var partIds = new HashSet<Guid>();
            XElement webForm = null;
            foreach (var part in obj.Elements().Where(e => e.Name.LocalName == "Part"))
            {
                if (!Guid.TryParse((string)part.Attribute("type"), out var partId) || partId == Guid.Empty || !partIds.Add(partId))
                    throw new InvalidDataException("The XPZ contains an invalid or duplicate part identity for " + name);
                if (partId == WebFormPartId) webForm = part;
                else if (part.Elements().Any(e => e.Name.LocalName == "Source" && IsWebFormPayload(e.Value)))
                    throw new InvalidDataException("The XPZ contains an ambiguous visual source for " + name);
            }
            return webForm;
        }

        internal static bool IsWebFormFidelityCandidate(string partClassFullName)
            => !ReportLayoutHelper.IsReportPartTypeName(partClassFullName);

        internal static Dictionary<string, string> ReadExportWebForms(string file)
        {
            var result = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            if (string.IsNullOrWhiteSpace(file) || !File.Exists(file)) return result;

            const int maxXmlEntries = 2048;
            const long maxEntryBytes = 8L * 1024 * 1024;
            const long maxTotalBytes = 64L * 1024 * 1024;
            int xmlEntries = 0;
            long totalBytes = 0;

            using (var archive = ZipFile.OpenRead(file))
            {
                foreach (var entry in archive.Entries.Where(e =>
                    e.FullName.EndsWith(".xml", StringComparison.OrdinalIgnoreCase)))
                {
                    if (++xmlEntries > maxXmlEntries)
                        throw new InvalidDataException("The XPZ contains too many XML entries for safe fidelity inspection.");
                    if (entry.Length > maxEntryBytes || (totalBytes += entry.Length) > maxTotalBytes)
                        throw new InvalidDataException("The XPZ XML payload exceeds the safe fidelity-inspection limit.");

                    XDocument document;
                    using (var stream = entry.Open())
                    using (var reader = XmlReader.Create(stream, new XmlReaderSettings
                    {
                        DtdProcessing = DtdProcessing.Prohibit,
                        XmlResolver = null,
                        MaxCharactersFromEntities = 0
                    }))
                        document = XDocument.Load(reader, LoadOptions.PreserveWhitespace);

                    foreach (var obj in document.Descendants().Where(e => string.Equals(e.Name.LocalName, "Object", StringComparison.OrdinalIgnoreCase)))
                    {
                        string name = obj.Attributes().FirstOrDefault(a =>
                            string.Equals(a.Name.LocalName, "name", StringComparison.OrdinalIgnoreCase))?.Value;
                        if (string.IsNullOrWhiteSpace(name)) continue;

                        foreach (var source in obj.Descendants().Where(e =>
                            string.Equals(e.Name.LocalName, "Source", StringComparison.OrdinalIgnoreCase)
                            && e.Parent != null
                            && string.Equals(e.Parent.Name.LocalName, "Part", StringComparison.OrdinalIgnoreCase)))
                        {
                            string xml = source.Value;
                            if (string.IsNullOrWhiteSpace(xml)) continue;
                            if (IsWebFormPayload(xml))
                            {
                                result[name] = xml.Trim();
                                break;
                            }
                        }
                    }
                }
            }

            return result;
        }

        private static bool IsWebFormPayload(string xml)
        {
            try
            {
                using (var reader = XmlReader.Create(new StringReader(xml), new XmlReaderSettings
                {
                    DtdProcessing = DtdProcessing.Prohibit,
                    XmlResolver = null,
                    MaxCharactersFromEntities = 0
                }))
                {
                    var root = XDocument.Load(reader, LoadOptions.PreserveWhitespace).Root;
                    string local = root?.Name.LocalName;
                    return string.Equals(local, "GxMultiForm", StringComparison.OrdinalIgnoreCase)
                        || string.Equals(local, "BODY", StringComparison.OrdinalIgnoreCase)
                        || string.Equals(local, "Layout", StringComparison.OrdinalIgnoreCase);
                }
            }
            catch { return false; }
        }

        // Does the form the KB holds after the import carry what the package's form said? The SDK exports a form without the
        // ids of its layout containers (a Web Master Panel is exported this way) and generates them when it stores the
        // imported form, so an id on the imported side where the package has none is not a difference; every other
        // difference still is (see XmlEquivalenceOptions.ImportedForm).
        internal static bool ImportedWebFormMatches(string expectedXml, string actualXml, out string diff)
            => XmlEquivalence.AreEquivalent(expectedXml, actualXml, XmlEquivalenceOptions.ImportedForm, out diff);

        private ImportFidelityResult VerifyImportedWebForms(ImportFidelityPlan plan)
        {
            var mismatches = new JArray();
            int repaired = 0;
            bool rollbackAttempted = false;
            bool rollbackSucceeded = true;

            foreach (var expected in plan.Items)
            {
                var current = _objects?.FindObjectFresh(expected.Name, expected.TypeFilter);
                string actualXml = current == null ? string.Empty : WebFormXmlHelper.ReadEditableXml(current);
                string diff;
                if (ImportedWebFormMatches(expected.ExpectedXml, actualXml, out diff)) continue;

                var mismatch = new JObject
                {
                    ["name"] = expected.Name,
                    ["part"] = expected.PartName,
                    ["initialDiff"] = diff ?? "n/a"
                };

                bool repairedHere = false;
                if (_writeService != null)
                {
                    string writeRaw = _writeService.WriteObject(
                        expected.Name,
                        expected.PartName,
                        expected.ExpectedXml,
                        expected.TypeFilter,
                        autoValidate: true,
                        preferFastSourceSave: false,
                        autoInjectVariables: true,
                        dryRun: false,
                        explicitBase64: false,
                        strictVerify: true);
                    JObject write = ParseObject(writeRaw);
                    repairedHere = IsSuccessfulWrite(write);
                    mismatch["repairResponse"] = write;

                    if (repairedHere)
                    {
                        var repairedObject = _objects?.FindObjectFresh(expected.Name, expected.TypeFilter);
                        string repairedXml = repairedObject == null ? string.Empty : WebFormXmlHelper.ReadEditableXml(repairedObject);
                        string repairedDiff;
                        repairedHere = ImportedWebFormMatches(expected.ExpectedXml, repairedXml, out repairedDiff);
                        if (!repairedHere) mismatch["repairDiff"] = repairedDiff ?? "n/a";
                    }
                }

                if (repairedHere)
                {
                    repaired++;
                    mismatch["repaired"] = true;
                    continue;
                }

                mismatch["repaired"] = false;
                mismatches.Add(mismatch);
                rollbackAttempted = true;
                bool restoredOrDeleted = expected.ExistingBefore
                    ? TryRestoreImportedObject(expected)
                    : TryDeleteImportedObject(expected);
                mismatch["rollbackAction"] = expected.ExistingBefore ? "restore" : "delete_imported_object";
                mismatch["rollbackSucceeded"] = restoredOrDeleted;
                if (!restoredOrDeleted) rollbackSucceeded = false;
            }

            var result = new JObject
            {
                ["objectsChecked"] = plan.Items.Count,
                ["repaired"] = repaired,
                ["mismatches"] = mismatches,
                ["rollbackAttempted"] = rollbackAttempted,
                ["rollbackSucceeded"] = rollbackSucceeded
            };
            return new ImportFidelityResult
            {
                Verified = mismatches.Count == 0,
                Result = result
            };
        }

        private bool TryRestoreImportedObject(ImportWebFormSnapshot expected)
        {
            if (!expected.ExistingBefore || string.IsNullOrWhiteSpace(expected.BeforeXml) || _writeService == null)
                return false;

            string raw = _writeService.WriteObject(
                expected.Name,
                expected.PartName,
                expected.BeforeXml,
                expected.TypeFilter,
                autoValidate: true,
                preferFastSourceSave: false,
                autoInjectVariables: true,
                dryRun: false,
                explicitBase64: false,
                strictVerify: true);
            return IsSuccessfulWrite(ParseObject(raw));
        }

        private bool TryDeleteImportedObject(ImportWebFormSnapshot expected)
        {
            if (expected == null || _objects == null) return false;
            try
            {
                string raw = _objects.DeleteObject(expected.Name, expected.TypeFilter, confirm: true);
                var response = ParseObject(raw);
                if (!IsSuccessfulWrite(response) && !string.Equals(response["code"]?.ToString(), "ObjectDeleted", StringComparison.OrdinalIgnoreCase))
                    return false;
                return _objects.FindObjectFresh(expected.Name, expected.TypeFilter) == null;
            }
            catch { return false; }
        }

        private static JObject ParseObject(string raw)
        {
            try { return string.IsNullOrWhiteSpace(raw) ? new JObject() : JObject.Parse(raw); }
            catch { return new JObject { ["raw"] = raw }; }
        }

        private static bool IsSuccessfulWrite(JObject response)
        {
            string status = response?["status"]?.ToString();
            return string.Equals(status, "ok", StringComparison.OrdinalIgnoreCase)
                || string.Equals(status, "success", StringComparison.OrdinalIgnoreCase)
                || string.Equals(status, "partial", StringComparison.OrdinalIgnoreCase);
        }

        internal sealed class ImportFidelityPlan
        {
            public List<ImportWebFormSnapshot> Items { get; } = new List<ImportWebFormSnapshot>();
        }

        internal sealed class ImportWebFormSnapshot
        {
            public string Name { get; set; }
            public string TypeFilter { get; set; }
            public string PartName { get; set; }
            public string ExpectedXml { get; set; }
            public bool ExistingBefore { get; set; }
            public string BeforeXml { get; set; }
        }

        private sealed class ImportFidelityResult
        {
            public bool Verified { get; set; }
            public JObject Result { get; set; }
        }

        // The SDK's incremental defaults can normalize visual XML while importing.
        // FullOverwrite is the lossless baseline; the post-import verifier still
        // repairs any SDK projection drift that survives the import call.
        internal static ImportOptions SilentImportOptions(JObject args)
        {
            ImportOptions o = null;
            // FullOverwrite is the SDK mode that preserves the complete exported
            // WebForm payload (including GxWidth/GxHeight) when overwriting an
            // existing object.  Default performs incremental integration and was
            // the direct cause of the reported WebForm regression.
            try { o = ImportOptions.FullOverwrite; } catch { }
            if (o == null)
            {
                try { o = ImportOptions.Default; } catch { }
            }
            if (o == null) o = new ImportOptions();

            try { o.AutomaticBackup = false; } catch { }
#if !GXMCP_SDK_EV3
            try { o.RollBackOnError = true; } catch { }
#endif
            try { o.AutomaticRollbackOnCancel = true; } catch { }
            o.OutputLevel = System.Diagnostics.TraceLevel.Verbose;
            o.ShowPropertiesErrors = true;

            string classConflicts = args?["classConflicts"]?.ToString();
            if (!string.IsNullOrWhiteSpace(classConflicts))
            {
                if (!string.Equals(classConflicts, "UseExisting", StringComparison.OrdinalIgnoreCase)
                    && !string.Equals(classConflicts, "UseFromExport", StringComparison.OrdinalIgnoreCase))
                    throw new ArgumentException("classConflicts must be UseExisting or UseFromExport.");
                if (!SetEnumValue(o, "ClassConflicts", classConflicts))
                    throw new InvalidOperationException("The installed GeneXus SDK does not expose a writable ClassConflicts option.");
            }

            string themeImportBehavior = args?["themeImportBehavior"]?.ToString();
            if (!string.IsNullOrWhiteSpace(themeImportBehavior))
            {
                if (!string.Equals(themeImportBehavior, "IncrementalIntegration", StringComparison.OrdinalIgnoreCase)
                    && !string.Equals(themeImportBehavior, "Overwrite", StringComparison.OrdinalIgnoreCase))
                    throw new ArgumentException("themeImportBehavior must be IncrementalIntegration or Overwrite.");
                if (!SetEnumValue(o, "ThemeImportBehavior", themeImportBehavior))
                    throw new InvalidOperationException("The installed GeneXus SDK does not expose a writable ThemeImportBehavior option.");
            }

            return o;
        }

        internal static string ResolveImportClassConflicts(JObject args)
        {
            return string.Equals(args?["classConflicts"]?.ToString(), "UseExisting", StringComparison.OrdinalIgnoreCase)
                ? "UseExisting"
                : "UseFromExport";
        }

        internal static string ResolveImportThemeBehavior(JObject args)
        {
            return string.Equals(args?["themeImportBehavior"]?.ToString(), "IncrementalIntegration", StringComparison.OrdinalIgnoreCase)
                ? "IncrementalIntegration"
                : "Overwrite";
        }

        private static bool SetEnumValue(object target, string propertyName, string enumValueName)
        {
            try
            {
                if (target == null) return false;
                var prop = target.GetType().GetProperty(propertyName);
                if (prop == null || !prop.PropertyType.IsEnum || !prop.CanWrite) return false;
                var val = Enum.Parse(prop.PropertyType, enumValueName, true);
                prop.SetValue(target, val, null);
                return true;
            }
            catch { return false; }
        }

        // A fresh ExportOptions with the dialog-free defaults the SDK uses for silent exports;
        // falls back to a plain instance if the static isn't available.
        private static ExportOptions SilentExportOptions()
        {
#if !GXMCP_SDK_EV3
            try { var d = ExportOptions.SilentDefault; if (d != null) return d; } catch { }
#endif
            var o = new ExportOptions();
            try { o.IncludeReferencesDependencies = true; } catch { }
#if !GXMCP_SDK_EV3
            try { o.ExportCurrentVersion = true; } catch { }
#endif
            try
            {
                var ucProp = typeof(ExportOptions).GetProperty("IncludeCustomUserControls");
                if (ucProp != null) ucProp.SetValue(o, true, null);
            }
            catch { }
            return o;
        }

        private static IEnumerable<object> AsEnumerable(object o)
        {
            if (o is IEnumerable e) foreach (var x in e) yield return x;
        }

        private static int Count(object o)
        {
            try { if (o is ICollection c) return c.Count; int n = 0; foreach (var _ in AsEnumerable(o)) n++; return n; }
            catch { return 0; }
        }
    }
}
