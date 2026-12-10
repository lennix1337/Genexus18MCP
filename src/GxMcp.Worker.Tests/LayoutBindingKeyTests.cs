using System;
using System.Collections.Generic;
using System.Xml.Linq;
using GxMcp.TestSupport;
using GxMcp.Worker.Helpers;
using GxMcp.Worker.Services;
using Xunit;

namespace GxMcp.Worker.Tests
{
    /// <summary>
    /// Issue #1171: a WebForm binding written by name is stored as its key ("AttrA" as "att:101", "&amp;SomeVar" as
    /// "var:7"). The comparisons that verify a write resolve the name to the key it stands for instead of accepting
    /// any key of the right shape. The Knowledge Base here is synthetic: two attributes and two variables.
    /// </summary>
    public class LayoutBindingKeyTests
    {
        private static readonly Dictionary<string, int> Attributes =
            new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase) { ["AttrA"] = 101, ["AttrB"] = 102 };

        private static readonly Dictionary<string, int> Variables =
            new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase) { ["SomeVar"] = 7, ["OtherVar"] = 9 };

        private static BindingKeyLookup Kb()
            => LayoutBindingKeys.Create(
                name => Attributes.TryGetValue(name, out int id) ? id : (int?)null,
                name => Variables.TryGetValue(name, out int id) ? id : (int?)null);

        private static BindingKeyLookup CannotRun()
            => LayoutBindingKeys.Create(
                name => throw new InvalidOperationException("no model"),
                name => throw new InvalidOperationException("no variables"));

        private const string RequestedCombo =
            "<gxAttribute GxObjClass=\"0\" AttID=\"AttrA\" ControlType=\"Dynamic Combo Box\" ControlItemValues=\"AttrA\" ControlItemDescription=\"AttrB\" />";

        private static string PersistedCombo(string attId, string values, string descriptions)
            => "<gxAttribute GxObjClass=\"0\" AttID=\"" + attId + "\" ControlType=\"Dynamic Combo Box\" ControlItemValues=\""
               + values + "\" ControlItemDescription=\"" + descriptions + "\" />";

        private static string Body(string control) => "<body><table><tr><td>" + control + "</td></tr></table></body>";

        // A responsive layout keeps a control's custom properties in one escaped attribute, and a dynamic combo's
        // values and descriptions are among them.
        private static string LayoutControl(string attribute, params string[] namesAndValues)
        {
            var properties = new XElement("Properties");
            for (int i = 0; i + 1 < namesAndValues.Length; i += 2)
                properties.Add(new XElement("Property", new XElement("Name", namesAndValues[i]), new XElement("Value", namesAndValues[i + 1])));
            return new XElement("data", new XAttribute("attribute", attribute),
                    new XAttribute(CustomPropertiesPayload.AttributeName, properties.ToString(SaveOptions.DisableFormatting)))
                .ToString(SaveOptions.DisableFormatting);
        }

        private static string LayoutCombo(string attribute, string values, string descriptions)
            => LayoutControl(attribute, "ControlType", "Dynamic Combo Box", "ControlItemValues", values, "ControlItemDescription", descriptions);

        [Fact]
        public void PostSaveLayout_NamesResolvingToThePersistedKeys_AreEquivalent()
        {
            Assert.True(XmlEquivalence.AreEquivalent(PersistedCombo("att:101", "att:101", "att:102"), RequestedCombo,
                XmlEquivalenceOptions.Layout.WithBindingKeys(Kb()), out string diff), diff);
        }

        [Theory]
        [InlineData("att:999", "att:101", "att:102", "AttID")]
        [InlineData("att:101", "att:101", "att:101", "ControlItemDescription")]
        [InlineData("att:101", "att:102", "att:102", "ControlItemValues")]
        public void PostSaveLayout_ANameResolvingToAnotherKey_IsADifference(string attId, string values, string descriptions, string attribute)
        {
            Assert.False(XmlEquivalence.AreEquivalent(PersistedCombo(attId, values, descriptions), RequestedCombo,
                XmlEquivalenceOptions.Layout.WithBindingKeys(Kb()), out string diff));
            Assert.Contains("'" + attribute + "'", diff);
        }

        [Fact]
        public void PostSaveLayout_ANameTheKnowledgeBaseDoesNotHave_IsADifference()
        {
            Assert.False(XmlEquivalence.AreEquivalent("<gxAttribute AttID=\"att:101\" />", "<gxAttribute AttID=\"Missing\" />",
                XmlEquivalenceOptions.Layout.WithBindingKeys(Kb()), out string diff));
            Assert.Contains("'AttID'", diff);
        }

        [Fact]
        public void PostSaveLayout_AVariableName_MatchesOnlyItsOwnKey()
        {
            var options = XmlEquivalenceOptions.Layout.WithBindingKeys(Kb());

            Assert.True(XmlEquivalence.AreEquivalent(
                "<gxAttribute AttID=\"var:7\" />", "<gxAttribute AttID=\"&amp;SomeVar\" />", options, out string diff), diff);
            Assert.False(XmlEquivalence.AreEquivalent(
                "<gxAttribute AttID=\"var:7\" />", "<gxAttribute AttID=\"&amp;OtherVar\" />", options, out _));
            // A variable never stands for an attribute key, although the shape rule alone accepts that pair.
            Assert.False(XmlEquivalence.AreEquivalent(
                "<gxAttribute AttID=\"att:7\" />", "<gxAttribute AttID=\"&amp;SomeVar\" />", options, out _));
        }

        [Fact]
        public void PostSaveLayout_GridColumnBoundByName_IsComparedByItsKey()
        {
            var options = XmlEquivalenceOptions.Layout.WithBindingKeys(Kb());

            Assert.True(XmlEquivalence.AreEquivalent(
                "<gxColumn ColAttId=\"att:102\" />", "<gxColumn ColAttId=\"AttrB\" />", options, out string diff), diff);
            Assert.False(XmlEquivalence.AreEquivalent(
                "<gxColumn ColAttId=\"att:101\" />", "<gxColumn ColAttId=\"AttrB\" />", options, out _));
        }

        [Fact]
        public void PostSaveLayout_ComboBoundByNameInItsCustomProperties_IsComparedByItsKeys()
        {
            var options = XmlEquivalenceOptions.Layout.WithBindingKeys(Kb());
            string requested = LayoutCombo("AttrA", "AttrA", "AttrB");

            Assert.True(XmlEquivalence.AreEquivalent(LayoutCombo("att:101", "att:101", "att:102"), requested, options, out string diff), diff);
            Assert.False(XmlEquivalence.AreEquivalent(LayoutCombo("att:101", "att:101", "att:101"), requested, options, out diff));
            Assert.Contains(CustomPropertiesPayload.AttributeName, diff);
            Assert.False(XmlEquivalence.AreEquivalent(LayoutCombo("att:101", "att:101", "att:102"),
                LayoutCombo("AttrA", "AttrA", "Missing"), options, out _));
            Assert.True(XmlEquivalence.AreEquivalent(LayoutCombo("var:7", "var:7", "att:102"),
                LayoutCombo("&SomeVar", "&SomeVar", "AttrB"), options, out diff), diff);
            Assert.False(XmlEquivalence.AreEquivalent(LayoutCombo("var:7", "var:9", "att:102"),
                LayoutCombo("&SomeVar", "&SomeVar", "AttrB"), options, out _));
            // The value is compared trimmed, as the payload comparison reads every value.
            Assert.True(XmlEquivalence.AreEquivalent(LayoutCombo("att:101", "att:101", "att:102"),
                LayoutCombo("AttrA", " AttrA ", "AttrB"), options, out diff), diff);
        }

        [Fact]
        public void CustomProperties_ANameAndAKeyAreComparedOnlyInAReferenceProperty()
        {
            Assert.False(XmlEquivalence.AreEquivalent(LayoutControl("att:101", "ControlType", "att:101"),
                LayoutControl("AttrA", "ControlType", "AttrA"), XmlEquivalenceOptions.Layout.WithBindingKeys(Kb()), out string diff));
            Assert.Contains(CustomPropertiesPayload.AttributeName, diff);
        }

        [Fact]
        public void CustomProperties_StrictComparison_UsesTheLookupButNeverTheShape()
        {
            string persistedVariable = LayoutControl("att:101", "ControlItemValues", "var:7");
            string variableByName = LayoutControl("att:101", "ControlItemValues", "&SomeVar");
            string persistedAttribute = LayoutControl("att:101", "ControlItemDescription", "att:102");
            string attributeByName = LayoutControl("att:101", "ControlItemDescription", "AttrB");
            var strictWithKb = XmlEquivalenceOptions.Strict.WithBindingKeys(Kb());

            // No-change detection resolves the names: a combo re-sent by name is no change, and a rebinding is one ...
            Assert.True(XmlEquivalence.AreEquivalent(persistedVariable, variableByName, strictWithKb, out string diff), diff);
            Assert.True(XmlEquivalence.AreEquivalent(persistedAttribute, attributeByName, strictWithKb, out diff), diff);
            Assert.False(XmlEquivalence.AreEquivalent(persistedVariable,
                LayoutControl("att:101", "ControlItemValues", "&OtherVar"), strictWithKb, out _));
            // ... and without a lookup that runs, a strict comparison keeps a name and a key different, as before.
            foreach (var strict in new[] { XmlEquivalenceOptions.Strict, XmlEquivalenceOptions.Strict.WithBindingKeys(CannotRun()) })
            {
                Assert.False(XmlEquivalence.AreEquivalent(persistedVariable, variableByName, strict, out _));
                Assert.False(XmlEquivalence.AreEquivalent(persistedAttribute, attributeByName, strict, out _));
            }
            // A Layout comparison whose lookup cannot run falls back to the shape here too.
            var layoutCannotRun = XmlEquivalenceOptions.Layout.WithBindingKeys(CannotRun());
            Assert.True(XmlEquivalence.AreEquivalent(persistedVariable, variableByName, layoutCannotRun, out diff), diff);
            Assert.True(XmlEquivalence.AreEquivalent(persistedAttribute, attributeByName, layoutCannotRun, out diff), diff);
        }

        [Fact]
        public void LookupThatCannotRun_FallsBackToTheShapeRule()
        {
            var layout = XmlEquivalenceOptions.Layout.WithBindingKeys(CannotRun());

            Assert.True(XmlEquivalence.AreEquivalent(PersistedCombo("att:1", "att:1", "att:2"), RequestedCombo, layout, out string diff), diff);
            Assert.True(XmlEquivalence.AreEquivalent(
                "<gxAttribute AttID=\"var:5\" />", "<gxAttribute AttID=\"&amp;SomeVar\" />", layout, out diff), diff);
            Assert.False(XmlEquivalence.AreEquivalent(
                "<gxAttribute AttID=\"var:5\" />", "<gxAttribute AttID=\"AttrA\" />", layout, out _));
        }

        [Fact]
        public void LookupThatThrows_IsTreatedAsUnavailable()
        {
            BindingKeyLookup throwing = (string name, out string key) => throw new InvalidOperationException("broken lookup");

            Assert.True(XmlEquivalence.AreEquivalent("<gxAttribute AttID=\"att:1\" />", "<gxAttribute AttID=\"AttrA\" />",
                XmlEquivalenceOptions.Layout.WithBindingKeys(throwing), out string diff), diff);
            Assert.False(XmlEquivalence.AreEquivalent("<gxAttribute AttID=\"att:1\" />", "<gxAttribute AttID=\"AttrA\" />",
                XmlEquivalenceOptions.Strict.WithBindingKeys(throwing), out _));
        }

        [Fact]
        public void StrictComparison_WithoutLookup_KeepsAnAttributeNameAndAKeyDifferent()
        {
            // No-change detection and pattern instances compare with Strict: taking any attribute name for any key
            // there would read a rebinding as "no change" and skip the write.
            Assert.False(XmlEquivalence.AreEquivalent("<gxAttribute AttID=\"att:101\" />", "<gxAttribute AttID=\"AttrB\" />", out _));
            Assert.False(XmlEquivalence.AreEquivalent("<gxAttribute AttID=\"att:101\" />", "<gxAttribute AttID=\"AttrA\" />", out _));
        }

        [Fact]
        public void StrictComparison_WithLookup_SeesARebindingByName()
        {
            var strict = XmlEquivalenceOptions.Strict.WithBindingKeys(Kb());

            Assert.True(XmlEquivalence.AreEquivalent(
                "<gxAttribute AttID=\"att:101\" />", "<gxAttribute AttID=\"AttrA\" />", strict, out string diff), diff);
            Assert.False(XmlEquivalence.AreEquivalent(
                "<gxAttribute AttID=\"att:101\" />", "<gxAttribute AttID=\"AttrB\" />", strict, out _));
            // By shape alone "&OtherVar" passes against "var:7", so a rebinding by name read as "no change".
            Assert.True(XmlEquivalence.AreEquivalent(
                "<gxAttribute AttID=\"var:7\" />", "<gxAttribute AttID=\"&amp;OtherVar\" />", out _));
            Assert.False(XmlEquivalence.AreEquivalent(
                "<gxAttribute AttID=\"var:7\" />", "<gxAttribute AttID=\"&amp;OtherVar\" />", strict, out _));
        }

        [Fact]
        public void WithBindingKeys_KeepsTheOtherOptions()
        {
            var layout = XmlEquivalenceOptions.Layout.WithBindingKeys(Kb());
            Assert.True(layout.IgnoreControlIds);
            Assert.True(layout.MatchBindingNameByShape);
            Assert.NotNull(layout.BindingKeys);

            var strict = XmlEquivalenceOptions.Strict.WithBindingKeys(Kb());
            Assert.False(strict.IgnoreControlIds);
            Assert.False(strict.MatchBindingNameByShape);
            Assert.NotNull(strict.BindingKeys);

            Assert.Same(XmlEquivalenceOptions.Layout, XmlEquivalenceOptions.Layout.WithBindingKeys(null));
            Assert.Null(XmlEquivalenceOptions.Layout.BindingKeys);
            Assert.False(XmlEquivalenceOptions.ImportedForm.MatchBindingNameByShape);
        }

        [Fact]
        public void PatchReRead_WebFormBoundByName_IsVerifiedThroughTheLookup()
        {
            string requested = Body(RequestedCombo);

            Assert.True(TextPersistenceVerifier.Evaluate(
                requested, Body(PersistedCombo("att:101", "att:101", "att:102")), null, "WebForm", Kb()).Matches);
            Assert.False(TextPersistenceVerifier.Evaluate(
                requested, Body(PersistedCombo("att:999", "att:101", "att:102")), null, "WebForm", Kb()).Matches);
        }

        [Fact]
        public void WriteReceipt_WebFormBoundByName_IsVerifiedThroughTheLookup()
        {
            // With no verifyMode the write receipt compares the text and then falls back to a strict XML comparison,
            // which read a form bound by name as unverified after the SDK had stored it.
            string requested = Body(RequestedCombo);
            string persisted = Body(PersistedCombo("att:101", "att:101", "att:102"));

            Assert.False(WriteService.EvaluatePersistedVerification(requested, persisted, false, null, null, "WebForm").Matches);
            Assert.True(WriteService.EvaluatePersistedVerification(requested, persisted, false, null, null, "WebForm", Kb()).Matches);
            Assert.False(WriteService.EvaluatePersistedVerification(
                requested, Body(PersistedCombo("att:999", "att:101", "att:102")), false, null, null, "WebForm", Kb()).Matches);
        }

        [Fact]
        public void Lookup_BuildsTheKeyTheSdkWrites_AndAsksOncePerName()
        {
            int attributeCalls = 0, variableCalls = 0;
            var lookup = LayoutBindingKeys.Create(
                name => { attributeCalls++; return name == "AttrA" ? 101 : (int?)null; },
                name => { variableCalls++; return name == "SomeVar" ? 7 : (int?)null; });

            Assert.True(lookup("AttrA", out string key));
            Assert.Equal("att:101", key);
            Assert.True(lookup("AttrA", out key));
            Assert.Equal("att:101", key);
            Assert.True(lookup("&SomeVar", out key));
            Assert.Equal("var:7", key);
            Assert.True(lookup("Missing", out key));
            Assert.Null(key);
            Assert.True(lookup("Missing", out key));
            Assert.Null(key);
            Assert.False(lookup("", out key));
            Assert.Null(key);

            Assert.Equal(2, attributeCalls);
            Assert.Equal(1, variableCalls);
        }

        [Fact]
        public void Lookup_ReportsThatItCouldNotRun_WhenAFinderThrows()
        {
            int calls = 0;
            var lookup = LayoutBindingKeys.Create(name => { calls++; throw new InvalidOperationException("no model"); }, name => null);

            Assert.False(lookup("AttrA", out string key));
            Assert.Null(key);
            Assert.False(lookup("AttrA", out key));
            Assert.Equal(1, calls);
        }

        [Fact]
        public void DeferredLookup_SearchesTheObjectOnlyWhenANameIsCompared_AndOnce()
        {
            int searches = 0;
            var lookup = LayoutBindingKeys.Deferred(() => { searches++; return null; });

            Assert.Equal(0, searches);
            Assert.False(lookup("AttrA", out string key));
            Assert.Null(key);
            Assert.False(lookup("&SomeVar", out key));
            Assert.Equal(1, searches);
            Assert.Null(LayoutBindingKeys.Deferred(null));
            Assert.Null(LayoutBindingKeys.For(null));
        }

        // The SDK-bound call sites need a Knowledge Base, so their wiring is pinned by shape; the live proof covers them.
        [Fact]
        public void WriteVerifications_PassTheObjectsLookup()
        {
            string visual = SourceAssert.NormaliseNewlines(RepoSource.WithoutComments(
                RepoSource.Read("src", "GxMcp.Worker", "Services", "WriteService.VisualWrite.cs")));
            Assert.Equal(1, SourceAssert.Count(visual,
                "XmlEquivalenceOptions.Layout.WithBindingKeys(LayoutBindingKeys.For(refreshedObj ?? obj))"));
            Assert.Equal(1, SourceAssert.Count(visual,
                "XmlEquivalenceOptions.Strict.WithBindingKeys(LayoutBindingKeys.For(obj))"));

            string patch = SourceAssert.NormaliseNewlines(RepoSource.WithoutComments(
                RepoSource.Read("src", "GxMcp.Worker", "Services", "PatchService.cs")));
            Assert.Equal(1, SourceAssert.Count(patch,
                "LayoutBindingKeys.Deferred(() => _objectService.FindObject(target, typeFilter))"));
            Assert.Equal(1, SourceAssert.Count(patch,
                "TextPersistenceVerifier.Evaluate(expectedSource, persistedSource, verifyMode, partName, bindingKeys)"));

            string receipt = SourceAssert.NormaliseNewlines(RepoSource.WithoutComments(
                RepoSource.Read("src", "GxMcp.Worker", "Services", "WriteService.PatchUtils.cs")));
            Assert.Equal(1, SourceAssert.Count(receipt,
                "LayoutBindingKeys.Deferred(() => _objectService.FindObject(target, typeFilter))"));
            Assert.Equal(1, SourceAssert.Count(receipt,
                "verificationReadFailure, verifyMode, isDryRun, requireObjectSave, bindingKeys)"));
            Assert.Equal(1, SourceAssert.Count(receipt,
                "EvaluatePersistedVerification(requested, actual, truncated, readFailure, verifyMode, part, bindingKeys)"));
            Assert.Equal(1, SourceAssert.Count(receipt,
                "XmlEquivalentWhenApplicable(persisted, requested, bindingKeys)"));
        }
    }
}
