using System;
using System.Collections.Generic;
using System.Linq;
using System.Text;
using System.Xml.Linq;

namespace GxMcp.Worker.Helpers
{
    public sealed class XmlEquivalenceDiff
    {
        public string Path { get; set; }
        public string Summary { get; set; }
        public string[] LeftAttributes { get; set; }
        public string[] RightAttributes { get; set; }
        // Rejected by SDK = present in input (right) but absent in persisted (left).
        public string[] RejectedAttributes { get; set; }
        // Added by SDK = present in persisted (left) but absent in input (right).
        public string[] AddedAttributes { get; set; }
        public string ElementName { get; set; }
        // Child nodes of the element, by element name ("#text" for text), as persisted (left) and as requested (right).
        public string[] LeftChildren { get; set; }
        public string[] RightChildren { get; set; }
        // Rejected by SDK = requested (right) but not among the persisted children (left): the SDK dropped it.
        public string[] RejectedChildren { get; set; }
        // Added by SDK = persisted (left) but not requested (right).
        public string[] AddedChildren { get; set; }
    }

    /// <summary>
    /// Issue #1171: the key the SDK stores for a binding a layout names. An attribute name ("AttrA") resolves to
    /// "att:&lt;id&gt;" and a variable of the object ("&amp;SomeVar") to "var:&lt;id&gt;". Returns false when the lookup could
    /// not run, so the comparison keeps its rule by shape; returns true with a null key when the Knowledge Base has no
    /// attribute or variable of that name.
    /// </summary>
    public delegate bool BindingKeyLookup(string name, out string key);

    public sealed class XmlEquivalenceOptions
    {
        public static readonly XmlEquivalenceOptions Strict = new XmlEquivalenceOptions(ignoreControlIds: false, allowIdsOnlyInSecondDocument: false, allowResolvedReferencesInSecondDocument: false);

        // Issue #544: WebForm/Report layout projections only. The SDK strips leaf
        // control ids and regenerates the rest on persist, so `id` carries no
        // requested content there. Pattern instances and no-change detection keep
        // `id` significant.
        public static readonly XmlEquivalenceOptions Layout = new XmlEquivalenceOptions(ignoreControlIds: true, allowIdsOnlyInSecondDocument: false, allowResolvedReferencesInSecondDocument: false, matchBindingNameByShape: true);

        // XPZ import fidelity, called as (the package's form, the form the KB holds after the import): the SECOND document is
        // the one the SDK stored. The SDK exports a form without the ids of its layout containers and with the references to
        // other objects by name, and it generates the ids and resolves the references to local keys when it stores the
        // imported form. So an `id` the stored form carries where the package's form has none, an image named in the package
        // and held by key ("<guid>-<Module.Name>" against "<guid>-<int>"), and a variable named in a custom property and held
        // as "var:N" are that normalization, not a difference. Where both documents carry an id the two must still match, an
        // id only the first document has is still a difference, and so is every other attribute, control or text. A Web Master
        // Panel is exported this way, which made every import of one look unfaithful.
        public static readonly XmlEquivalenceOptions ImportedForm = new XmlEquivalenceOptions(ignoreControlIds: false, allowIdsOnlyInSecondDocument: true, allowResolvedReferencesInSecondDocument: true);

        private XmlEquivalenceOptions(bool ignoreControlIds, bool allowIdsOnlyInSecondDocument, bool allowResolvedReferencesInSecondDocument,
            bool matchBindingNameByShape = false, BindingKeyLookup bindingKeys = null)
        {
            IgnoreControlIds = ignoreControlIds;
            AllowIdsOnlyInSecondDocument = allowIdsOnlyInSecondDocument;
            AllowResolvedReferencesInSecondDocument = allowResolvedReferencesInSecondDocument;
            MatchBindingNameByShape = matchBindingNameByShape;
            BindingKeys = bindingKeys;
        }

        /// <summary>
        /// These options, comparing a named binding with a stored key by the key <paramref name="bindingKeys"/> resolves
        /// for the name. Null keeps the options as they are.
        /// </summary>
        public XmlEquivalenceOptions WithBindingKeys(BindingKeyLookup bindingKeys)
            => bindingKeys == null
                ? this
                : new XmlEquivalenceOptions(IgnoreControlIds, AllowIdsOnlyInSecondDocument, AllowResolvedReferencesInSecondDocument,
                    MatchBindingNameByShape, bindingKeys);

        public bool IgnoreControlIds { get; }

        // The SECOND document of the comparison may carry an `id` on an element whose first document has none.
        public bool AllowIdsOnlyInSecondDocument { get; }

        // The SECOND document may hold, as the local key, a reference the first document names: an image attribute
        // ("<guid>-<Module.Name>" against "<guid>-<int>") and a variable in a custom property ("&name" against "var:N").
        public bool AllowResolvedReferencesInSecondDocument { get; }

        // Issue #1171: with no BindingKeys, or when they cannot run, a Layout comparison (a requested form against the form
        // the SDK stored) accepts an attribute name against an attribute key ("AttrA" against "att:101") by shape alone, as
        // every comparison already accepts "&name" against "var:N". Strict and ImportedForm do not: a no-change check or a
        // pattern instance that took a name for any key would skip or hide a real rebinding.
        public bool MatchBindingNameByShape { get; }

        // Issue #1171: resolves a named binding to the key the SDK stores for it, so a name and a key compare by what they
        // point at. A name the lookup resolves to another key, or does not resolve, is a difference.
        public BindingKeyLookup BindingKeys { get; }
    }

    public static class XmlEquivalence
    {
        public static bool AreEquivalent(string a, string b, out string diffSummary)
        {
            return AreEquivalent(a, b, XmlEquivalenceOptions.Strict, out diffSummary, out _);
        }

        public static bool AreEquivalent(string a, string b, XmlEquivalenceOptions options, out string diffSummary)
        {
            return AreEquivalent(a, b, options, out diffSummary, out _);
        }

        public static bool AreEquivalent(string a, string b, out string diffSummary, out XmlEquivalenceDiff structuredDiff)
        {
            return AreEquivalent(a, b, XmlEquivalenceOptions.Strict, out diffSummary, out structuredDiff);
        }

        public static bool AreEquivalent(string a, string b, XmlEquivalenceOptions options, out string diffSummary, out XmlEquivalenceDiff structuredDiff)
        {
            diffSummary = null;
            structuredDiff = null;
            if (options == null) options = XmlEquivalenceOptions.Strict;
            if (ReferenceEquals(a, b)) return true;
            if (string.IsNullOrEmpty(a) && string.IsNullOrEmpty(b)) return true;
            if (string.IsNullOrEmpty(a) || string.IsNullOrEmpty(b))
            {
                diffSummary = "One side empty.";
                structuredDiff = new XmlEquivalenceDiff { Summary = diffSummary };
                return false;
            }

            XDocument da, db;
            try { da = XDocument.Parse(a, LoadOptions.PreserveWhitespace); }
            catch (Exception ex) { diffSummary = "Left parse error: " + ex.Message; structuredDiff = new XmlEquivalenceDiff { Summary = diffSummary }; return false; }
            try { db = XDocument.Parse(b, LoadOptions.PreserveWhitespace); }
            catch (Exception ex) { diffSummary = "Right parse error: " + ex.Message; structuredDiff = new XmlEquivalenceDiff { Summary = diffSummary }; return false; }

            if (options.IgnoreControlIds)
            {
                StripControlIds(da.Root);
                StripControlIds(db.Root);
            }

            var ok = ElementsEqual(da.Root, db.Root, "/", options, out diffSummary, out structuredDiff);
            // WorkWithPlus materializes an empty Parameters node for a
            // WebComponent control even when the author omitted it. This is a
            // canonical SDK projection, not a rejected authored child. Accept
            // only that exact normalization; substantive children and all
            // other structure remain strict.
            if (!ok && WwpEmptyWebComponentParametersEquivalent(da.Root, db.Root, options))
            {
                diffSummary = null;
                structuredDiff = null;
                return true;
            }
            // Report-layout projection: the persisted <Report> is a SUPERSET of the request
            // (the projection re-emits SDK defaults like BorderStyle/ForeColor that the
            // caller never sent). Only accept requested⊆persisted — never the reverse, or
            // an empty persisted block would "verify" a request full of new controls.
            if (!ok && ReportRootSubsetEquivalent(db.Root, da.Root))
            {
                diffSummary = null;
                structuredDiff = null;
                return true;
            }
            if (!ok && structuredDiff == null)
                structuredDiff = new XmlEquivalenceDiff { Summary = diffSummary };
            return ok;
        }

        private static void StripControlIds(XElement root)
        {
            if (root == null) return;
            foreach (var element in root.DescendantsAndSelf())
            {
                element.Attributes()
                    .Where(a => string.Equals(a.Name.LocalName, "id", StringComparison.OrdinalIgnoreCase))
                    .Remove();
            }
        }

        private static bool WwpEmptyWebComponentParametersEquivalent(XElement persisted, XElement requested, XmlEquivalenceOptions options)
        {
            if (persisted == null || requested == null) return false;
            var persistedCopy = new XElement(persisted);
            var requestedCopy = new XElement(requested);
            bool hasWebComponent = persistedCopy.Descendants()
                .Concat(requestedCopy.Descendants())
                .Any(e => e.Name.LocalName.Equals("webComponent", StringComparison.OrdinalIgnoreCase));
            if (!hasWebComponent) return false;

            bool removed = RemoveImplicitParameters(persistedCopy) | RemoveImplicitParameters(requestedCopy);
            if (!removed) return false;

            return ElementsEqual(persistedCopy, requestedCopy, "/", options, out _, out _);
        }

        private static bool RemoveImplicitParameters(XElement root)
        {
            bool removed = false;
            foreach (var component in root.Descendants()
                .Where(e => e.Name.LocalName.Equals("webComponent", StringComparison.OrdinalIgnoreCase)))
            {
                foreach (var parameters in component.Elements()
                    .Where(e => e.Name.LocalName.Equals("parameters", StringComparison.OrdinalIgnoreCase))
                    .ToList())
                {
                    if (!parameters.HasAttributes && !parameters.HasElements
                        && !parameters.Nodes().OfType<XText>().Any(t => !string.IsNullOrWhiteSpace(t.Value)))
                    {
                        parameters.Remove();
                        removed = true;
                    }
                }
            }
            return removed;
        }

        /// <summary>
        /// Subset equivalence for &lt;Report&gt; roots: every attribute requested on an
        /// element must exist with the same value in the persisted element (matched by
        /// ControlName or the requested reference for controls, Name for print blocks), but the persisted side may
        /// carry additional SDK-default attributes. Child order may differ.
        /// </summary>
        private static bool ReportRootSubsetEquivalent(XElement requestedRoot, XElement persistedRoot)
        {
            if (requestedRoot == null || persistedRoot == null) return false;
            if (!string.Equals(requestedRoot.Name.LocalName, "Report", StringComparison.OrdinalIgnoreCase)
                || !string.Equals(persistedRoot.Name.LocalName, "Report", StringComparison.OrdinalIgnoreCase))
                return false;

            return ReportElementsSubset(requestedRoot, persistedRoot);
        }

        private static bool ReportElementsSubset(XElement requested, XElement persisted)
        {
            if (requested.Name.LocalName != persisted.Name.LocalName) return false;
            if (requested.Name.LocalName == "Control" && !ReportControlIdentityMatches(requested, persisted))
                return false;

            foreach (var attr in requested.Attributes())
            {
                if (attr.Name.LocalName == "TypeName") continue; // projection-only hint
                var match = persisted.Attributes().FirstOrDefault(a => a.Name.LocalName == attr.Name.LocalName);
                if (match == null) return false;
                if (!string.Equals(NormalizeNumber(attr.Value), NormalizeNumber(match.Value), StringComparison.Ordinal)
                    && !IsControlNameReferencedNameMatch(attr.Name.LocalName, match.Value, attr.Value, persisted, requested))
                    return false;
            }

            foreach (var reqChild in requested.Elements())
            {
                if (reqChild.Name.LocalName == "Control")
                {
                    var perChild = persisted.Elements()
                        .FirstOrDefault(c => c.Name.LocalName == "Control" && ReportControlIdentityMatches(reqChild, c));
                    if (perChild == null) return false;
                    if (!ReportElementsSubset(reqChild, perChild)) return false;
                }
                else
                {
                    var candidates = persisted.Elements().Where(c => c.Name.LocalName == reqChild.Name.LocalName).ToList();
                    if (candidates.Count == 0) return false;
                    if (candidates.Count == 1)
                    {
                        if (!ReportElementsSubset(reqChild, candidates[0])) return false;
                    }
                    else
                    {
                        // Ambiguous: require at least one to match.
                        if (!candidates.Any(c => ReportElementsSubset(reqChild, c))) return false;
                    }
                }
            }
            return true;
        }

        // Issue #544: GeneXus names a bound report control after its reference, so the
        // requested reference identifies the persisted control too (same rule as
        // ReportLayoutHelper.WriteLayout uses to find an existing control).
        private static bool ReportControlIdentityMatches(XElement requested, XElement persisted)
        {
            string reqId = AttrValue(requested, "ControlName") ?? AttrValue(requested, "Name");
            if (reqId == null) return false;
            string perId = AttrValue(persisted, "ControlName") ?? AttrValue(persisted, "Name");
            if (string.Equals(reqId, perId, StringComparison.OrdinalIgnoreCase)) return true;
            string reference = AttrValue(requested, "AttributeReference") ?? AttrValue(requested, "ControlSource");
            if (string.IsNullOrWhiteSpace(reference) || reference == "(none)") return false;
            return string.Equals(perId, reference, StringComparison.OrdinalIgnoreCase);
        }

        private static string AttrValue(XElement e, string localName)
            => e.Attributes().FirstOrDefault(a => a.Name.LocalName == localName)?.Value;

        private static string NormalizeNumber(string v)
            => decimal.TryParse(v, System.Globalization.NumberStyles.Any, System.Globalization.CultureInfo.InvariantCulture, out var d)
                ? d.ToString(System.Globalization.CultureInfo.InvariantCulture)
                : v;

        private static bool IsIdAttribute(XAttribute attribute)
            => string.Equals(attribute.Name.LocalName, "id", StringComparison.OrdinalIgnoreCase);

        private static bool ElementsEqual(XElement x, XElement y, string path, XmlEquivalenceOptions options, out string diff, out XmlEquivalenceDiff structured)
        {
            diff = null;
            structured = null;
            if (x == null && y == null) return true;
            if (x == null || y == null) { diff = "Missing element at " + path; return false; }
            if (x.Name != y.Name) { diff = "Element name differs at " + path + ": '" + x.Name + "' vs '" + y.Name + "'"; return false; }

            var ax = x.Attributes().OrderBy(a => a.Name.ToString(), StringComparer.Ordinal).ToList();
            var ay = y.Attributes().OrderBy(a => a.Name.ToString(), StringComparer.Ordinal).ToList();
            // The persisted side generated an id the expected side never had (see XmlEquivalenceOptions.ImportedForm).
            if (options.AllowIdsOnlyInSecondDocument && !ax.Any(IsIdAttribute))
                ay = ay.Where(a => !IsIdAttribute(a)).ToList();
            var lNames = ax.Select(a => a.Name.LocalName).ToArray();
            var rNames = ay.Select(a => a.Name.LocalName).ToArray();
            if (ax.Count != ay.Count)
            {
                var lSet = new HashSet<string>(lNames, StringComparer.Ordinal);
                var rSet = new HashSet<string>(rNames, StringComparer.Ordinal);
                var rejected = rNames.Where(n => !lSet.Contains(n)).ToArray(); // requested but missing after save → SDK rejected
                var added = lNames.Where(n => !rSet.Contains(n)).ToArray();    // SDK injected on persist
                diff = "Attribute count differs at " + path + x.Name + " (" + ax.Count + " vs " + ay.Count + ")"
                       + ": left=[" + string.Join(",", lNames) + "] right=[" + string.Join(",", rNames) + "]"
                       + (rejected.Length > 0 ? "; rejectedByPersist=[" + string.Join(",", rejected) + "]" : "")
                       + (added.Length > 0 ? "; addedByPersist=[" + string.Join(",", added) + "]" : "");
                structured = new XmlEquivalenceDiff
                {
                    Path = path + x.Name,
                    ElementName = x.Name.LocalName,
                    Summary = diff,
                    LeftAttributes = lNames,
                    RightAttributes = rNames,
                    RejectedAttributes = rejected,
                    AddedAttributes = added
                };
                return false;
            }
            for (int i = 0; i < ax.Count; i++)
            {
                if (ax[i].Name != ay[i].Name)
                {
                    diff = "Attribute name differs at " + path + x.Name + ": '" + ax[i].Name + "' vs '" + ay[i].Name + "'";
                    structured = new XmlEquivalenceDiff { Path = path + x.Name, ElementName = x.Name.LocalName, Summary = diff, LeftAttributes = lNames, RightAttributes = rNames };
                    return false;
                }
                if (!string.Equals(ax[i].Value, ay[i].Value, StringComparison.Ordinal))
                {
                    // Friction 2026-05-25 (live test) — the SDK auto-resolves
                    // symbolic theme-class names to their GUID-suffixed form on
                    // persist: a requested class="Attribute" becomes
                    // class="d4876646-…-4", "TableGrid" → "…-131", "ErrorViewer"
                    // → "…-59", etc. This is correct SDK behaviour, not a write
                    // rejection — both names point at the same theme class. The
                    // verifier used to flag every popup write because the
                    // probe's fallback symbolic names always got resolved.
                    // Tolerate the diff when the attribute is in the class
                    // family AND one side is symbolic while the other is a
                    // `<guid>-<int>` resolution.
                    if (IsClassFamilyAttribute(ax[i].Name.LocalName) &&
                        IsSymbolicVsGuidClassPair(ax[i].Value, ay[i].Value))
                    {
                        continue;
                    }
                    // Friction 2026-05-25 (live test) — analogous SDK resolution
                    // on variable references: a requested attribute="&Choice"
                    // is persisted as attribute="var:5" because the SDK looks
                    // up the variable by name and stores its numeric ID. Both
                    // point at the same variable. Issue #1171: an attribute
                    // bound by name (AttID="AttrA") is stored the same way
                    // (AttID="att:101"). See IsSameBinding.
                    if (IsVariableRefAttribute(ax[i].Name.LocalName) &&
                        IsSameBinding(ax[i].Value, ay[i].Value, options))
                    {
                        continue;
                    }
                    // XPZ import only: the package names an image and the SDK stores the key of the image it resolved.
                    if (options.AllowResolvedReferencesInSecondDocument &&
                        string.Equals(ax[i].Name.LocalName, "image", StringComparison.OrdinalIgnoreCase) &&
                        IsNamedVsKeyedReferencePair(ax[i].Value, ay[i].Value))
                    {
                        continue;
                    }
                    // Report controls: tolerate ControlName or Name differences when matching referenced attribute or variable
                    if (IsControlNameReferencedNameMatch(ax[i].Name.LocalName, ax[i].Value, ay[i].Value, x, y))
                    {
                        continue;
                    }
                    // A layout control's custom-properties payload: the SDK stores the same
                    // properties in its own order (and may respell the token list), so two
                    // payloads with the same properties and values are the same payload. Raw
                    // string comparison read that reordering as a lost write.
                    if (string.Equals(ax[i].Name.LocalName, CustomPropertiesPayload.AttributeName, StringComparison.Ordinal) &&
                        CustomPropertiesPayload.SemanticallyEqual(ax[i].Value, ay[i].Value, options.AllowResolvedReferencesInSecondDocument,
                            CustomPropertyBindingRule(options)))
                    {
                        continue;
                    }
                    // Issue #122: Color attribute equivalence (e.g. BackColor="144; 238; 144|" vs "144, 238, 144" or "#90EE90")
                    if (ColorHelper.IsColorAttributeName(ax[i].Name.LocalName) &&
                        ColorHelper.IsColorEquivalent(ax[i].Value, ay[i].Value))
                    {
                        continue;
                    }
                    diff = "Attribute '" + ax[i].Name + "' differs at " + path + x.Name
                           + ": '" + SdkReflection.Truncate(ax[i].Value, 80) + "' vs '" + SdkReflection.Truncate(ay[i].Value, 80) + "'";
                    structured = new XmlEquivalenceDiff { Path = path + x.Name, ElementName = x.Name.LocalName, Summary = diff, LeftAttributes = lNames, RightAttributes = rNames };
                    return false;
                }
            }

            var cx = SignificantChildren(x).ToList();
            var cy = SignificantChildren(y).ToList();
            if (cx.Count != cy.Count)
            {
                // Name the child nodes that one side has and the other does not: a bare count told a caller
                // that the SDK dropped something under this element, not what (issue #830). The text says only
                // which side has them: callers do not all pass (persisted, requested), and a label that assumed
                // an order read backwards for the ones that do not. Rejected/Added below keep that order.
                var leftChildren = cx.Select(ChildLabel).ToArray();
                var rightChildren = cy.Select(ChildLabel).ToArray();
                var rejectedChildren = MultisetExcept(rightChildren, leftChildren); // requested but missing after save → SDK dropped
                var addedChildren = MultisetExcept(leftChildren, rightChildren);    // SDK injected on persist
                diff = "Child count differs at " + path + x.Name + " (" + cx.Count + " vs " + cy.Count + ")"
                       + (addedChildren.Length > 0 ? "; onlyInLeft=[" + JoinCapped(addedChildren) + "]" : "")
                       + (rejectedChildren.Length > 0 ? "; onlyInRight=[" + JoinCapped(rejectedChildren) + "]" : "");
                structured = new XmlEquivalenceDiff
                {
                    Path = path + x.Name,
                    ElementName = x.Name.LocalName,
                    Summary = diff,
                    LeftChildren = leftChildren,
                    RightChildren = rightChildren,
                    RejectedChildren = rejectedChildren,
                    AddedChildren = addedChildren
                };
                return false;
            }

            for (int i = 0; i < cx.Count; i++)
            {
                var nx = cx[i];
                var ny = cy[i];
                if (nx.NodeType != ny.NodeType)
                {
                    diff = "Node type differs at " + path + x.Name + "[" + i + "]: " + nx.NodeType + " vs " + ny.NodeType;
                    return false;
                }

                if (nx is XElement ex2 && ny is XElement ey2)
                {
                    if (!ElementsEqual(ex2, ey2, path + x.Name + "/", options, out diff, out structured)) return false;
                }
                else if (nx is XText tx && ny is XText ty)
                {
                    var vx = (tx.Value ?? string.Empty).Trim();
                    var vy = (ty.Value ?? string.Empty).Trim();
                    if (!string.Equals(vx, vy, StringComparison.Ordinal))
                    {
                        diff = "Text differs at " + path + x.Name + "[" + i + "]: '" + SdkReflection.Truncate(vx, 80) + "' vs '" + SdkReflection.Truncate(vy, 80) + "'";
                        return false;
                    }
                }
            }
            return true;
        }

        private static string ChildLabel(XNode node)
            => node is XElement element ? element.Name.LocalName : node is XText ? "#text" : node.NodeType.ToString();

        // The entries of source that remain after removing one entry of remove for each entry it holds, in source order.
        private static string[] MultisetExcept(string[] source, string[] remove)
        {
            var counts = new Dictionary<string, int>(StringComparer.Ordinal);
            foreach (var name in remove) counts[name] = counts.TryGetValue(name, out int seen) ? seen + 1 : 1;
            var result = new List<string>();
            foreach (var name in source)
            {
                if (counts.TryGetValue(name, out int left) && left > 0) counts[name] = left - 1;
                else result.Add(name);
            }
            return result.ToArray();
        }

        private const int MaxNamesInSummary = 10;

        private static string JoinCapped(string[] names)
            => names.Length <= MaxNamesInSummary
                ? string.Join(",", names)
                : string.Join(",", names.Take(MaxNamesInSummary)) + ",+" + (names.Length - MaxNamesInSummary) + " more";

        private static IEnumerable<XNode> SignificantChildren(XElement e)
        {
            foreach (var n in e.Nodes())
            {
                if (n is XText t)
                {
                    // A non-breaking space (&#160;) between controls renders as spacing: it is content, not layout whitespace.
                    if (string.IsNullOrWhiteSpace(t.Value) && t.Value.IndexOf('\u00A0') < 0) continue;
                    yield return t;
                }
                else if (n is XComment) continue;
                else yield return n;
            }
        }

        // Friction 2026-05-25 — set of attributes whose values are theme-class
        // refs the SDK may auto-resolve from symbolic name → GUID form.
        private static readonly System.Collections.Generic.HashSet<string> ClassFamilyAttrs =
            new System.Collections.Generic.HashSet<string>(StringComparer.OrdinalIgnoreCase)
            {
                "class", "classref", "themeClass", "cellClass", "groupThemeClass",
                "defaultClass", "defaultThemeClass", "defaultCellThemeClass",
                "defaultGroupThemeClass", "columnClass", "defaultColumnClass",
                "ATTThemeClass", "AttBaseClass"
            };

        private static bool IsClassFamilyAttribute(string localName)
            => ClassFamilyAttrs.Contains(localName);

        // GUID-suffixed class form: <8-4-4-4-12>-<int>, e.g. "d4876646-98dd-419b-8c1c-896f83c48368-131".
        private static readonly System.Text.RegularExpressions.Regex GuidSuffixedClassRx =
            new System.Text.RegularExpressions.Regex(
                @"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}-\d+$",
                System.Text.RegularExpressions.RegexOptions.Compiled);

        // Symbolic class form: a theme-class name (letters, digits, underscore and dashes, as in the
        // design-system utility classes "u-w-14"). The <guid>-<int> form also matches this shape, so
        // callers must rule that form out first.
        private static readonly System.Text.RegularExpressions.Regex SymbolicClassRx =
            new System.Text.RegularExpressions.Regex(@"^[A-Za-z][A-Za-z0-9_-]*$",
                System.Text.RegularExpressions.RegexOptions.Compiled);

        // A class attribute holds a space-separated list of classes (e.g. themeClass="A B C").
        private static readonly char[] ClassListSeparators = { ' ', '\t', '\r', '\n' };

        /// <summary>
        /// True when the two values of a class-attribute diff differ only because
        /// the SDK resolved symbolic theme names (e.g. "Attribute", "TableGrid",
        /// "ErrorViewer") to their <c>&lt;guid&gt;-&lt;int&gt;</c> form. Both refer
        /// to the same theme class — the verifier should NOT flag this as a write
        /// rejection.
        /// A value may list several classes: both sides must list the same number
        /// of classes, and each position must be equal (ignoring case) or a
        /// symbolic name against a resolved <c>&lt;guid&gt;-&lt;int&gt;</c>. At least
        /// one position must be such a resolution; two different GUIDs at the same
        /// position, or a different number of classes, remain a real difference.
        /// </summary>
        private static bool IsSymbolicVsGuidClassPair(string left, string right)
        {
            if (string.IsNullOrEmpty(left) || string.IsNullOrEmpty(right)) return false;
            string[] leftClasses = left.Split(ClassListSeparators, StringSplitOptions.RemoveEmptyEntries);
            string[] rightClasses = right.Split(ClassListSeparators, StringSplitOptions.RemoveEmptyEntries);
            if (leftClasses.Length == 0 || leftClasses.Length != rightClasses.Length) return false;

            bool anyResolved = false;
            for (int i = 0; i < leftClasses.Length; i++)
            {
                if (string.Equals(leftClasses[i], rightClasses[i], StringComparison.OrdinalIgnoreCase)) continue;
                bool leftGuid = GuidSuffixedClassRx.IsMatch(leftClasses[i]);
                bool rightGuid = GuidSuffixedClassRx.IsMatch(rightClasses[i]);
                bool leftSym = !leftGuid && SymbolicClassRx.IsMatch(leftClasses[i]);
                bool rightSym = !rightGuid && SymbolicClassRx.IsMatch(rightClasses[i]);
                if (!((leftSym && rightGuid) || (leftGuid && rightSym))) return false;
                anyResolved = true;
            }
            return anyResolved;
        }

        // Friction 2026-05-25 — attributes whose values are variable/attribute
        // references the SDK may auto-resolve from ampersand-name → numeric ID.
        // Issue #1171: the WebForm control properties typed as an attribute/variable
        // reference in the SDK's control definitions are AttID, ColAttId (grid column),
        // ControlItemValues and ControlItemDescription (dynamic combo/list values).
        private static readonly System.Collections.Generic.HashSet<string> VariableRefAttrs =
            new System.Collections.Generic.HashSet<string>(StringComparer.OrdinalIgnoreCase)
            {
                "attribute", "AttID", "domain", "defaultDomain",
                "ColAttId", "ControlItemValues", "ControlItemDescription"
            };

        private static bool IsVariableRefAttribute(string localName)
            => VariableRefAttrs.Contains(localName);

        // Ampersand-name form: &VarName (variable) — letters/digits/underscore after &.
        // Attribute values are already entity-decoded by XDocument.Parse, so "&amp;"
        // never reaches this matcher.
        private static readonly System.Text.RegularExpressions.Regex AmpVarRefRx =
            new System.Text.RegularExpressions.Regex(@"^&[A-Za-z_][A-Za-z0-9_]*$",
                System.Text.RegularExpressions.RegexOptions.Compiled);

        // SDK-resolved variable form: var:N or att:N (decimal integer).
        private static readonly System.Text.RegularExpressions.Regex VarNumericRefRx =
            new System.Text.RegularExpressions.Regex(@"^(?:var|att):\d+$",
                System.Text.RegularExpressions.RegexOptions.Compiled);

        // An attribute named in a binding: letters, digits and underscore, not starting with a digit.
        private static readonly System.Text.RegularExpressions.Regex AttributeNameRx =
            new System.Text.RegularExpressions.Regex(@"^[A-Za-z_][A-Za-z0-9_]*$",
                System.Text.RegularExpressions.RegexOptions.Compiled);

        /// <summary>
        /// True when one value of a reference attribute names a binding ("&amp;Choice", "AttrA") and the other holds the
        /// key the SDK stored for it ("var:5", "att:101"). Issue #1171: with <see cref="XmlEquivalenceOptions.BindingKeys"/>
        /// the name must resolve to exactly that key, as the WebForm save resolves it; a name that resolves to another key,
        /// or to none, is a difference. Without them, or when they cannot run, the shape decides as before: "&amp;name"
        /// against "var:N" or "att:N" in every comparison, and an attribute name against "att:N" only where
        /// <see cref="XmlEquivalenceOptions.MatchBindingNameByShape"/> allows it. An attribute name never matches a
        /// variable key. <paramref name="variableNameByShape"/> false drops the "&amp;name" shape rule too.
        /// </summary>
        private static bool IsSameBinding(string left, string right, XmlEquivalenceOptions options, bool variableNameByShape = true)
        {
            if (string.IsNullOrEmpty(left) || string.IsNullOrEmpty(right)) return false;
            string name, key;
            if (VarNumericRefRx.IsMatch(left)) { key = left; name = right; }
            else if (VarNumericRefRx.IsMatch(right)) { key = right; name = left; }
            else return false;

            bool variableName = AmpVarRefRx.IsMatch(name);
            if (!variableName && !AttributeNameRx.IsMatch(name)) return false;

            if (options.BindingKeys != null && TryResolveBindingKey(options.BindingKeys, name, out string resolved))
                return resolved != null && string.Equals(resolved, key, StringComparison.OrdinalIgnoreCase);

            if (variableName) return variableNameByShape;
            return options.MatchBindingNameByShape && key.StartsWith("att:", StringComparison.OrdinalIgnoreCase);
        }

        /// <summary>
        /// Issue #1171: the binding rule for the values of a layout control's custom properties. A responsive layout keeps
        /// a dynamic combo's <c>ControlItemValues</c> and <c>ControlItemDescription</c> in that payload, not as XML
        /// attributes, and the SDK stores the key of the attribute a request names there too. The rule is the one
        /// <see cref="IsSameBinding"/> applies to a reference attribute, for the same property names, with the shape
        /// fallback only where <see cref="XmlEquivalenceOptions.MatchBindingNameByShape"/> allows it: a strict comparison
        /// never compared these values by shape, and a lookup that cannot run does not make it start.
        /// </summary>
        private static Func<string, string, string, bool> CustomPropertyBindingRule(XmlEquivalenceOptions options)
            => (property, left, right) => IsVariableRefAttribute(property)
                && IsSameBinding(left, right, options, variableNameByShape: options.MatchBindingNameByShape);

        // A lookup that throws could not run: the comparison falls back to the shape, as with no lookup at all.
        private static bool TryResolveBindingKey(BindingKeyLookup lookup, string name, out string key)
        {
            key = null;
            try { return lookup(name, out key); }
            catch (Exception) { key = null; return false; }
        }

        /// <summary>
        /// True when <paramref name="named"/> (the first document) names a variable ("&amp;Choice") and <paramref name="keyed"/> (the
        /// second) holds the key the SDK resolved it to ("var:5"). One direction only, unlike the attribute rule above: a name in
        /// the second document would be a variable the SDK did not resolve.
        /// </summary>
        internal static bool IsVariableNamedVsKeyed(string named, string keyed)
            => !string.IsNullOrEmpty(named) && !string.IsNullOrEmpty(keyed) && AmpVarRefRx.IsMatch(named) && VariableKeyRx.IsMatch(keyed);

        // The key of a variable only: "&name" never resolves to an attribute ("att:N").
        private static readonly System.Text.RegularExpressions.Regex VariableKeyRx =
            new System.Text.RegularExpressions.Regex(@"^var:\d+$", System.Text.RegularExpressions.RegexOptions.Compiled);

        // A reference to an object by its type and key: "<guid>-<rest>". The package names the object ("<guid>-SynthModule.synth_logo",
        // module-qualified) and the SDK stores the key it resolved ("<guid>-74").
        private static readonly System.Text.RegularExpressions.Regex KeyedReferenceRx =
            new System.Text.RegularExpressions.Regex(
                @"^(?<guid>[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12})-(?<rest>[A-Za-z0-9_.]+)$",
                System.Text.RegularExpressions.RegexOptions.Compiled);

        private static readonly System.Text.RegularExpressions.Regex ObjectNameRx =
            new System.Text.RegularExpressions.Regex(
                @"^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$",
                System.Text.RegularExpressions.RegexOptions.Compiled);

        /// <summary>
        /// True when <paramref name="named"/> (the first document: the reference by name) and <paramref name="keyed"/> (the second:
        /// the key the SDK resolved) point at the same object type and the second holds a number where the first holds an object
        /// name. Only that direction: a name in the second document would be a reference the SDK did not resolve.
        /// </summary>
        internal static bool IsNamedVsKeyedReferencePair(string named, string keyed)
        {
            if (string.IsNullOrEmpty(named) || string.IsNullOrEmpty(keyed)) return false;
            var first = KeyedReferenceRx.Match(named);
            var second = KeyedReferenceRx.Match(keyed);
            if (!first.Success || !second.Success) return false;
            if (!string.Equals(first.Groups["guid"].Value, second.Groups["guid"].Value, StringComparison.OrdinalIgnoreCase)) return false;
            string name = first.Groups["rest"].Value;
            string key = second.Groups["rest"].Value;
            return key.All(char.IsDigit) && ObjectNameRx.IsMatch(name);
        }

        private static bool IsControlNameReferencedNameMatch(string attrName, string leftVal, string rightVal, XElement leftElem, XElement rightElem)
        {
            if (!string.Equals(attrName, "ControlName", StringComparison.OrdinalIgnoreCase) &&
                !string.Equals(attrName, "Name", StringComparison.OrdinalIgnoreCase))
            {
                return false;
            }

            // Issue #544: Report controls project the reference as AttributeReference
            // (ControlSource is its write-side alias in ReportLayoutHelper).
            string[] refKeys = { "Attribute", "attribute", "Variable", "variable", "att", "var", "AttID", "AttributeReference", "ControlSource" };
            foreach (var key in refKeys)
            {
                string leftRef = leftElem.Attribute(key)?.Value ?? leftElem.Attribute(XName.Get(key))?.Value;
                string rightRef = rightElem.Attribute(key)?.Value ?? rightElem.Attribute(XName.Get(key))?.Value;
                string targetRef = leftRef ?? rightRef;
                if (!string.IsNullOrEmpty(targetRef))
                {
                    string cleanRef = targetRef.Trim().TrimStart('&');
                    string cleanLeft = (leftVal ?? "").Trim().TrimStart('&');
                    string cleanRight = (rightVal ?? "").Trim().TrimStart('&');
                    if (string.Equals(cleanLeft, cleanRef, StringComparison.OrdinalIgnoreCase) ||
                        string.Equals(cleanRight, cleanRef, StringComparison.OrdinalIgnoreCase))
                    {
                        return true;
                    }
                }
            }
            return false;
        }

        // v2.3.8 Task 4.6 — line-based diff used by patch verification to decide whether
        // a post-save divergence is INSIDE the edited window (real rollback condition)
        // or OUTSIDE it (SDK normalized an untouched line — e.g. DATETIME(10,5)→(8,5);
        // treat as a side-effect, not a verification failure). Despite living on
        // XmlEquivalence, the helper is text-line based — the plan calls it `HunkDiff`
        // because the larger feature classifies on top of XML/source verification.
        //
        // Walks both line arrays, finds the first and last differing lines, and emits
        // one hunk per maximal contiguous run of differences. Each hunk records the
        // 1-based starting line in `before`, plus the joined `Before` / `After` text.
        public sealed class LineHunk
        {
            public int Line;        // 1-based line in 'before' where the hunk starts
            public string Before;   // joined removed lines (may be empty for pure insertions)
            public string After;    // joined inserted lines (may be empty for pure deletions)
            public int BeforeLineCount;
            public int AfterLineCount;
        }

        public static List<LineHunk> HunkDiff(string before, string after)
        {
            var result = new List<LineHunk>();
            string[] b = SplitLines(before);
            string[] a = SplitLines(after);

            // Trim shared prefix.
            int prefix = 0;
            int minLen = Math.Min(b.Length, a.Length);
            while (prefix < minLen && string.Equals(b[prefix], a[prefix], StringComparison.Ordinal))
                prefix++;

            // Trim shared suffix.
            int suffix = 0;
            while (suffix < (minLen - prefix)
                   && string.Equals(b[b.Length - 1 - suffix], a[a.Length - 1 - suffix], StringComparison.Ordinal))
                suffix++;

            int bEnd = b.Length - suffix;       // exclusive
            int aEnd = a.Length - suffix;       // exclusive

            if (prefix >= bEnd && prefix >= aEnd) return result; // identical

            // Inside the differing slab, walk pairwise; group runs of differing lines.
            int i = prefix, j = prefix;
            while (i < bEnd || j < aEnd)
            {
                // Find a run of differences.
                int hunkStartBefore = i;
                var beforeRun = new List<string>();
                var afterRun = new List<string>();

                while (i < bEnd && j < aEnd && !string.Equals(b[i], a[j], StringComparison.Ordinal))
                {
                    beforeRun.Add(b[i]);
                    afterRun.Add(a[j]);
                    i++; j++;
                }
                if (i >= bEnd || j >= aEnd)
                {
                    // Tail asymmetry: leftover lines on one side.
                    while (i < bEnd) { beforeRun.Add(b[i++]); }
                    while (j < aEnd) { afterRun.Add(a[j++]); }
                }

                if (beforeRun.Count > 0 || afterRun.Count > 0)
                {
                    result.Add(new LineHunk
                    {
                        Line = hunkStartBefore + 1, // 1-based
                        Before = string.Join("\n", beforeRun),
                        After = string.Join("\n", afterRun),
                        BeforeLineCount = beforeRun.Count,
                        AfterLineCount = afterRun.Count
                    });
                }

                // Skip any matching middle (rare for simple diffs since we already trimmed
                // prefix/suffix, but defensive in case of multiple disjoint hunks).
                while (i < bEnd && j < aEnd && string.Equals(b[i], a[j], StringComparison.Ordinal))
                { i++; j++; }
            }

            return result;
        }

        // True when a hunk overlaps the inclusive 1-based edit window [windowStart, windowEnd].
        // Pure insertions (BeforeLineCount==0) are treated as touching `Line` only.
        public static bool HunkOverlapsWindow(LineHunk h, int windowStart, int windowEnd)
        {
            if (h == null) return false;
            if (windowStart <= 0 || windowEnd <= 0 || windowEnd < windowStart) return false;
            int hStart = h.Line;
            int hEnd = h.Line + Math.Max(0, h.BeforeLineCount - 1);
            if (h.BeforeLineCount == 0) hEnd = h.Line; // pure insertion
            return hEnd >= windowStart && hStart <= windowEnd;
        }

        private static string[] SplitLines(string s)
        {
            if (string.IsNullOrEmpty(s)) return new string[0];
            return s.Replace("\r\n", "\n").Replace("\r", "\n").Split('\n');
        }
    }
}
