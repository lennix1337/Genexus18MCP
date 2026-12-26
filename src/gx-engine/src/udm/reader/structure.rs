//! Structure sources of SDTs, Transactions and Data Providers, and the root/nested SDT level indexes.

use super::*;

impl UdmReader {
    pub(super) fn data_provider_output(
        &self,
        record: &ModelEntityVersionRecord,
        resolver: &EntityTypeResolver,
        targets: &BTreeMap<(i32, i32), Target>,
    ) -> Result<(SourcePart, ObjectId), String> {
        use crate::csharp::data_provider::{DataProviderOutput, OUTPUT_PART, output_reference};
        let version = self
            .client
            .get_entity_version(
                record.entity_type_id,
                record.entity_id,
                record.entity_version_id,
            )?
            .ok_or("DataProvider active version is missing")?;
        let id = output_reference(version.properties.as_deref())?;
        let ty = resolver.object_type_id(ObjectKind::StructuredDataType)?;
        let target = targets
            .get(&(ty, id))
            .ok_or_else(|| format!("DataProvider output SDT {id} is not in this model"))?;
        let data_type = match self.root_collection_of(id, targets, resolver)? {
            Some(root) => DataType::BaseCollection {
                schema: format!("{}_{}", root.name, root.item),
                item: root.item,
                namespace: root
                    .namespace
                    .ok_or("DataProvider output collection namespace is missing")?,
            },
            None => DataType::Record {
                schema: target.name.clone(),
            },
        };
        let output = DataProviderOutput {
            name: target.name.clone(),
            data_type,
        };
        Ok((
            SourcePart {
                name: OUTPUT_PART.into(),
                source: serde_json::to_string(&output).map_err(|e| e.to_string())?,
            },
            target.id.clone(),
        ))
    }

    /// Holds the decoded structure of an SDT in place of its raw `STRUCTURE` text. A refusal sets the
    /// object's refusal, naming the SDT and the node, and holds no part: the emitter never reads a
    /// structure it could not prove.
    /// The XML namespace the SDK writes on an SDT's classes: the SDT's stored `ExternalNamespace` when it
    /// stores a non-empty one, else the Knowledge Base's name; `None` when neither is read.
    fn cached_kb_name(&self) -> Option<String> {
        self.knowledge_base_name
            .get_or_init(|| self.client.knowledge_base_name().ok().flatten())
            .clone()
    }

    pub(super) fn sdt_xml_namespace(&self, record: &ModelEntityVersionRecord) -> Option<String> {
        let external = self
            .client
            .get_entity_version(
                record.entity_type_id,
                record.entity_id,
                record.entity_version_id,
            )
            .ok()
            .flatten()
            .and_then(|rec| rec.properties)
            .and_then(|raw| stored_variables::named_property(&raw, "ExternalNamespace").ok())
            .flatten()
            .filter(|namespace| !namespace.is_empty());
        external.or_else(|| self.cached_kb_name())
    }

    pub(super) fn held_sdt_structure(
        &self,
        object: &mut KbObject,
        structure: &EntityVersionCompositionRecord,
        stored: String,
        targets: &BTreeMap<(i32, i32), Target>,
        resolver: &EntityTypeResolver,
        xml_namespace: Option<&str>,
    ) -> Option<String> {
        let sdt_type = resolver.object_type_id(ObjectKind::StructuredDataType).ok();
        let lookup_error: std::cell::RefCell<Option<String>> = std::cell::RefCell::new(None);
        let sdt_name = |id: i32| {
            match self.root_collection_of(id, targets, resolver) {
                Ok(Some(_)) => return None,
                Ok(None) => {}
                Err(error) => {
                    let mut slot = lookup_error.borrow_mut();
                    if slot.is_none() {
                        *slot = Some(error);
                    }
                    return None;
                }
            }
            sdt_type
                .and_then(|ty| targets.get(&(ty, id)))
                .map(|target| target.name.clone())
        };
        let domain_type_id = resolver.object_type_id(ObjectKind::Domain).ok();
        let domain_type_of =
            |id: i32| domain_type_id.and_then(|ty| self.domain_type(ty, id, targets));
        let sdt = object.name.clone();
        let decoded = self
            .sdt_structure_source(structure, &stored, &sdt_name, &domain_type_of, &sdt)
            .and_then(|decoded| {
                let json = decoded.to_portable_json_in(xml_namespace)?;
                Ok((json, decoded.sdt_entity_ids, decoded.domain_entity_ids))
            });
        if let Some(error) = lookup_error.into_inner() {
            object.refusal.get_or_insert(format!("STRUCTURE: {error}"));
            return None;
        }
        match decoded {
            Ok((json, sdt_ids, domain_ids)) => {
                for id in sdt_ids {
                    if let Some(target) = sdt_type.and_then(|ty| targets.get(&(ty, id))) {
                        let reference = Reference {
                            kind: ReferenceKind::Uses,
                            target: target.id.clone(),
                        };
                        if !object.references.contains(&reference) {
                            object.references.push(reference);
                        }
                    }
                }
                for id in domain_ids {
                    if let Some(target) = domain_type_id.and_then(|ty| targets.get(&(ty, id))) {
                        let reference = Reference {
                            kind: ReferenceKind::BasedOn,
                            target: target.id.clone(),
                        };
                        if !object.references.contains(&reference) {
                            object.references.push(reference);
                        }
                    }
                }
                Some(json)
            }
            Err(error) => {
                object.refusal.get_or_insert(format!("STRUCTURE: {error}"));
                None
            }
        }
    }

    /// Holds the portable structure of a Transaction in place of its raw `STRUCTURE` text. The stored form
    /// names each attribute by the entity id of its Attribute object, so the names are the model's targets.
    /// A refusal sets the object's refusal, naming the Transaction and the element, and holds no part.
    ///
    /// Only the native `Level` document is decoded. Any other well-formed text is held unchanged, as this
    /// reader always held it, and the physical-schema stage refuses it by name if it is not a Transaction
    /// structure.
    pub(super) fn held_transaction_structure(
        &self,
        object: &mut KbObject,
        stored: String,
        targets: &BTreeMap<(i32, i32), Target>,
        resolver: &EntityTypeResolver,
    ) -> Option<String> {
        let transaction = object.name.clone();
        let parsed = match stored_transaction::parse_structure(&stored, &transaction) {
            stored_transaction::ParsedStructure::NonNative => return Some(stored),
            stored_transaction::ParsedStructure::Invalid(error) => {
                object.refusal.get_or_insert(format!("STRUCTURE: {error}"));
                return None;
            }
            stored_transaction::ParsedStructure::Native(parsed) => parsed,
        };
        let attribute_type = resolver.object_type_id(ObjectKind::Attribute).ok();
        let attribute_name = |id: i32| {
            attribute_type
                .and_then(|ty| targets.get(&(ty, id)))
                .map(|target| target.name.clone())
        };

        // Prefetch referenced Attribute properties in breadth-first waves (direct attributes first,
        // then unseen SuperTypeKey ancestors of untyped attributes) using properties-only batch
        // queries, and memoize each parsed AttributeRow so each row's XML is parsed once.
        let mut attribute_rows: BTreeMap<i32, Result<stored_variables::AttributeRow, String>> =
            BTreeMap::new();
        if let Some(ty) = attribute_type {
            let mut visited: BTreeSet<i32> = BTreeSet::new();
            let mut frontier: Vec<i32> = parsed.attribute_ids();
            while !frontier.is_empty() {
                let mut wave_ids: Vec<(i32, (i32, i32, i32))> = Vec::new();
                for id in std::mem::take(&mut frontier) {
                    if !visited.insert(id) {
                        continue;
                    }
                    match targets.get(&(ty, id)) {
                        Some(target) => {
                            wave_ids
                                .push((id, (target.entity_type_id, id, target.entity_version_id)));
                        }
                        None => {
                            attribute_rows.insert(
                                id,
                                Err("its Attribute object is not in the catalog".to_string()),
                            );
                        }
                    }
                }
                if wave_ids.is_empty() {
                    break;
                }
                let keys: Vec<(i32, i32, i32)> = wave_ids.iter().map(|(_, key)| *key).collect();
                let fetched = match self.client.get_entity_version_properties_batch(&keys) {
                    Ok(fetched) => fetched,
                    Err(error) => {
                        for (id, _) in wave_ids {
                            attribute_rows.insert(id, Err(error.clone()));
                        }
                        break;
                    }
                };
                for (id, key) in wave_ids {
                    let parsed_row =
                        match fetched.get(&key) {
                            None => Err("its Attribute row is not stored at the composed version"
                                .to_string()),
                            Some(None) => Err("its Attribute row stores no properties".to_string()),
                            Some(Some(properties)) => stored_variables::attribute_row(properties),
                        };
                    if let Ok(ref row) = parsed_row
                        && row.data_type.is_none()
                        && let Some(super_id) = row.super_type_key
                        && !visited.contains(&super_id)
                    {
                        frontier.push(super_id);
                    }
                    attribute_rows.insert(id, parsed_row);
                }
            }
        }

        // An attribute's row is read at the version the model serves, and decoded by the attribute allowlist.
        // Every other attribute the type or the link needs is read the same way; none falls back to an older
        // version, so a missing or unreadable row refuses the Transaction.
        let attribute_row_of = |id: i32| -> Result<stored_variables::AttributeRow, String> {
            if let Some(cached) = attribute_rows.get(&id) {
                return cached.clone();
            }
            if attribute_type.is_none() {
                return Err("the Attribute object type is not in this Knowledge Base".to_string());
            }
            Err("its Attribute object is not in the catalog".to_string())
        };
        // A key that stores no type of its own inherits the type of the key its SuperTypeKey names, through the
        // chain of untyped keys that leads to a stored type (`stored_variables::resolve_attribute_type`).
        let attribute_type_of = |id: i32| -> Result<DataType, String> {
            let row = attribute_row_of(id)?;
            stored_variables::resolve_attribute_type(id, &row, &attribute_row_of)
        };
        // The name of the key that a SuperTypeKey names, from the same served row. The physical schema derives
        // the foreign key from it; the reference is not checked by generated code.
        let attribute_super_key = |id: i32| -> Result<Option<String>, String> {
            let row = attribute_row_of(id)?;
            let Some(referenced) = row.super_type_key else {
                return Ok(None);
            };
            attribute_name(referenced).map(Some).ok_or_else(|| {
                format!(
                    "its SuperTypeKey references attribute {referenced}, which has no stored name"
                )
            })
        };
        let lookup = stored_transaction::Lookup {
            attribute_name: &attribute_name,
            attribute_type: &attribute_type_of,
            attribute_super_key: &attribute_super_key,
        };
        let decoded = parsed.decode(&transaction, &lookup).and_then(|s| {
            serde_json::to_string(&s)
                .map_err(|e| format!("cannot write the Transaction structure: {e}"))
        });
        match decoded {
            Ok(json) => Some(json),
            Err(error) => {
                object.refusal.get_or_insert(format!("STRUCTURE: {error}"));
                None
            }
        }
    }

    /// The portable type of a domain: its own stored type row, decoded with the same code map as a
    /// declaration. The row is read with the Domain allowlist (`domain_property_map`), not the SDT
    /// node one: a Domain row carries a folder and enumeration properties the node list refuses.
    ///
    /// Only a typed domain has a type here (`stored_variables::domain_data_type`). An enumeration
    /// (no `ATTCUSTOMTYPE`) has none, so a based-on item of one is refused: its SDK length is not a
    /// stored value.
    pub(super) fn domain_type(
        &self,
        domain_type_id: i32,
        id: i32,
        targets: &BTreeMap<(i32, i32), Target>,
    ) -> Option<DataType> {
        let target = targets.get(&(domain_type_id, id))?;
        let row = self
            .client
            .get_entity_version(target.entity_type_id, id, target.entity_version_id)
            .ok()??;
        stored_variables::domain_data_type(row.properties.as_deref()?)
    }

    /// The stored row of each level and item of one SDT structure, keyed by EntityId, each read at the
    /// version the structure composes. Levels and items have separate id spaces in the stored form, and
    /// the served XML names both by Id, so a collision between a level and an item is refused.
    pub(super) fn structure_node_rows(
        &self,
        structure: &EntityVersionCompositionRecord,
        sdt: &str,
    ) -> Result<BTreeMap<i32, String>, String> {
        let resolver = self.client.entity_type_resolver()?;
        let level_type = resolver.node_type_id("SDTLevelEntity")?;
        let item_type = resolver.node_type_id("SDTItemEntity")?;
        let nodes = self.client.get_compositions(
            structure.component_entity_type_id,
            structure.component_entity_id,
            structure.component_entity_version_id,
        )?;
        let node_keys: Vec<(i32, i32, i32)> = nodes
            .iter()
            .filter(|node| {
                let entity_type = node.component_entity_type_id;
                entity_type == level_type || entity_type == item_type
            })
            .map(|node| {
                (
                    node.component_entity_type_id,
                    node.component_entity_id,
                    node.component_entity_version_id,
                )
            })
            .collect();
        if !node_keys.is_empty() {
            self.client.prefetch_keys(&[], &node_keys)?;
        }
        let mut node_rows: BTreeMap<i32, String> = BTreeMap::new();
        for node in nodes {
            let entity_type = node.component_entity_type_id;
            if entity_type != level_type && entity_type != item_type {
                continue;
            }
            let Some(row) = self.client.get_entity_version(
                entity_type,
                node.component_entity_id,
                node.component_entity_version_id,
            )?
            else {
                return Err(format!(
                    "node {} of SDT '{sdt}' has no EntityVersion row at its composed version",
                    node.component_entity_id
                ));
            };
            let properties = row.properties.ok_or_else(|| {
                format!(
                    "node {} of SDT '{sdt}' has no stored properties",
                    node.component_entity_id
                )
            })?;
            if node_rows
                .insert(node.component_entity_id, properties)
                .is_some()
            {
                return Err(format!(
                    "SDT '{sdt}' has two nodes with id {}; the served structure cannot name them apart",
                    node.component_entity_id
                ));
            }
        }
        Ok(node_rows)
    }

    /// Resolves whether one SDT's root level is a collection, memoized per SDT ID on this reader.
    /// Reads only the requested SDT's `Structure` composition, `STRUCTURE` XML, and single root
    /// `<Level Id>` `EntityVersion` row (plus `ExternalNamespace` only when confirmed as a collection).
    pub(super) fn root_collection_of(
        &self,
        sdt_id: i32,
        targets: &BTreeMap<(i32, i32), Target>,
        resolver: &EntityTypeResolver,
    ) -> Result<Option<stored_variables::CollectionRoot>, String> {
        {
            let cache = self
                .root_collections
                .read()
                .map_err(|e| format!("root_collections lock poisoned: {e}"))?;
            if let Some(cached) = cache.get(&sdt_id) {
                return Ok(cached.clone());
            }
        }

        let resolved = self.compute_root_collection_for_sdt(sdt_id, targets, resolver)?;

        {
            let mut cache = self
                .root_collections
                .write()
                .map_err(|e| format!("root_collections lock poisoned: {e}"))?;
            cache.insert(sdt_id, resolved.clone());
        }
        Ok(resolved)
    }

    fn compute_root_collection_for_sdt(
        &self,
        sdt_id: i32,
        targets: &BTreeMap<(i32, i32), Target>,
        resolver: &EntityTypeResolver,
    ) -> Result<Option<stored_variables::CollectionRoot>, String> {
        let active = self.client.get_active_objects(self.model_id)?;
        let Some(record) = active.iter().find(|r| {
            resolver.object_kind(r.entity_type_id) == Some(ObjectKind::StructuredDataType)
                && r.entity_id == sdt_id
        }) else {
            return Ok(None);
        };
        let Some(sdt) = targets
            .get(&(record.entity_type_id, record.entity_id))
            .map(|target| target.name.clone())
        else {
            return Ok(None);
        };

        let compositions = self.client.get_compositions(
            record.entity_type_id,
            record.entity_id,
            record.entity_version_id,
        )?;
        let mut resolved = None;
        for comp in compositions {
            if resolver.part_kind(comp.component_entity_type_id) != Some(UdmPartKind::Structure) {
                continue;
            }
            let stored = self.component_text(&comp, UdmPartKind::Structure)?;
            let Ok(root_id) = stored_sdt::root_level_id(&stored, &sdt) else {
                continue;
            };
            let (Ok(level_type), Ok(item_type)) = (
                resolver.node_type_id("SDTLevelEntity"),
                resolver.node_type_id("SDTItemEntity"),
            ) else {
                continue;
            };
            let nodes = self.client.get_compositions(
                comp.component_entity_type_id,
                comp.component_entity_id,
                comp.component_entity_version_id,
            )?;
            let mut seen_ids = HashSet::with_capacity(nodes.len());
            let mut root_node: Option<&EntityVersionCompositionRecord> = None;
            let mut duplicate_id = false;
            for node in &nodes {
                let entity_type = node.component_entity_type_id;
                if entity_type != level_type && entity_type != item_type {
                    continue;
                }
                if !seen_ids.insert(node.component_entity_id) {
                    duplicate_id = true;
                    break;
                }
                if node.component_entity_id == root_id {
                    root_node = Some(node);
                }
            }
            if duplicate_id {
                continue;
            }
            let Some(root_node) = root_node else {
                continue;
            };
            let Some(row) = self.client.get_entity_version(
                root_node.component_entity_type_id,
                root_node.component_entity_id,
                root_node.component_entity_version_id,
            )?
            else {
                continue;
            };
            let Some(properties) = row.properties else {
                continue;
            };
            let verdict = stored_sdt::root_collection_item(&stored, &sdt, &|id| {
                (id == root_id).then(|| properties.clone())
            });
            // Only a root that reads as a collection is indexed. A structure that does not decode is
            // refused as an object when it is read on its own, and its members fail closed, as for any
            // SDT that does not build; it does not stop the Procedures that do not use it.
            if let Ok(Some(item)) = verdict {
                // The SDT's own `ExternalNamespace` (SidebarItems: `GeneXusUnanimo`), else the KB's name.
                let external = self
                    .client
                    .get_entity_version(
                        record.entity_type_id,
                        record.entity_id,
                        record.entity_version_id,
                    )?
                    .and_then(|rec| rec.properties)
                    .and_then(|raw| {
                        stored_variables::named_property(&raw, "ExternalNamespace").ok()
                    })
                    .flatten()
                    .filter(|namespace| !namespace.is_empty());
                resolved = Some(stored_variables::CollectionRoot {
                    name: sdt.clone(),
                    item,
                    namespace: external.or_else(|| self.cached_kb_name()),
                });
            }
        }
        Ok(resolved)
    }

    /// Decodes the stored structure of one SDT into the portable JSON the emitter reads.
    ///
    /// The served `STRUCTURE` text names each level and item by id; the composition of the
    /// `SDTStructure` part gives each of those nodes its exact version, and that version's row holds
    /// the node's stored type. Every node is read at its own composed version, never at a guessed
    /// one. Any node the decoder cannot prove refuses the SDT, naming the SDT and the node.
    pub(super) fn sdt_structure_source(
        &self,
        structure: &EntityVersionCompositionRecord,
        stored: &str,
        sdt_name: &dyn Fn(i32) -> Option<String>,
        domain_type: &dyn Fn(i32) -> Option<DataType>,
        sdt: &str,
    ) -> Result<stored_sdt::SdtStructure, String> {
        let node_rows = self.structure_node_rows(structure, sdt)?;
        let node_properties = |id: i32| node_rows.get(&id).cloned();
        let lookup = stored_sdt::Lookup {
            node_properties: &node_properties,
            sdt_name,
            domain_type,
        };
        stored_sdt::decode(stored, sdt, &lookup)
    }

    /// The stored SDT level with the given entity id, resolved on demand via reverse composition
    /// from only the active SDT structures in this model that compose `(SDTLevelEntity, id)`.
    /// Results and decoded candidate structures are memoized on this reader instance.
    pub(super) fn nested_level(
        &self,
        id: i32,
        targets: &BTreeMap<(i32, i32), Target>,
        resolver: &EntityTypeResolver,
    ) -> Result<Option<stored_variables::NestedLevel>, String> {
        {
            let cache = self
                .nested_levels
                .read()
                .map_err(|e| format!("nested_levels lock poisoned: {e}"))?;
            if let Some(cached) = cache.get(&id) {
                return Ok(cached.clone());
            }
        }

        let resolved = self.resolve_nested_level(id, targets, resolver)?;

        {
            let mut cache = self
                .nested_levels
                .write()
                .map_err(|e| format!("nested_levels lock poisoned: {e}"))?;
            cache.insert(id, resolved.clone());
        }
        Ok(resolved)
    }

    fn resolve_nested_level(
        &self,
        id: i32,
        targets: &BTreeMap<(i32, i32), Target>,
        resolver: &EntityTypeResolver,
    ) -> Result<Option<stored_variables::NestedLevel>, String> {
        let (Ok(sdt_type), Ok(level_type)) = (
            resolver.object_type_id(ObjectKind::StructuredDataType),
            resolver.node_type_id("SDTLevelEntity"),
        ) else {
            return Ok(None);
        };

        let candidates = self.client.find_sdt_structures_composing_level(
            self.model_id,
            sdt_type,
            level_type,
            id,
        )?;
        let mut matched: Option<stored_variables::NestedLevel> = None;

        for comp in candidates {
            if resolver.part_kind(comp.component_entity_type_id) != Some(UdmPartKind::Structure) {
                continue;
            }
            let Some(sdt) = targets
                .get(&(comp.compound_entity_type_id, comp.compound_entity_id))
                .map(|target| target.name.clone())
            else {
                continue;
            };
            let Some(levels) = self.decode_sdt_structure_levels(&comp, &sdt, targets, resolver)?
            else {
                continue;
            };
            let Some(entry) = levels.get(&id) else {
                continue;
            };
            if matched.replace(entry.clone()).is_some() {
                return Err(format!(
                    "nested SDT level {id} is held by two structures; refusing to choose one"
                ));
            }
        }

        Ok(matched)
    }

    fn decode_sdt_structure_levels(
        &self,
        comp: &EntityVersionCompositionRecord,
        sdt: &str,
        targets: &BTreeMap<(i32, i32), Target>,
        resolver: &EntityTypeResolver,
    ) -> Result<Option<DecodedSdtStructureLevels>, String> {
        let key: SdtStructureKey = (
            comp.compound_entity_type_id,
            comp.compound_entity_id,
            comp.compound_entity_version_id,
            comp.component_entity_type_id,
            comp.component_entity_id,
            comp.component_entity_version_id,
        );
        {
            let cache = self
                .decoded_sdt_structures
                .read()
                .map_err(|e| format!("decoded_sdt_structures lock poisoned: {e}"))?;
            if let Some(cached) = cache.get(&key) {
                return Ok(cached.clone());
            }
        }

        let sdt_type = resolver.object_type_id(ObjectKind::StructuredDataType).ok();
        let domain_type_id = resolver.object_type_id(ObjectKind::Domain).ok();
        let lookup_error: std::cell::RefCell<Option<String>> = std::cell::RefCell::new(None);
        let sdt_name = |sdt_id: i32| {
            match self.root_collection_of(sdt_id, targets, resolver) {
                Ok(Some(_)) => return None,
                Ok(None) => {}
                Err(error) => {
                    let mut slot = lookup_error.borrow_mut();
                    if slot.is_none() {
                        *slot = Some(error);
                    }
                    return None;
                }
            }
            sdt_type
                .and_then(|ty| targets.get(&(ty, sdt_id)))
                .map(|target| target.name.clone())
        };
        let domain_of =
            |domain_id: i32| domain_type_id.and_then(|ty| self.domain_type(ty, domain_id, targets));

        let stored = self.component_text(comp, UdmPartKind::Structure)?;
        // An SDT whose structure does not decode is refused as an object when it is read on
        // its own. Its levels stay unmapped here, so a variable typed by one is refused by name.
        let decoded = self.sdt_structure_source(comp, &stored, &sdt_name, &domain_of, sdt);
        if let Some(error) = lookup_error.borrow_mut().take() {
            return Err(error);
        }
        let result = match decoded {
            Ok(decoded) => {
                let mut levels = BTreeMap::new();
                for level in decoded.levels {
                    let entry = stored_variables::NestedLevel {
                        sdt_id: comp.compound_entity_id,
                        schema: level.schema,
                        dotted: level.dotted,
                        collection_item: level.collection_item,
                    };
                    if levels.insert(level.id, entry).is_some() {
                        return Err(format!(
                            "nested SDT level {} is held by two structures; refusing to choose one",
                            level.id
                        ));
                    }
                }
                Some(levels)
            }
            Err(_) => None,
        };

        {
            let mut cache = self
                .decoded_sdt_structures
                .write()
                .map_err(|e| format!("decoded_sdt_structures lock poisoned: {e}"))?;
            cache.insert(key, result.clone());
        }
        Ok(result)
    }
}
