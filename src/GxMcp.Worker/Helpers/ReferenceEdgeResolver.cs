using System;
using System.Collections.Generic;
using Artech.Architecture.Common.Objects;
using GxMcp.Worker.Models;
using GxMcp.Worker.Services;

namespace GxMcp.Worker.Helpers
{
    /// <summary>
    /// Metadata resolved for a reference edge (<c>reference.From</c> or <c>reference.To</c>),
    /// sourced from <see cref="SearchIndex"/> first and falling back to
    /// <c>kb.DesignModel.Objects.Get</c> only on cache miss or when required fields are absent.
    /// </summary>
    internal sealed class ResolvedReferenceEdge
    {
        public string EntityKey { get; set; }
        public string Name { get; set; }
        public string Type { get; set; }
        public string Description { get; set; }
        public string Guid { get; set; }
        public string QualifiedName { get; set; }
        public bool FromIndex { get; set; }
        public SearchIndex.IndexEntry IndexEntry { get; set; }
        public KBObject SdkObject { get; set; }
    }

    /// <summary>
    /// Shared index-first resolver for SDK reference edges (<c>reference.From</c> / <c>reference.To</c>).
    /// Eliminates redundant synchronous <c>kb.DesignModel.Objects.Get</c> calls on the foreground STA
    /// thread whenever the referenced entity is already cached in <see cref="SearchIndex"/>.
    /// </summary>
    internal static class ReferenceEdgeResolver
    {
        internal static string SafeKeyText(object rawEntityKey)
        {
            if (rawEntityKey == null) return null;
            if (rawEntityKey is string s) return s;
            try { return rawEntityKey.ToString(); }
            catch { return null; }
        }

        /// <summary>
        /// Projects each reference to its target key, reading the key inside a per-item guard: a reference
        /// whose key getter throws is skipped instead of aborting the whole enumeration.
        /// </summary>
        internal static IEnumerable<TKey> SelectTargetKeys<TReference, TKey>(
            IEnumerable<TReference> references,
            Func<TReference, TKey> selectKey)
        {
            if (references == null || selectKey == null) yield break;

            foreach (var reference in references)
            {
                TKey key;
                try { key = selectKey(reference); }
                catch { continue; }
                yield return key;
            }
        }

        internal static string GetQualifiedName(SearchIndex.IndexEntry entry)
        {
            if (entry == null) return null;
            string qualified = TextSelectorParser.QualifiedName(entry);
            return !string.IsNullOrWhiteSpace(qualified) ? qualified : entry.Name;
        }

        internal static string GetQualifiedName(KBObject obj)
        {
            if (obj == null) return null;
            try
            {
                dynamic value = obj;
                string qualified = value.QualifiedName?.ToString();
                if (!string.IsNullOrWhiteSpace(qualified)) return qualified;
            }
            catch { }
            return obj.Name;
        }

        /// <summary>
        /// Attempts to resolve reference-edge metadata purely from <see cref="SearchIndex"/> in O(1)
        /// via <see cref="SearchIndex.FindByEntityKey"/>. Returns null on cache miss or incomplete entry.
        /// </summary>
        internal static ResolvedReferenceEdge TryResolveFromIndex(
            SearchIndex index,
            string entityKeyText,
            bool requireGuid = false)
        {
            if (index == null || string.IsNullOrWhiteSpace(entityKeyText)) return null;
            var entry = index.FindByEntityKey(entityKeyText);
            if (entry == null || string.IsNullOrEmpty(entry.Name)) return null;
            if (requireGuid && string.IsNullOrWhiteSpace(entry.Guid)) return null;

            return new ResolvedReferenceEdge
            {
                EntityKey = entityKeyText,
                Name = entry.Name,
                Type = entry.Type,
                Description = entry.Description,
                Guid = entry.Guid,
                QualifiedName = GetQualifiedName(entry),
                FromIndex = true,
                IndexEntry = entry
            };
        }

        /// <summary>
        /// Resolves reference-edge metadata from <see cref="SearchIndex"/> first, invoking
        /// <paramref name="sdkGet"/> only on cache miss or when a required field is missing.
        /// </summary>
        internal static ResolvedReferenceEdge Resolve(
            SearchIndex index,
            string entityKeyText,
            Func<KBObject> sdkGet,
            bool requireGuid = false)
        {
            var fromIndex = TryResolveFromIndex(index, entityKeyText, requireGuid);
            if (fromIndex != null) return fromIndex;

            if (sdkGet == null) return null;
            KBObject obj = null;
            try { obj = sdkGet(); }
            catch { return null; }
            if (obj == null) return null;

            return FromSdkObject(entityKeyText, obj);
        }

        /// <summary>
        /// Resolves reference-edge metadata from <see cref="SearchIndex"/> first, falling back to
        /// <c>kb.DesignModel.Objects.Get(rawEntityKey)</c> only on cache miss.
        /// </summary>
        internal static ResolvedReferenceEdge ResolveMetadata(
            SearchIndex index,
            dynamic kb,
            object rawEntityKey,
            string entityKeyText = null,
            bool requireGuid = false)
        {
            string keyText = !string.IsNullOrWhiteSpace(entityKeyText)
                ? entityKeyText
                : SafeKeyText(rawEntityKey);

            var fromIndex = TryResolveFromIndex(index, keyText, requireGuid);
            if (fromIndex != null) return fromIndex;

            if (kb == null || rawEntityKey == null) return null;
            KBObject obj = null;
            try { obj = kb.DesignModel.Objects.Get((dynamic)rawEntityKey) as KBObject; }
            catch { return null; }
            if (obj == null) return null;

            return FromSdkObject(keyText, obj);
        }

        /// <summary>
        /// Resolves only the object name for a reference edge, checking <see cref="SearchIndex"/>
        /// first and invoking <paramref name="sdkNameGet"/> only on cache miss.
        /// </summary>
        internal static string ResolveName(
            SearchIndex index,
            string entityKeyText,
            Func<string> sdkNameGet)
        {
            var fromIndex = TryResolveFromIndex(index, entityKeyText);
            if (fromIndex != null) return fromIndex.Name;

            if (sdkNameGet == null) return null;
            try { return sdkNameGet(); }
            catch { return null; }
        }

        /// <summary>
        /// Convenience overload for name-only callers backed by a live <c>KnowledgeBase</c>.
        /// </summary>
        internal static string ResolveName(
            SearchIndex index,
            dynamic kb,
            object rawEntityKey,
            string entityKeyText = null)
        {
            string keyText = !string.IsNullOrWhiteSpace(entityKeyText)
                ? entityKeyText
                : SafeKeyText(rawEntityKey);

            return ResolveName(index, keyText, () =>
            {
                if (kb == null || rawEntityKey == null) return null;
                var obj = kb.DesignModel.Objects.Get((dynamic)rawEntityKey);
                return obj != null ? (string)obj.Name : null;
            });
        }

        private static ResolvedReferenceEdge FromSdkObject(string entityKeyText, KBObject obj)
        {
            string typeName = null;
            try { typeName = obj.TypeDescriptor?.Name; } catch { }
            string description = null;
            try { description = obj.Description; } catch { }
            string guid = null;
            try { guid = obj.Guid.ToString(); } catch { }

            return new ResolvedReferenceEdge
            {
                EntityKey = entityKeyText,
                Name = obj.Name,
                Type = typeName,
                Description = description,
                Guid = guid,
                QualifiedName = GetQualifiedName(obj),
                FromIndex = false,
                SdkObject = obj
            };
        }
    }
}
