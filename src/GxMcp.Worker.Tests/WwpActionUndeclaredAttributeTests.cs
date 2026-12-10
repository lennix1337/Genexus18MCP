using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Xml.Linq;
using GxMcp.Worker.Helpers;
using GxMcp.Worker.Services;
using Newtonsoft.Json.Linq;
using Xunit;

namespace GxMcp.Worker.Tests
{
    // Issue #1146 item 4: genexus_wwp stored visibleWhen as an action's visibleCondition, which no WorkWithPlus release
    // declares (16.1.2 to 16.2.2 checked: an action has condition, which enables it, and the responsive cellVisible_*
    // flags). The dry run accepted it and the write then refused it, or the native route handed it to the SDK.
    public class WwpActionUndeclaredAttributeTests
    {
        // The declared attributes of the action types as the installed WorkWithPlus specifications have them (an
        // excerpt): no action type declares visibleCondition; tables and grids keep childrenOrderedList.
        private sealed class FakeWwpSpec : IPatternSpecView
        {
            private static readonly string[] ActionAttributes =
            {
                "name", "caption", "condition", "tooltip", "buttonClass", "fontIcon", "image", "imageType",
                "multiRowSelection", "confirm", "confirmMessage", "confirmTitle", "gxobject", "popup",
                "cellVisible_E", "cellVisible_S", "cellVisible_M", "cellVisible_L", "childrenOrderedList"
            };

            private readonly Dictionary<string, string[]> _attributes = new Dictionary<string, string[]>
            {
                ["Instance"] = new[] { "childrenOrderedList", "type" },
                ["GeneralTable"] = new[] { "name", "type", "childrenOrderedList", "visibleCondition" },
                ["Grid"] = new[] { "name", "controlName", "childrenOrderedList" },
                ["ActionGroup"] = new[] { "name", "caption", "childrenOrderedList" },
                ["UserAction"] = ActionAttributes,
                ["StandardAction"] = ActionAttributes
            };

            private readonly Dictionary<string, string> _children = new Dictionary<string, string>
            {
                ["Instance/table"] = "GeneralTable",
                ["Instance/grid"] = "Grid",
                ["GeneralTable/userAction"] = "UserAction",
                ["GeneralTable/standardAction"] = "StandardAction",
                ["Grid/actionGroup"] = "ActionGroup",
                ["ActionGroup/userAction"] = "UserAction"
            };

            public string RootType() => "Instance";
            public string ChildType(string parentType, string childName) =>
                _children.TryGetValue(parentType + "/" + childName, out string type) ? type : null;
            public IReadOnlyCollection<string> AttributeNames(string typeName) =>
                _attributes.TryGetValue(typeName, out string[] names) ? new HashSet<string>(names) : null;
        }

        private static XDocument Copy(XDocument document) => XDocument.Parse(document.ToString(SaveOptions.DisableFormatting));

        [Fact]
        public void UpdateAction_VisibleWhen_IntroducesAnUndeclaredVisibleCondition()
        {
            var before = XDocument.Parse("<instance><grid><actionGroup name='A'><userAction name='Retry'/></actionGroup></grid></instance>");
            XDocument after = Copy(before);
            JObject mutation = WwpActionService.Apply(after, "update_action", new JObject
            {
                ["group"] = "A", ["actionName"] = "Retry", ["visibleWhen"] = "&Show"
            }, null);
            Assert.Null(mutation["error"]);

            List<DiscardedAttribute> introduced = WwpActionService.IntroducedUndeclaredAttributes(before, after, new FakeWwpSpec());

            DiscardedAttribute single = Assert.Single(introduced);
            Assert.Equal("userAction", single.Element);
            Assert.Equal("visibleCondition", single.Attribute);
            Assert.Equal("&Show", single.Value);
            Assert.Contains("no visibility condition", PatternSdkAttributeCheck.ActionConditionHint(introduced));
        }

        [Fact]
        public void EnabledWhen_StoresTheDeclaredCondition_AndIntroducesNothing()
        {
            var before = XDocument.Parse("<instance><grid><actionGroup name='A'><userAction name='Retry'/></actionGroup></grid></instance>");
            XDocument after = Copy(before);
            WwpActionService.Apply(after, "update_action", new JObject
            {
                ["group"] = "A", ["actionName"] = "Retry", ["enabledWhen"] = "&Allowed", ["buttonClass"] = "ButtonPrimary"
            }, null);

            Assert.Equal("&Allowed", (string)after.Descendants("userAction").Single().Attribute("condition"));
            Assert.Empty(WwpActionService.IntroducedUndeclaredAttributes(before, after, new FakeWwpSpec()));
        }

        [Fact]
        public void AddUserAction_VisibleWhen_IsRefusedInTheFormContainerToo()
        {
            var before = XDocument.Parse("<instance><table name='TableActions'><standardAction name='Cancel' caption='Cancel'/></table></instance>");
            XDocument after = Copy(before);
            JObject mutation = WwpActionService.Apply(after, "add_user_action", new JObject
            {
                ["containerName"] = "TableActions", ["actionName"] = "Export", ["caption"] = "Export", ["visibleWhen"] = "&Show"
            }, null);
            Assert.Null(mutation["error"]);

            DiscardedAttribute single = Assert.Single(WwpActionService.IntroducedUndeclaredAttributes(before, after, new FakeWwpSpec()));
            Assert.Equal("userAction", single.Element);
            Assert.Equal("visibleCondition", single.Attribute);
            Assert.Equal("/instance/table[1]/userAction[1]", single.ElementPath);
        }

        [Fact]
        public void AnAttributeTheInstanceAlreadyCarried_IsNotThisOperations_EvenWhenItsElementMoves()
        {
            // An action inserted first shifts the old one from userAction[1] to userAction[2]; its undeclared attribute
            // is the same one, so the operation introduces only what it wrote.
            var before = XDocument.Parse("<instance><table name='TableActions'><userAction name='Old' caption='Old' legacy='x'/></table></instance>");
            XDocument after = Copy(before);
            WwpActionService.Apply(after, "add_user_action", new JObject
            {
                ["containerName"] = "TableActions", ["actionName"] = "New", ["caption"] = "New", ["position"] = 0
            }, null);
            Assert.Equal(new[] { "New", "Old" }, after.Descendants("userAction").Select(e => (string)e.Attribute("name")));

            Assert.Empty(WwpActionService.IntroducedUndeclaredAttributes(before, after, new FakeWwpSpec()));

            // A second copy of the same undeclared value is new, and so is the visibleCondition written next to it.
            after.Descendants("userAction").First().SetAttributeValue("legacy", "x");
            after.Descendants("userAction").First().SetAttributeValue("visibleCondition", "&Show");
            List<DiscardedAttribute> introduced = WwpActionService.IntroducedUndeclaredAttributes(before, after, new FakeWwpSpec());
            Assert.Equal(new[] { "legacy", "visibleCondition" }, introduced.Select(d => d.Attribute).OrderBy(a => a, StringComparer.Ordinal));
        }

        // What the instance already carried is matched by element name, attribute and value: the same attribute with
        // another value, or on another element, is this operation's (the save would drop that copy as well).
        [Fact]
        public void ACarriedAttribute_WithAnotherValueOrOnAnotherElement_IsThisOperations()
        {
            var spec = new FakeWwpSpec();

            var before = XDocument.Parse("<instance><table name='TableActions'><userAction name='A' caption='A' legacy='x'/></table></instance>");
            XDocument changed = Copy(before);
            changed.Descendants("userAction").Single().SetAttributeValue("legacy", "y");
            DiscardedAttribute newValue = Assert.Single(WwpActionService.IntroducedUndeclaredAttributes(before, changed, spec));
            Assert.Equal("y", newValue.Value);

            before = XDocument.Parse("<instance><table name='TableActions' legacy='x'><userAction name='A' caption='A'/></table></instance>");
            XDocument moved = Copy(before);
            moved.Root.Element("table").SetAttributeValue("legacy", null);
            moved.Descendants("userAction").Single().SetAttributeValue("legacy", "x");
            DiscardedAttribute otherElement = Assert.Single(WwpActionService.IntroducedUndeclaredAttributes(before, moved, spec));
            Assert.Equal("userAction", otherElement.Element);
        }

        [Fact]
        public void VisibleCondition_StaysAllowedWhereTheSpecificationDeclaresIt()
        {
            var before = XDocument.Parse("<instance><table name='TableExtra'/></instance>");
            XDocument after = Copy(before);
            after.Root.Element("table").SetAttributeValue("visibleCondition", "&Answer = 'Y'");

            Assert.Empty(WwpActionService.IntroducedUndeclaredAttributes(before, after, new FakeWwpSpec()));
        }

        [Fact]
        public void WithoutTheSpecification_NothingIsRefusedBeforeTheWrite()
        {
            var before = XDocument.Parse("<instance><grid><actionGroup name='A'><userAction name='Retry'/></actionGroup></grid></instance>");
            XDocument after = Copy(before);
            after.Descendants("userAction").Single().SetAttributeValue("visibleCondition", "&Show");

            Assert.Empty(WwpActionService.IntroducedUndeclaredAttributes(before, after, null));
        }

        [Fact]
        public void List_ShowsVisibleConditionOnlyOnAnActionThatHoldsOne()
        {
            var document = XDocument.Parse("<instance><table name='TableActions'>" +
                "<userAction name='Plain' caption='Plain' condition='&amp;Allowed'/>" +
                "<userAction name='Held' caption='Held' visibleCondition='&amp;Show'/>" +
                "</table></instance>");
            MethodInfo project = typeof(WwpActionService).GetMethod("Project", BindingFlags.Static | BindingFlags.NonPublic);
            var catalog = (JObject)project.Invoke(null, new object[] { document });
            JArray actions = (JArray)catalog["formContainers"]![0]!["actions"]!;

            Assert.Null(actions[0]!["visibleCondition"]);
            Assert.Equal("&Allowed", actions[0]!["condition"]?.ToString());
            Assert.Equal("&Show", actions[1]!["visibleCondition"]?.ToString());
        }

        // Both write routes must refuse before their dry run answers: the generic route (update_action, add_grid_action,
        // move_action, ...) after its structural preflight, and add_user_action before its native SDK save.
        [Fact]
        public void BothActionRoutes_RefuseUndeclaredAttributesBeforeTheirDryRun()
        {
            string service = File.ReadAllText(FindWorkerServiceFile("WwpActionService.cs"));
            int genericCheck = service.IndexOf("RefuseUndeclaredAttributes(target, operation, instance, beforeDocument, afterDocument)", StringComparison.Ordinal);
            int genericPreview = service.IndexOf("return McpResponse.Ok(target: target, code: \"DryRun\"", StringComparison.Ordinal);
            int genericWrite = service.IndexOf("string writeRaw = _write.WriteObject(target, new JObject", StringComparison.Ordinal);
            Assert.True(genericCheck > 0, "the generic route does not call RefuseUndeclaredAttributes");
            Assert.True(genericPreview > genericCheck && genericWrite > genericCheck, "the generic route refuses after its dry run or write");

            string form = File.ReadAllText(FindWorkerServiceFile("WwpActionService.FormActions.cs"));
            int formCheck = form.IndexOf("RefuseUndeclaredAttributes(target, \"add_user_action\", instance, beforeDocument, previewDocument)", StringComparison.Ordinal);
            int formPreview = form.IndexOf("if (dryRun)", StringComparison.Ordinal);
            Assert.True(formCheck > 0, "add_user_action does not call RefuseUndeclaredAttributes");
            Assert.True(formPreview > formCheck, "add_user_action refuses after its dry run");
        }

        private static string FindWorkerServiceFile(string fileName)
        {
            var dir = new DirectoryInfo(AppDomain.CurrentDomain.BaseDirectory);
            while (dir != null)
            {
                string candidate = Path.Combine(dir.FullName, "src", "GxMcp.Worker", "Services", fileName);
                if (File.Exists(candidate)) return candidate;
                dir = dir.Parent;
            }
            throw new FileNotFoundException("Could not locate " + fileName + " starting from " + AppDomain.CurrentDomain.BaseDirectory);
        }
    }
}
