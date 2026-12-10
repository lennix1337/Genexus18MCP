using System;
using System.Collections.Generic;
using System.Globalization;
using Artech.Architecture.Common.Objects;

namespace GxMcp.Worker.Helpers
{
    /// <summary>
    /// Issue #1171: resolves a binding a WebForm names to the key the SDK stores for it, the way the WebForm save
    /// resolves it (AttributeVariableConverter.GetAttVarByName): "&amp;name" is a variable of the object, compared without
    /// case, and any other name is an attribute of the Knowledge Base. The key is "att:&lt;id&gt;" or "var:&lt;id&gt;", the
    /// form the SDK writes back into the layout.
    /// </summary>
    internal static class LayoutBindingKeys
    {
        /// <summary>A lookup over the attributes of the Knowledge Base and the variables of <paramref name="obj"/>.</summary>
        internal static BindingKeyLookup For(KBObject obj)
            => obj == null ? null : Create(name => AttributeId(obj, name), name => VariableId(obj, name));

        /// <summary>
        /// A lookup that finds its object the first time a named binding is compared, so a write whose layout
        /// names no binding pays nothing. When the object cannot be found the lookup reports that it could not run.
        /// </summary>
        internal static BindingKeyLookup Deferred(Func<KBObject> findObject)
        {
            if (findObject == null) return null;
            BindingKeyLookup inner = null;
            bool searched = false;
            return (string name, out string key) =>
            {
                if (!searched)
                {
                    searched = true;
                    try { inner = For(findObject()); }
                    catch (Exception) { inner = null; }
                }
                key = null;
                return inner != null && inner(name, out key);
            };
        }

        /// <summary>
        /// The lookup over two id finders. A finder returns the id, null when there is no attribute or variable of that
        /// name, and throws when it cannot tell; a throw makes the lookup report that it could not run, so the comparison
        /// falls back to its rule by shape. Each name is looked up once.
        /// </summary>
        internal static BindingKeyLookup Create(Func<string, int?> attributeId, Func<string, int?> variableId)
        {
            if (attributeId == null) throw new ArgumentNullException(nameof(attributeId));
            if (variableId == null) throw new ArgumentNullException(nameof(variableId));
            var resolved = new Dictionary<string, string>(StringComparer.Ordinal);
            var unavailable = new HashSet<string>(StringComparer.Ordinal);
            return (string name, out string key) =>
            {
                key = null;
                if (string.IsNullOrEmpty(name)) return false;
                if (resolved.TryGetValue(name, out key)) return true;
                if (unavailable.Contains(name)) return false;
                bool variable = name[0] == '&';
                int? id;
                try { id = variable ? variableId(name.Substring(1)) : attributeId(name); }
                catch (Exception)
                {
                    unavailable.Add(name);
                    key = null;
                    return false;
                }
                key = id.HasValue ? (variable ? "var:" : "att:") + id.Value.ToString(CultureInfo.InvariantCulture) : null;
                resolved[name] = key;
                return true;
            };
        }

        private static int? AttributeId(KBObject obj, string name)
        {
            var model = obj.Model ?? throw new InvalidOperationException("The object has no model.");
            var attribute = global::Artech.Genexus.Common.Objects.Attribute.Get(model, name);
            return attribute == null ? (int?)null : attribute.Key.Id;
        }

        private static int? VariableId(KBObject obj, string name)
        {
            if (!GxMcp.Worker.Structure.PartAccessor.HasReadableVariablesCollection(obj))
                throw new InvalidOperationException("The object has no readable variables.");
            foreach (var variable in GxMcp.Worker.Structure.PartAccessor.GetVariables(obj))
            {
                if (variable?.Name != null && variable.Name.Equals(name, StringComparison.InvariantCultureIgnoreCase))
                    return variable.Id;
            }
            return null;
        }
    }
}
