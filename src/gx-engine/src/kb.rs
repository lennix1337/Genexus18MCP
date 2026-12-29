//! Bridge from the independent portable object catalog to the admitted compiler.
//! Native KB decoding, general Rules/Events and provider fallback are absent.
//! A standalone Parm rule can supply the portable Procedure interface.
use crate::{
    catalog::{Catalog, KbObject, ObjectId, ObjectKind, ReferenceKind},
    model::{DataType, Project},
};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, HashMap, VecDeque};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub(crate) enum RawCatalogType {
    Concrete(DataType),
    BasedOnShort {
        #[serde(rename = "based_on")]
        target: String,
    },
    BasedOnTagged {
        #[serde(rename = "kind")]
        kind: String,
        #[serde(rename = "target")]
        target: String,
    },
}

#[derive(Default, Deserialize)]
#[serde(deny_unknown_fields)]
struct Signature {
    #[serde(default)]
    params: Vec<String>,
    #[serde(default)]
    return_type: Option<RawCatalogType>,
}

fn deserialize_raw_variables<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<BTreeMap<String, RawCatalogType>, D::Error> {
    struct Variables;
    impl<'de> serde::de::Visitor<'de> for Variables {
        type Value = BTreeMap<String, RawCatalogType>;
        fn expecting(&self, formatter: &mut std::fmt::Formatter) -> std::fmt::Result {
            formatter.write_str("a map of unique variable declarations")
        }
        fn visit_map<A: serde::de::MapAccess<'de>>(
            self,
            mut access: A,
        ) -> Result<Self::Value, A::Error> {
            let mut variables = BTreeMap::new();
            while let Some((name, raw_type)) = access.next_entry::<String, RawCatalogType>()? {
                if variables.insert(name, raw_type).is_some() {
                    return Err(serde::de::Error::custom("duplicate variable declaration"));
                }
                if variables.len() > 1024 {
                    return Err(serde::de::Error::custom(
                        "exceeds 1024 variable declarations",
                    ));
                }
            }
            Ok(variables)
        }
    }
    deserializer.deserialize_map(Variables)
}

fn parse_object_type_part(object: &KbObject) -> Result<RawCatalogType, String> {
    let type_part = object
        .source_parts
        .iter()
        .find(|p| p.name == "TYPE")
        .ok_or_else(|| format!("{:?} '{}' has no Type part", object.kind, object.name))?;
    serde_json::from_str(&type_part.source)
        .map_err(|e| format!("invalid Type part in {}: {e}", object.name))
}

/// Scoped, borrow-based type resolver for a [`Catalog`].
///
/// Indexes `catalog.objects()` once in O(N) into a `HashMap` keyed by uppercase ASCII name,
/// keeping the first object seen in `ObjectId` order so name collisions with `Module` or `Table`
/// objects match `catalog.objects().find(...)`. Memoizes parsed `TYPE` parts and resolved
/// `(DataType, remaining_chain_height)` entries so repeated lookups run in O(1) amortized time
/// while enforcing the depth-16 limit (`depth + height > 16`) and exact cycle/validation errors.
pub(crate) struct CatalogTypeResolver<'a> {
    by_name: HashMap<String, &'a KbObject>,
    parsed_types: HashMap<String, Result<RawCatalogType, String>>,
    resolved: HashMap<String, (DataType, usize)>,
    #[cfg(test)]
    type_parse_count: usize,
}

/// Immutable, thread-safe (`Sync`) snapshot of a [`CatalogTypeResolver`].
///
/// Shares the pre-built name index and memoized resolved types across parallel
/// worker threads without locks.
pub(crate) struct CatalogTypeSnapshot<'a> {
    by_name: HashMap<String, &'a KbObject>,
    parsed_types: HashMap<String, Result<RawCatalogType, String>>,
    resolved: HashMap<String, (DataType, usize)>,
}

impl<'a> CatalogTypeResolver<'a> {
    pub(crate) fn new(catalog: &'a Catalog) -> Self {
        let mut by_name = HashMap::new();
        for obj in catalog.objects() {
            by_name.entry(obj.name.to_ascii_uppercase()).or_insert(obj);
        }
        Self {
            by_name,
            parsed_types: HashMap::new(),
            resolved: HashMap::new(),
            #[cfg(test)]
            type_parse_count: 0,
        }
    }

    pub(crate) fn resolve(&mut self, target_name: &str) -> Result<DataType, String> {
        let mut visited = BTreeSet::new();
        self.resolve_at_depth(target_name, &mut visited, 0)
            .map(|(dt, _)| dt)
    }

    pub(crate) fn into_snapshot(self) -> CatalogTypeSnapshot<'a> {
        CatalogTypeSnapshot {
            by_name: self.by_name,
            parsed_types: self.parsed_types,
            resolved: self.resolved,
        }
    }

    #[cfg(test)]
    pub(crate) fn type_parse_count(&self) -> usize {
        self.type_parse_count
    }

    fn resolve_at_depth(
        &mut self,
        target_name: &str,
        visited: &mut BTreeSet<String>,
        depth: usize,
    ) -> Result<(DataType, usize), String> {
        if depth > 16 {
            return Err("domain based_on chain exceeds maximum depth of 16".into());
        }
        let canonical = target_name.to_ascii_uppercase();
        if !visited.insert(canonical.clone()) {
            return Err(format!(
                "cycle detected in based_on reference: {target_name}"
            ));
        }
        if let Some((dt, height)) = self.resolved.get(&canonical) {
            if depth + *height > 16 {
                return Err("domain based_on chain exceeds maximum depth of 16".into());
            }
            return Ok((dt.clone(), *height));
        }
        let object = self.by_name.get(&canonical).copied().ok_or_else(|| {
            format!(
                "referenced Domain or Attribute '{}' was not found in catalog",
                target_name
            )
        })?;
        self.resolve_object(object, target_name, canonical, visited, depth)
    }

    fn resolve_object(
        &mut self,
        object: &'a KbObject,
        target_name: &str,
        canonical: String,
        visited: &mut BTreeSet<String>,
        depth: usize,
    ) -> Result<(DataType, usize), String> {
        if object.kind != ObjectKind::Domain && object.kind != ObjectKind::Attribute {
            return Err(format!(
                "referenced object '{}' is not a Domain or Attribute",
                target_name
            ));
        }
        let raw_type = self.parse_type_part(object, &canonical)?;
        match raw_type {
            RawCatalogType::Concrete(data_type) => {
                crate::model::validate_data_type(&data_type)?;
                self.resolved.insert(canonical, (data_type.clone(), 0));
                Ok((data_type, 0))
            }
            RawCatalogType::BasedOnShort { target }
            | RawCatalogType::BasedOnTagged { target, .. } => {
                let target_canonical = target.to_ascii_uppercase();
                let target_obj = self
                    .by_name
                    .get(&target_canonical)
                    .copied()
                    .ok_or_else(|| format!("chained based_on target '{}' was not found", target))?;
                if object.kind == ObjectKind::Domain && target_obj.kind != ObjectKind::Domain {
                    return Err(format!(
                        "domain '{}' cannot be based on non-domain '{}'",
                        object.name, target
                    ));
                }
                if !object
                    .references
                    .iter()
                    .any(|r| r.kind == ReferenceKind::BasedOn && r.target == target_obj.id)
                {
                    return Err(format!(
                        "{:?} '{}' is based on '{}' without an explicit BasedOn reference",
                        object.kind, object.name, target
                    ));
                }
                let next_depth = depth + 1;
                if next_depth > 16 {
                    return Err("domain based_on chain exceeds maximum depth of 16".into());
                }
                if !visited.insert(target_canonical.clone()) {
                    return Err(format!("cycle detected in based_on reference: {target}"));
                }
                let (data_type, target_height) = if let Some((dt, height)) =
                    self.resolved.get(&target_canonical)
                {
                    if next_depth + *height > 16 {
                        return Err("domain based_on chain exceeds maximum depth of 16".into());
                    }
                    (dt.clone(), *height)
                } else {
                    self.resolve_object(target_obj, &target, target_canonical, visited, next_depth)?
                };
                let height = target_height + 1;
                self.resolved.insert(canonical, (data_type.clone(), height));
                Ok((data_type, height))
            }
        }
    }

    fn parse_type_part(
        &mut self,
        object: &KbObject,
        canonical: &str,
    ) -> Result<RawCatalogType, String> {
        if let Some(cached) = self.parsed_types.get(canonical) {
            return cached.clone();
        }
        #[cfg(test)]
        if object.source_parts.iter().any(|p| p.name == "TYPE") {
            self.type_parse_count += 1;
        }
        let parsed = parse_object_type_part(object);
        self.parsed_types
            .insert(canonical.to_string(), parsed.clone());
        parsed
    }
}

impl<'a> CatalogTypeSnapshot<'a> {
    pub(crate) fn resolve(&self, target_name: &str) -> Result<DataType, String> {
        let canonical = target_name.to_ascii_uppercase();
        if let Some((dt, height)) = self.resolved.get(&canonical) {
            if *height > 16 {
                return Err("domain based_on chain exceeds maximum depth of 16".into());
            }
            return Ok(dt.clone());
        }
        let mut visited = BTreeSet::new();
        self.resolve_at_depth(target_name, &mut visited, 0)
            .map(|(dt, _)| dt)
    }

    fn resolve_at_depth(
        &self,
        target_name: &str,
        visited: &mut BTreeSet<String>,
        depth: usize,
    ) -> Result<(DataType, usize), String> {
        if depth > 16 {
            return Err("domain based_on chain exceeds maximum depth of 16".into());
        }
        let canonical = target_name.to_ascii_uppercase();
        if !visited.insert(canonical.clone()) {
            return Err(format!(
                "cycle detected in based_on reference: {target_name}"
            ));
        }
        if let Some((dt, height)) = self.resolved.get(&canonical) {
            if depth + *height > 16 {
                return Err("domain based_on chain exceeds maximum depth of 16".into());
            }
            return Ok((dt.clone(), *height));
        }
        let object = self.by_name.get(&canonical).copied().ok_or_else(|| {
            format!(
                "referenced Domain or Attribute '{}' was not found in catalog",
                target_name
            )
        })?;
        self.resolve_object(object, target_name, &canonical, visited, depth)
    }

    fn resolve_object(
        &self,
        object: &'a KbObject,
        target_name: &str,
        canonical: &str,
        visited: &mut BTreeSet<String>,
        depth: usize,
    ) -> Result<(DataType, usize), String> {
        if object.kind != ObjectKind::Domain && object.kind != ObjectKind::Attribute {
            return Err(format!(
                "referenced object '{}' is not a Domain or Attribute",
                target_name
            ));
        }
        let raw_type = match self.parsed_types.get(canonical) {
            Some(cached) => cached.clone()?,
            None => parse_object_type_part(object)?,
        };
        match raw_type {
            RawCatalogType::Concrete(data_type) => {
                crate::model::validate_data_type(&data_type)?;
                Ok((data_type, 0))
            }
            RawCatalogType::BasedOnShort { target }
            | RawCatalogType::BasedOnTagged { target, .. } => {
                let target_canonical = target.to_ascii_uppercase();
                let target_obj = self
                    .by_name
                    .get(&target_canonical)
                    .copied()
                    .ok_or_else(|| format!("chained based_on target '{}' was not found", target))?;
                if object.kind == ObjectKind::Domain && target_obj.kind != ObjectKind::Domain {
                    return Err(format!(
                        "domain '{}' cannot be based on non-domain '{}'",
                        object.name, target
                    ));
                }
                if !object
                    .references
                    .iter()
                    .any(|r| r.kind == ReferenceKind::BasedOn && r.target == target_obj.id)
                {
                    return Err(format!(
                        "{:?} '{}' is based on '{}' without an explicit BasedOn reference",
                        object.kind, object.name, target
                    ));
                }
                let next_depth = depth + 1;
                if next_depth > 16 {
                    return Err("domain based_on chain exceeds maximum depth of 16".into());
                }
                if !visited.insert(target_canonical.clone()) {
                    return Err(format!("cycle detected in based_on reference: {target}"));
                }
                let (data_type, target_height) =
                    if let Some((dt, height)) = self.resolved.get(&target_canonical) {
                        if next_depth + *height > 16 {
                            return Err("domain based_on chain exceeds maximum depth of 16".into());
                        }
                        (dt.clone(), *height)
                    } else {
                        self.resolve_object(
                            target_obj,
                            &target,
                            &target_canonical,
                            visited,
                            next_depth,
                        )?
                    };
                Ok((data_type, target_height + 1))
            }
        }
    }
}

fn resolve_catalog_variables(
    raw_vars: BTreeMap<String, RawCatalogType>,
    type_resolver: &mut CatalogTypeResolver<'_>,
    based_on_targets: &BTreeSet<String>,
    used_schemas: &BTreeSet<String>,
    owner: &str,
    is_field: bool,
) -> Result<BTreeMap<String, DataType>, String> {
    let mut resolved = BTreeMap::new();
    for (name, raw_type) in raw_vars {
        let concrete_type = match raw_type {
            RawCatalogType::Concrete(data_type) => {
                require_explicit_schema_use(&data_type, used_schemas, owner)?;
                data_type
            }
            RawCatalogType::BasedOnShort { target }
            | RawCatalogType::BasedOnTagged { target, .. } => {
                if !based_on_targets.contains(&target.to_ascii_uppercase()) {
                    let kind_desc = if is_field { "field" } else { "variable" };
                    return Err(format!(
                        "{} {} in {} is based on {} without an explicit direct BasedOn reference",
                        kind_desc, name, owner, target
                    ));
                }
                let concrete = type_resolver.resolve(&target)?;
                require_explicit_schema_use(&concrete, used_schemas, owner)?;
                concrete
            }
        };
        resolved.insert(name, concrete_type);
    }
    Ok(resolved)
}

/// A request that targets a web UI or not-generated object, or reaches one, is refused by name
/// and is never reported as built. The kinds come from [`ObjectKind::not_compile_unit_reason`].
fn refuse_unbuildable(object: &KbObject) -> Result<(), String> {
    if let Some(reason) = &object.refusal {
        return Err(format!(
            "{:?} '{}' is refused by the reader ({reason}): a build or run that targets or needs it is refused",
            object.kind, object.name
        ));
    }
    match object.kind.not_compile_unit_reason() {
        Some(reason) => Err(format!(
            "{:?} '{}' is not a compile unit ({reason}): a build or run that targets or needs it is refused",
            object.kind, object.name
        )),
        None => Ok(()),
    }
}

/// Converts the reachable Procedure/Calls graph and explicit Uses SDT schemas. Unsupported
/// referenced kinds/parts fail before compilation; the catalog is never mutated.
pub fn project_from_catalog(
    catalog: &Catalog,
    entry: &ObjectId,
    date_two_digit_year_max: Option<u16>,
) -> Result<Project, String> {
    let entry_object = catalog
        .get(entry)
        .ok_or("catalog entry identity was not found")?;
    refuse_unbuildable(entry_object)?;
    if entry_object.kind != ObjectKind::Procedure {
        return Err("catalog compiler entry must be a Procedure".into());
    }
    let mut type_resolver = CatalogTypeResolver::new(catalog);
    let mut queue = VecDeque::from([entry.clone()]);
    let mut seen = BTreeSet::new();
    let mut procedures = Vec::new();
    let mut record_types = Vec::new();
    let mut direct_calls = BTreeMap::new();
    while let Some(id) = queue.pop_front() {
        if !seen.insert(id.clone()) {
            continue;
        }
        if seen.len() > 1152 {
            return Err("catalog compile exceeds 1024 procedures plus 128 record schemas".into());
        }
        let object = catalog.get(&id).ok_or("catalog reference was not found")?;
        refuse_unbuildable(object)?;
        if object.kind == ObjectKind::Domain || object.kind == ObjectKind::Attribute {
            if object.source_parts.len() != 1 || object.source_parts[0].name != "TYPE" {
                return Err(format!(
                    "portable {:?} requires only a Type part",
                    object.kind
                ));
            }
            for reference in &object.references {
                let target = catalog
                    .get(&reference.target)
                    .ok_or("catalog reference was not found")?;
                refuse_unbuildable(target)?;
                if reference.kind != ReferenceKind::BasedOn
                    || (target.kind != ObjectKind::Domain && target.kind != ObjectKind::Attribute)
                {
                    return Err(
                        "Domain/Attribute dependencies must be BasedOn references to Domains or Attributes"
                            .into(),
                    );
                }
                queue.push_back(reference.target.clone());
            }
            continue;
        }
        if object.kind == ObjectKind::StructuredDataType {
            if object.source_parts.len() != 1 || object.source_parts[0].name != "FIELDS" {
                return Err("portable SDT requires only a Fields part".into());
            }
            let mut used_schemas = BTreeSet::new();
            let mut based_on_targets = BTreeSet::new();
            for reference in &object.references {
                let target = catalog
                    .get(&reference.target)
                    .ok_or("catalog reference was not found")?;
                refuse_unbuildable(target)?;
                if !matches!(
                    (&reference.kind, target.kind),
                    (ReferenceKind::Uses, ObjectKind::StructuredDataType)
                        | (ReferenceKind::BasedOn, ObjectKind::Domain)
                        | (ReferenceKind::BasedOn, ObjectKind::Attribute)
                ) {
                    return Err(
                        "portable SDT dependencies must be Uses references to SDTs or BasedOn to Domains/Attributes"
                            .into(),
                    );
                }
                if reference.kind == ReferenceKind::Uses {
                    used_schemas.insert(target.name.to_ascii_uppercase());
                } else {
                    based_on_targets.insert(target.name.to_ascii_uppercase());
                }
                queue.push_back(reference.target.clone());
            }
            let raw_fields: std::collections::BTreeMap<String, RawCatalogType> =
                serde_json::from_str(&object.source_parts[0].source)
                    .map_err(|e| format!("invalid portable Fields part: {e}"))?;
            let has_based_on = raw_fields.values().any(|t| {
                matches!(
                    t,
                    RawCatalogType::BasedOnShort { .. } | RawCatalogType::BasedOnTagged { .. }
                )
            });
            let field_source = if has_based_on {
                let resolved = resolve_catalog_variables(
                    raw_fields,
                    &mut type_resolver,
                    &based_on_targets,
                    &used_schemas,
                    &object.name,
                    true,
                )?;
                serde_json::to_string(&resolved).map_err(|e| e.to_string())?
            } else {
                for data_type in raw_fields.values() {
                    if let RawCatalogType::Concrete(dt) = data_type {
                        require_explicit_schema_use(dt, &used_schemas, &object.name)?;
                    }
                }
                object.source_parts[0].source.clone()
            };
            record_types.push(format!(
                "{{\"name\":{},\"fields\":{}}}",
                serde_json::to_string(&object.name).map_err(|e| e.to_string())?,
                field_source
            ));
            if record_types.len() > 128 {
                return Err("catalog compile exceeds 128 record schemas".into());
            }
            continue;
        }
        if object.kind != ObjectKind::Procedure {
            return Err(format!(
                "catalog compiler does not support referenced kind {:?}",
                object.kind
            ));
        }
        let mut used_schemas = BTreeSet::new();
        let mut referenced_procedures = BTreeSet::new();
        let mut based_on_targets = BTreeSet::new();
        for reference in &object.references {
            let target = catalog
                .get(&reference.target)
                .ok_or("catalog reference was not found")?;
            // A Calls edge to a Module is the procedure's folder membership, not a call: the KB stores it as a
            // cross-reference of link type 2 to a module, and the SDK places the procedure in that module's
            // namespace. A module is never compiled, so the edge is skipped (not queued). Every other edge
            // keeps its check.
            if reference.kind == ReferenceKind::Calls && target.kind == ObjectKind::Module {
                continue;
            }
            refuse_unbuildable(target)?;
            if !matches!(
                (&reference.kind, target.kind),
                (ReferenceKind::Calls, ObjectKind::Procedure)
                    | (ReferenceKind::Uses, ObjectKind::StructuredDataType)
                    | (ReferenceKind::BasedOn, ObjectKind::Domain)
                    | (ReferenceKind::BasedOn, ObjectKind::Attribute)
            ) {
                return Err(
                    "catalog compiler requires Calls to Procedures, Uses to SDTs, or BasedOn to Domains/Attributes"
                        .into(),
                );
            }
            if reference.kind == ReferenceKind::Uses {
                used_schemas.insert(target.name.to_ascii_uppercase());
            } else if reference.kind == ReferenceKind::Calls {
                referenced_procedures.insert(target.name.to_ascii_uppercase());
            } else if reference.kind == ReferenceKind::BasedOn {
                based_on_targets.insert(target.name.to_ascii_uppercase());
            }
            queue.push_back(reference.target.clone());
        }
        direct_calls.insert(object.name.to_ascii_uppercase(), referenced_procedures);
        let mut source = None;
        let mut variables = "{}";
        let mut signature = Signature::default();
        let mut has_signature = false;
        let mut rules = None;
        for part in &object.source_parts {
            match part.name.as_str() {
                "SOURCE" => source = Some(part.source.as_str()),
                "VARIABLES" => variables = &part.source,
                "SIGNATURE" => {
                    has_signature = true;
                    signature = serde_json::from_str(&part.source)
                        .map_err(|e| format!("invalid portable Signature part: {e}"))?
                }
                "RULES" => rules = Some(part.source.as_str()),
                // The SDK writes a CONDITIONS part for every Procedure. An empty one holds no condition, so it
                // changes nothing the portable build compiles; a non-empty one is refused by name.
                "CONDITIONS" if part.source.trim().is_empty() => {}
                "CONDITIONS" => {
                    return Err(format!(
                        "Procedure {} has a non-empty CONDITIONS part; the portable build does not compile conditions",
                        object.name
                    ));
                }
                name => return Err(format!("unsupported catalog compiler source part {name}")),
            }
        }
        if let Some(rules) = rules {
            if has_signature {
                return Err("Procedure cannot supply both Rules and Signature parts".into());
            }
            signature.params = crate::rules::extract_procedure_parameters(rules)
                .map_err(|e| format!("Procedure {}: {e}", object.name))?;
        }
        let source =
            source.ok_or_else(|| format!("Procedure {} has no Source part", object.name))?;
        let raw_variables: std::collections::BTreeMap<String, RawCatalogType> = {
            let mut deserializer = serde_json::Deserializer::from_str(variables);
            deserialize_raw_variables(&mut deserializer)
                .map_err(|e| format!("invalid portable Variables part: {e}"))?
        };
        let resolved_variables = resolve_catalog_variables(
            raw_variables,
            &mut type_resolver,
            &based_on_targets,
            &used_schemas,
            &object.name,
            false,
        )?;
        let resolved_return_type = match signature.return_type {
            Some(RawCatalogType::Concrete(data_type)) => {
                require_explicit_schema_use(&data_type, &used_schemas, &object.name)?;
                Some(data_type)
            }
            Some(
                RawCatalogType::BasedOnShort { target }
                | RawCatalogType::BasedOnTagged { target, .. },
            ) => {
                if !based_on_targets.contains(&target.to_ascii_uppercase()) {
                    return Err(format!(
                        "return type in {} is based on {} without an explicit direct BasedOn reference",
                        object.name, target
                    ));
                }
                let concrete = type_resolver.resolve(&target)?;
                require_explicit_schema_use(&concrete, &used_schemas, &object.name)?;
                Some(concrete)
            }
            None => None,
        };
        let variables_json =
            serde_json::to_string(&resolved_variables).map_err(|e| e.to_string())?;
        procedures.push(format!(
            "{{\"name\":{},\"params\":{},\"variables\":{},\"return_type\":{},\"source\":{}}}",
            serde_json::to_string(&object.name).map_err(|e| e.to_string())?,
            serde_json::to_string(&signature.params).map_err(|e| e.to_string())?,
            variables_json,
            serde_json::to_string(&resolved_return_type).map_err(|e| e.to_string())?,
            serde_json::to_string(source).map_err(|e| e.to_string())?
        ));
        if procedures.len() > 1024 {
            return Err("catalog compile exceeds 1024 procedures".into());
        }
    }
    let project = Project::from_json(&format!(
        "{{\"format_version\":2,\"date_two_digit_year_max\":{},\"entry\":{},\"procedures\":[{}],\"record_types\":[{}]}}",
        serde_json::to_string(&date_two_digit_year_max).map_err(|e| e.to_string())?,
        serde_json::to_string(&entry_object.name).map_err(|e| e.to_string())?,
        procedures.join(","),
        record_types.join(",")
    ))?;
    for procedure in project.parse()? {
        let declared = direct_calls
            .get(&procedure.name)
            .ok_or("project procedure is missing its catalog Calls references")?;
        for callee in crate::dependencies::calls(&procedure.body) {
            let callee = callee.to_ascii_uppercase();
            if crate::frontend::is_typed_builtin(&callee) {
                continue;
            }
            if !declared.contains(&callee) {
                return Err(format!(
                    "Procedure {} calls {} without an explicit direct Calls reference",
                    procedure.name, callee
                ));
            }
        }
    }
    Ok(project)
}

fn require_explicit_schema_use(
    data_type: &DataType,
    used_schemas: &BTreeSet<String>,
    owner: &str,
) -> Result<(), String> {
    let schema = match data_type {
        DataType::Record { schema }
        | DataType::Collection { schema }
        | DataType::BaseCollection { schema, .. } => schema,
        _ => return Ok(()),
    };
    if used_schemas.contains(&schema.to_ascii_uppercase()) {
        return Ok(());
    }
    Err(format!(
        "{} in {} requires an explicit Uses reference to that SDT",
        schema, owner
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::catalog::{Edit, Reference, SourcePart};

    fn make_domain_concrete(id: &str, name: &str, dt: DataType) -> KbObject {
        let mut obj = KbObject::new(ObjectId::new(id).unwrap(), name, ObjectKind::Domain);
        obj.source_parts.push(SourcePart {
            name: "TYPE".into(),
            source: serde_json::to_string(&dt).unwrap(),
        });
        obj
    }

    fn make_based_on(
        id: &str,
        name: &str,
        kind: ObjectKind,
        target_id: &str,
        target_name: &str,
    ) -> KbObject {
        let mut obj = KbObject::new(ObjectId::new(id).unwrap(), name, kind);
        obj.references.push(Reference {
            kind: ReferenceKind::BasedOn,
            target: ObjectId::new(target_id).unwrap(),
        });
        obj.source_parts.push(SourcePart {
            name: "TYPE".into(),
            source: format!(r#"{{"based_on":"{target_name}"}}"#),
        });
        obj
    }

    fn catalog_of(objects: Vec<KbObject>) -> Catalog {
        let edits: Vec<Edit> = objects.into_iter().map(Edit::Upsert).collect();
        let mut catalog = Catalog::empty();
        catalog.apply(0, &edits).unwrap();
        catalog
    }

    #[test]
    fn catalog_type_snapshot_is_sync() {
        fn assert_sync<T: Sync>() {}
        assert_sync::<CatalogTypeSnapshot<'_>>();
    }

    #[test]
    fn resolves_chained_based_on_and_shared_diamond_parsing_each_type_at_most_once() {
        // Shared root -> Mid -> {Left, Right} -> AttrA (on Left), AttrB (on Right), AttrC (on Mid)
        let root_dt = DataType::Numeric {
            precision: 12,
            scale: 2,
        };
        let catalog = catalog_of(vec![
            make_domain_concrete("d-root", "RootDom", root_dt.clone()),
            make_based_on("d-mid", "MidDom", ObjectKind::Domain, "d-root", "RootDom"),
            make_based_on("d-left", "LeftDom", ObjectKind::Domain, "d-mid", "MidDom"),
            make_based_on("d-right", "RightDom", ObjectKind::Domain, "d-mid", "MidDom"),
            make_based_on(
                "a-1",
                "AttrLeft",
                ObjectKind::Attribute,
                "d-left",
                "LeftDom",
            ),
            make_based_on(
                "a-2",
                "AttrRight",
                ObjectKind::Attribute,
                "d-right",
                "RightDom",
            ),
            make_based_on("a-3", "AttrMid", ObjectKind::Attribute, "d-mid", "MidDom"),
        ]);

        let mut resolver = CatalogTypeResolver::new(&catalog);
        // Resolve every node multiple times with mixed casing
        for _ in 0..5 {
            assert_eq!(resolver.resolve("AttrLeft").unwrap(), root_dt);
            assert_eq!(resolver.resolve("attrright").unwrap(), root_dt);
            assert_eq!(resolver.resolve("ATTRMID").unwrap(), root_dt);
            assert_eq!(resolver.resolve("LeftDom").unwrap(), root_dt);
            assert_eq!(resolver.resolve("RightDom").unwrap(), root_dt);
            assert_eq!(resolver.resolve("MidDom").unwrap(), root_dt);
            assert_eq!(resolver.resolve("RootDom").unwrap(), root_dt);
        }
        // Exactly 7 objects have TYPE parts; each must be parsed at most once.
        assert_eq!(resolver.type_parse_count(), 7);

        let snapshot = resolver.into_snapshot();
        assert_eq!(snapshot.resolve("attrleft").unwrap(), root_dt);
        assert_eq!(snapshot.resolve("ATTRRIGHT").unwrap(), root_dt);
    }

    #[test]
    fn enforces_depth_16_boundary_and_rejects_depth_17_even_after_caching_suffix() {
        // Build a chain of 18 domains: D17 -> D16 -> ... -> D1 -> D0 (concrete)
        // D16 has chain height 16 (depth 0..=16 -> allowed).
        // D17 has chain height 17 (depth 0..=17 -> rejected).
        let base_dt = DataType::Varchar { length: 50 };
        let mut objects = vec![make_domain_concrete("d-00", "D0", base_dt.clone())];
        for i in 1..=17 {
            objects.push(make_based_on(
                &format!("d-{i:02}"),
                &format!("D{i}"),
                ObjectKind::Domain,
                &format!("d-{:02}", i - 1),
                &format!("D{}", i - 1),
            ));
        }
        let catalog = catalog_of(objects);
        let mut resolver = CatalogTypeResolver::new(&catalog);

        // Cache the height-16 suffix first (D16 -> ... -> D0).
        assert_eq!(resolver.resolve("D16").unwrap(), base_dt);
        // D17 hops to cached D16 at depth 1: 1 + 16 = 17 > 16 -> must fail with exact error!
        let err = resolver.resolve("D17").unwrap_err();
        assert_eq!(err, "domain based_on chain exceeds maximum depth of 16");

        // Snapshot must enforce the exact same boundary.
        let snapshot = resolver.into_snapshot();
        assert_eq!(snapshot.resolve("D16").unwrap(), base_dt);
        assert_eq!(
            snapshot.resolve("D17").unwrap_err(),
            "domain based_on chain exceeds maximum depth of 16"
        );

        // Also test starting from D17 on a cold resolver, then resolving D16 cleanly.
        let mut cold_resolver = CatalogTypeResolver::new(&catalog);
        assert_eq!(
            cold_resolver.resolve("D17").unwrap_err(),
            "domain based_on chain exceeds maximum depth of 16"
        );
        assert_eq!(cold_resolver.resolve("D16").unwrap(), base_dt);
        // Each of the 18 domains (D0..=D17) must still be parsed at most once.
        assert_eq!(cold_resolver.type_parse_count(), 18);
    }

    #[test]
    fn detects_cycles_without_caching_caller_dependent_errors() {
        let catalog = catalog_of(vec![
            make_based_on("d-a", "DomA", ObjectKind::Domain, "d-b", "DomB"),
            make_based_on("d-b", "DomB", ObjectKind::Domain, "d-a", "DomA"),
            make_based_on("d-self", "DomSelf", ObjectKind::Domain, "d-self", "DomSelf"),
        ]);
        let mut resolver = CatalogTypeResolver::new(&catalog);

        assert_eq!(
            resolver.resolve("DomA").unwrap_err(),
            "cycle detected in based_on reference: DomA"
        );
        assert_eq!(
            resolver.resolve("DomB").unwrap_err(),
            "cycle detected in based_on reference: DomB"
        );
        assert_eq!(
            resolver.resolve("DomSelf").unwrap_err(),
            "cycle detected in based_on reference: DomSelf"
        );
        // Even across repeated cycle resolutions, each TYPE part is parsed at most once.
        assert_eq!(resolver.type_parse_count(), 3);
    }

    #[test]
    fn preserves_object_id_order_on_module_and_table_name_collisions() {
        // ObjectId "a-mod" sorts before "z-dom", matching catalog.objects().find(...).
        let module_obj = KbObject::new(
            ObjectId::new("a-mod").unwrap(),
            "SharedName",
            ObjectKind::Module,
        );
        let domain_obj = make_domain_concrete(
            "z-dom",
            "SharedName",
            DataType::Numeric {
                precision: 4,
                scale: 0,
            },
        );
        let table_obj = KbObject::new(
            ObjectId::new("a-tbl").unwrap(),
            "TableClash",
            ObjectKind::Table,
        );
        let attr_obj =
            make_domain_concrete("z-att", "TableClash", DataType::Varchar { length: 20 });
        let catalog = catalog_of(vec![module_obj, domain_obj, table_obj, attr_obj]);
        let mut resolver = CatalogTypeResolver::new(&catalog);

        assert_eq!(
            resolver.resolve("SharedName").unwrap_err(),
            "referenced object 'SharedName' is not a Domain or Attribute"
        );
        assert_eq!(
            resolver.resolve("TableClash").unwrap_err(),
            "referenced object 'TableClash' is not a Domain or Attribute"
        );
    }

    #[test]
    fn preserves_exact_validation_error_messages() {
        let missing_ref_dom = {
            let mut obj = KbObject::new(
                ObjectId::new("d-noref").unwrap(),
                "NoRefDom",
                ObjectKind::Domain,
            );
            obj.source_parts.push(SourcePart {
                name: "TYPE".into(),
                source: r#"{"based_on":"BaseDom"}"#.into(),
            });
            obj
        };
        let base_dom = make_domain_concrete(
            "d-base",
            "BaseDom",
            DataType::Numeric {
                precision: 8,
                scale: 0,
            },
        );
        let base_attr = make_based_on(
            "a-base",
            "BaseAttr",
            ObjectKind::Attribute,
            "d-base",
            "BaseDom",
        );
        let dom_on_attr =
            make_based_on("d-bad", "BadDom", ObjectKind::Domain, "a-base", "BaseAttr");
        let missing_target_dom = {
            let mut obj = KbObject::new(
                ObjectId::new("d-dangling").unwrap(),
                "DanglingDom",
                ObjectKind::Domain,
            );
            obj.source_parts.push(SourcePart {
                name: "TYPE".into(),
                source: r#"{"based_on":"GhostDom"}"#.into(),
            });
            obj
        };
        let catalog = catalog_of(vec![
            base_dom,
            base_attr,
            missing_ref_dom,
            dom_on_attr,
            missing_target_dom,
        ]);
        let mut resolver = CatalogTypeResolver::new(&catalog);

        assert_eq!(
            resolver.resolve("UnknownObj").unwrap_err(),
            "referenced Domain or Attribute 'UnknownObj' was not found in catalog"
        );
        assert_eq!(
            resolver.resolve("NoRefDom").unwrap_err(),
            "Domain 'NoRefDom' is based on 'BaseDom' without an explicit BasedOn reference"
        );
        assert_eq!(
            resolver.resolve("BadDom").unwrap_err(),
            "domain 'BadDom' cannot be based on non-domain 'BaseAttr'"
        );
        assert_eq!(
            resolver.resolve("DanglingDom").unwrap_err(),
            "chained based_on target 'GhostDom' was not found"
        );
    }
}
