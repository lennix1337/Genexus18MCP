using System;
using Newtonsoft.Json.Linq;

namespace GxMcp.Worker.Helpers
{
    /// <summary>
    /// Issue #1174: a KB often has a Domain and an Attribute with the same name. A variable
    /// created with <c>basedOn=Name</c> binds the Domain; when the Attribute has another type
    /// or size, values are silently truncated at runtime. This builds the warning that names
    /// both shapes and the <c>basedOnAttribute</c> alternative.
    /// </summary>
    internal static class DomainAttributeShadow
    {
        /// <summary>
        /// Null when the shapes agree. Otherwise a JObject with a <c>code</c>, a <c>message</c>
        /// and both shapes. The shapes are compared as type name, length and decimals.
        /// </summary>
        internal static JObject Warning(string name,
            string domainType, int domainLength, int domainDecimals,
            string attributeType, int attributeLength, int attributeDecimals)
        {
            string domainShape = Shape(domainType, domainLength, domainDecimals);
            string attributeShape = Shape(attributeType, attributeLength, attributeDecimals);
            if (string.Equals(domainShape, attributeShape, StringComparison.OrdinalIgnoreCase)) return null;

            return new JObject
            {
                ["code"] = "DomainShadowsAttribute",
                ["name"] = name,
                ["domainType"] = domainShape,
                ["attributeType"] = attributeShape,
                ["message"] = $"basedOn='{name}' bound the Domain ({domainShape}), but an Attribute with the same name is {attributeShape}. "
                    + "The variable follows the Domain shape, so values taken from the Attribute can be cut or rejected when the Domain is narrower. "
                    + $"If the Attribute was meant, recreate the variable with basedOnAttribute={name}."
            };
        }

        private static string Shape(string type, int length, int decimals) =>
            decimals > 0 ? $"{type}({length},{decimals})" : $"{type}({length})";
    }
}
