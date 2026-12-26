use super::*;
use crate::udm::client::*;
use crate::udm::decoder::{build_token_data_list, encode_blob};

#[test]
fn read_procedure_with_parts_and_references() {
    let client = Arc::new(UdmClient::new_in_memory());

    // Target called procedure
    client
        .insert_model_entity_version(ModelEntityVersionRecord {
            model_id: 1,
            entity_type_id: 38, // Procedure
            entity_id: 200,
            entity_version_id: 1,
            name: "PChildProcess".to_string(),
        })
        .unwrap();

    // Main caller procedure
    client
        .insert_model_entity_version(ModelEntityVersionRecord {
            model_id: 1,
            entity_type_id: 38,
            entity_id: 100,
            entity_version_id: 1,
            name: "PMainCaller".to_string(),
        })
        .unwrap();

    // Source part (Procedure, id 100 in GeneXus 18)
    let source_code = "For Each\n    Call(PChildProcess)\nEndFor";
    let source_xml = build_token_data_list(source_code);
    let source_blob = encode_blob(&source_xml, true).unwrap();

    client
        .insert_entity_version(EntityVersionRecord {
            entity_type_id: 100, // Source Part
            entity_id: 1001,
            entity_version_id: 1,
            data: source_blob,
            properties: None,
        })
        .unwrap();

    client
        .insert_composition(EntityVersionCompositionRecord {
            compound_entity_type_id: 38,
            compound_entity_id: 100,
            compound_entity_version_id: 1,
            component_entity_type_id: 100,
            component_entity_id: 1001,
            component_entity_version_id: 1,
        })
        .unwrap();

    // Rules part (Type 102)
    let rules_code = "NoAccept(&UserId);";
    let rules_xml = build_token_data_list(rules_code);
    let rules_blob = encode_blob(&rules_xml, true).unwrap();

    client
        .insert_entity_version(EntityVersionRecord {
            entity_type_id: 102, // Rules Part
            entity_id: 1002,
            entity_version_id: 1,
            data: rules_blob,
            properties: None,
        })
        .unwrap();

    client
        .insert_composition(EntityVersionCompositionRecord {
            compound_entity_type_id: 38,
            compound_entity_id: 100,
            compound_entity_version_id: 1,
            component_entity_type_id: 102,
            component_entity_id: 1002,
            component_entity_version_id: 1,
        })
        .unwrap();

    // Cross reference: PMainCaller calls PChildProcess
    client
        .insert_cross_reference(ModelCrossReferenceRecord {
            model_id: 1,
            from_entity_type_id: 38,
            from_entity_id: 100,
            to_entity_type_id: 38,
            to_entity_id: 200,
            reference_type: 1, // Calls
        })
        .unwrap();

    let reader = UdmReader::new(client);
    let catalog = reader.read_catalog().expect("read catalog");

    let obj = catalog
        .get(&ObjectId::new("pmaincaller").unwrap())
        .expect("find pmaincaller");

    assert_eq!(obj.name, "PMainCaller");
    assert_eq!(obj.kind, ObjectKind::Procedure);
    assert_eq!(obj.source_parts.len(), 2);

    let src = obj
        .source_parts
        .iter()
        .find(|p| p.name == "SOURCE")
        .unwrap();
    assert_eq!(src.source, source_code);

    let rules = obj.source_parts.iter().find(|p| p.name == "RULES").unwrap();
    assert_eq!(rules.source, rules_code);

    assert_eq!(obj.references.len(), 1);
    assert_eq!(obj.references[0].kind, ReferenceKind::Calls);
    assert_eq!(
        obj.references[0].target,
        ObjectId::new("pchildprocess").unwrap()
    );
}

#[test]
fn read_part_selectively() {
    let client = Arc::new(UdmClient::new_in_memory());

    let code = "Event 'Click'\n    Msg('Hello')\nEndEvent";
    let xml = build_token_data_list(code);
    let blob = encode_blob(&xml, true).unwrap();

    client
        .insert_entity_version(EntityVersionRecord {
            entity_type_id: 97, // Events
            entity_id: 501,
            entity_version_id: 1,
            data: blob,
            properties: None,
        })
        .unwrap();

    client
        .insert_composition(EntityVersionCompositionRecord {
            compound_entity_type_id: 47, // WebPanel
            compound_entity_id: 50,
            compound_entity_version_id: 1,
            component_entity_type_id: 97,
            component_entity_id: 501,
            component_entity_version_id: 1,
        })
        .unwrap();

    let reader = UdmReader::new(client);
    let events = reader
        .read_part(47, 50, 1, UdmPartKind::Events)
        .expect("read events part")
        .expect("part should exist");

    assert_eq!(events, code);

    let non_existent = reader
        .read_part(47, 50, 1, UdmPartKind::WebForm)
        .expect("read webform part");
    assert!(non_existent.is_none());
}

/// A component part outside the served space (Documentation, 95) used to be
/// emitted as `UNKNOWN`; two of them made the catalog refuse the object.
#[test]
fn hydrate_skips_parts_outside_the_served_space_instead_of_naming_them_unknown() {
    let client = Arc::new(UdmClient::new_in_memory());
    client
        .insert_model_entity_version(ModelEntityVersionRecord {
            model_id: 1,
            entity_type_id: 38,
            entity_id: 100,
            entity_version_id: 1,
            name: "PWithDocs".to_string(),
        })
        .unwrap();
    for (component_type, component_id) in [(95, 1), (98, 2), (100, 3)] {
        client
            .insert_entity_version(EntityVersionRecord {
                entity_type_id: component_type,
                entity_id: component_id,
                entity_version_id: 1,
                data: encode_blob(&build_token_data_list("x = 1"), true).unwrap(),
                properties: None,
            })
            .unwrap();
        client
            .insert_composition(EntityVersionCompositionRecord {
                compound_entity_type_id: 38,
                compound_entity_id: 100,
                compound_entity_version_id: 1,
                component_entity_type_id: component_type,
                component_entity_id: component_id,
                component_entity_version_id: 1,
            })
            .unwrap();
    }

    let reader = UdmReader::new(client);
    let objects = reader.read_all_objects().expect("hydrate");
    let names: Vec<&str> = objects[0]
        .source_parts
        .iter()
        .map(|p| p.name.as_str())
        .collect();
    assert_eq!(names, vec!["SOURCE"]);
    assert!(reader.read_catalog().is_ok());
}

/// An empty stored payload is an empty part, not a missing one.
#[test]
fn empty_payload_is_served_as_an_empty_part() {
    let client = Arc::new(UdmClient::new_in_memory());
    client
        .insert_model_entity_version(ModelEntityVersionRecord {
            model_id: 1,
            entity_type_id: 38,
            entity_id: 100,
            entity_version_id: 1,
            name: "PEmptyRules".to_string(),
        })
        .unwrap();
    client
        .insert_entity_version(EntityVersionRecord {
            entity_type_id: 102,
            entity_id: 7,
            entity_version_id: 1,
            data: Vec::new(),
            properties: None,
        })
        .unwrap();
    client
        .insert_composition(EntityVersionCompositionRecord {
            compound_entity_type_id: 38,
            compound_entity_id: 100,
            compound_entity_version_id: 1,
            component_entity_type_id: 102,
            component_entity_id: 7,
            component_entity_version_id: 1,
        })
        .unwrap();

    let reader = UdmReader::new(client);
    let loaded = reader
        .load_object_by_name("PEmptyRules", Some(&["RULES".to_string()]))
        .expect("load")
        .expect("object");
    assert_eq!(loaded.object.source_parts.len(), 1);
    assert_eq!(loaded.object.source_parts[0].name, "RULES");
    assert_eq!(loaded.object.source_parts[0].source, "");
    assert_eq!(loaded.stored_parts, vec!["RULES"]);
}

/// A composition whose version row is missing is an inconsistent model. It is
/// refused, never reported as an empty or absent part.
#[test]
fn composition_without_an_entity_version_row_fails_the_read() {
    let client = Arc::new(UdmClient::new_in_memory());
    client
        .insert_model_entity_version(ModelEntityVersionRecord {
            model_id: 1,
            entity_type_id: 38,
            entity_id: 100,
            entity_version_id: 1,
            name: "PDangling".to_string(),
        })
        .unwrap();
    client
        .insert_composition(EntityVersionCompositionRecord {
            compound_entity_type_id: 38,
            compound_entity_id: 100,
            compound_entity_version_id: 1,
            component_entity_type_id: 100,
            component_entity_id: 9,
            component_entity_version_id: 1,
        })
        .unwrap();

    let reader = UdmReader::new(client);
    let error = reader.load_object_by_name("PDangling", None).unwrap_err();
    assert!(error.contains("no EntityVersion row"), "{error}");
}

/// `WWTrn353` (KBTeste) has two cross-reference rows to one target under the same
/// reference type and different link types. The catalog allows one (kind, target) pair,
/// so the reader must emit it once instead of refusing the object.
#[test]
fn repeated_cross_reference_pair_is_one_reference() {
    let client = Arc::new(UdmClient::new_in_memory());
    for (id, name) in [(100, "PCaller"), (200, "PCallee")] {
        client
            .insert_model_entity_version(ModelEntityVersionRecord {
                model_id: 1,
                entity_type_id: 38,
                entity_id: id,
                entity_version_id: 1,
                name: name.to_string(),
            })
            .unwrap();
    }
    let row = ModelCrossReferenceRecord {
        model_id: 1,
        from_entity_type_id: 38,
        from_entity_id: 100,
        to_entity_type_id: 38,
        to_entity_id: 200,
        reference_type: 0,
    };
    client.insert_cross_reference(row.clone()).unwrap();
    client.insert_cross_reference(row).unwrap();

    let catalog = UdmReader::new(client).read_catalog().expect("catalog");
    let caller = catalog
        .get(&ObjectId::new("pcaller").unwrap())
        .expect("caller");
    assert_eq!(caller.references.len(), 1, "{:?}", caller.references);
}

/// Two objects that map to one catalog id would overwrite each other in the catalog.
/// The read must refuse, never drop one of them.
#[test]
fn two_procedures_with_one_name_are_refused_not_dropped() {
    let client = Arc::new(UdmClient::new_in_memory());
    for id in [100, 101] {
        client
            .insert_model_entity_version(ModelEntityVersionRecord {
                model_id: 1,
                entity_type_id: 38,
                entity_id: id,
                entity_version_id: 1,
                name: "PDup".to_string(),
            })
            .unwrap();
    }
    // Two Procedures of one name would be two classes of one name: the catalog refuses the
    // pair by name. Neither object is dropped.
    let error = UdmReader::new(client).read_catalog().unwrap_err();
    assert!(error.contains("duplicate object name 'PDup'"), "{error}");
}

/// A token list that does not extract must fail; the raw XML is never served as
/// the part's source.
#[test]
fn malformed_token_list_is_an_error_not_raw_xml() {
    let client = Arc::new(UdmClient::new_in_memory());
    client
        .insert_model_entity_version(ModelEntityVersionRecord {
            model_id: 1,
            entity_type_id: 38,
            entity_id: 100,
            entity_version_id: 1,
            name: "PBrokenToken".to_string(),
        })
        .unwrap();
    let broken = "<TokenDataList><Word>unclosed";
    client
        .insert_entity_version(EntityVersionRecord {
            entity_type_id: 100,
            entity_id: 8,
            entity_version_id: 1,
            data: encode_blob(broken, true).unwrap(),
            properties: None,
        })
        .unwrap();
    client
        .insert_composition(EntityVersionCompositionRecord {
            compound_entity_type_id: 38,
            compound_entity_id: 100,
            compound_entity_version_id: 1,
            component_entity_type_id: 100,
            component_entity_id: 8,
            component_entity_version_id: 1,
        })
        .unwrap();

    let reader = UdmReader::new(client);
    assert!(reader.load_object_by_name("PBrokenToken", None).is_err());
}

#[test]
fn a_procedure_with_no_source_part_is_refused_by_name_not_skipped() {
    // KBTeste Plan072Proc (38|15), GenerateObject True: its active version has no SOURCE part among the
    // composition rows the reader reads. The engine refuses it by name and never marks it not generated.
    let mut procedure = crate::catalog::KbObject::new(
        crate::catalog::ObjectId::new("plan072proc").unwrap(),
        "Plan072Proc",
        ObjectKind::Procedure,
    );
    refuse_without_parts(&mut procedure, ObjectKind::Procedure, 0, false);
    assert_eq!(procedure.refusal.as_deref(), Some(NO_SOURCE_REFUSAL));
    assert!(
        procedure.not_generated.is_none(),
        "{:?}",
        procedure.not_generated
    );
}

#[test]
fn a_procedure_with_parts_but_no_source_part_is_refused_by_name() {
    let mut procedure = crate::catalog::KbObject::new(
        crate::catalog::ObjectId::new("rulesonly").unwrap(),
        "RulesOnly",
        ObjectKind::Procedure,
    );
    refuse_without_parts(&mut procedure, ObjectKind::Procedure, 2, false);
    assert_eq!(procedure.refusal.as_deref(), Some(NO_SOURCE_REFUSAL));
    assert!(procedure.not_generated.is_none());
}

#[test]
fn a_procedure_with_a_source_part_is_not_refused_by_the_source_rule() {
    let mut procedure = crate::catalog::KbObject::new(
        crate::catalog::ObjectId::new("withsource").unwrap(),
        "WithSource",
        ObjectKind::Procedure,
    );
    refuse_without_parts(&mut procedure, ObjectKind::Procedure, 1, true);
    assert!(procedure.refusal.is_none(), "{:?}", procedure.refusal);
    assert!(procedure.not_generated.is_none());
}

#[test]
fn a_module_with_no_parts_is_exempt() {
    let mut module = crate::catalog::KbObject::new(
        crate::catalog::ObjectId::new("folder").unwrap(),
        "Folder",
        ObjectKind::Module,
    );
    refuse_without_parts(&mut module, ObjectKind::Module, 0, false);
    assert!(module.refusal.is_none(), "{:?}", module.refusal);
}

#[test]
fn a_generate_object_false_procedure_with_no_parts_stays_not_generated() {
    // The stored GenerateObject False decided the object before the parts were read: its reason stays,
    // and no refusal is added on top of it.
    let mut procedure = crate::catalog::KbObject::new(
        crate::catalog::ObjectId::new("plan072proc").unwrap(),
        "Plan072Proc",
        ObjectKind::Procedure,
    );
    procedure.not_generated = Some("GenerateObject is False".into());
    refuse_without_parts(&mut procedure, ObjectKind::Procedure, 0, false);
    assert_eq!(
        procedure.not_generated.as_deref(),
        Some("GenerateObject is False")
    );
    assert!(procedure.refusal.is_none(), "{:?}", procedure.refusal);
}

#[test]
fn primitive_procedure_reads_do_not_scan_unrelated_sdt_roots() {
    let client = Arc::new(UdmClient::new_in_memory());
    let mut procedure = KbObject::new(
        ObjectId::new("PrimitiveOnly").unwrap(),
        "PrimitiveOnly",
        ObjectKind::Procedure,
    );
    procedure.source_parts = vec![
        SourcePart { name: "SOURCE".into(), source: "&Flag = True".into() },
        SourcePart { name: "VARIABLES".into(), source: "<Variables><Variable Name=\"Flag\"><Properties><Property><Name>ATTCUSTOMTYPE</Name><Value>&lt;AttCustomType&gt;&lt;DataType&gt;15&lt;/DataType&gt;&lt;/AttCustomType&gt;</Value></Property></Properties></Variable></Variables>".into() },
    ];
    crate::udm::writer::UdmWriter::new(client.clone())
        .create_object(&procedure)
        .unwrap();
    for mode in 0..3 {
        let reader = UdmReader::new(client.clone());
        match mode {
            0 => {
                assert!(
                    reader
                        .read_object_by_name("PrimitiveOnly")
                        .unwrap()
                        .unwrap()
                        .refusal
                        .is_none()
                );
            }
            1 => {
                reader
                    .load_object_by_name("PrimitiveOnly", None)
                    .unwrap()
                    .unwrap();
            }
            _ => {
                reader
                    .read_closure_by_name("PrimitiveOnly")
                    .unwrap()
                    .unwrap();
            }
        }
        assert!(
            reader.root_collections.read().unwrap().is_empty(),
            "mode {mode} scanned every SDT for primitive variables"
        );
    }
}

#[test]
fn a_structured_data_type_with_no_parts_stays_refused() {
    let mut sdt = crate::catalog::KbObject::new(
        crate::catalog::ObjectId::new("emptysdt").unwrap(),
        "EmptySdt",
        ObjectKind::StructuredDataType,
    );
    refuse_without_parts(&mut sdt, ObjectKind::StructuredDataType, 0, false);
    assert!(sdt.refusal.is_some());
    assert!(sdt.not_generated.is_none());
}

fn live_test_connection_info() -> crate::udm::connection::KbConnectionInfo {
    crate::udm::connection::KbConnectionInfo {
        server_instance: "(LocalDB)\\GxEngineTestHook".to_string(),
        db_name: "gx_engine_test_hook".to_string(),
        auth_mode: crate::udm::connection::AuthMode::Integrated,
        create_db_in_kb_folder: None,
        directory: None,
        data_file: None,
        log_file: None,
        host_name: None,
        detach_on_close: None,
    }
}

fn hex_upper(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        use std::fmt::Write;
        write!(out, "{b:02X}").unwrap();
    }
    out
}

/// Parses `(t, i)` pairs from `JOIN (VALUES (t1, i1), (t2, i2))` in a scoped cross-reference query.
fn parse_values_pairs(sql: &str) -> Vec<(i32, i32)> {
    let start = sql.find("VALUES ").expect("VALUES clause") + "VALUES ".len();
    let end = sql[start..].find(") AS k").expect("AS k") + start;
    let body = &sql[start..end];
    body.split("), (")
        .map(|part| {
            let trimmed = part.trim_matches(|c| c == '(' || c == ')' || c == ' ');
            let mut nums = trimmed.split(',').map(|s| s.trim().parse::<i32>().unwrap());
            (nums.next().unwrap(), nums.next().unwrap())
        })
        .collect()
}

/// Builds a live `UdmClient` backed by an in-memory SQL hook that serves `EntityType`,
/// `ModelEntityVersion`, `EntityVersionComposition`, `EntityVersion`, `ModelCrossReference`,
/// and `Entity` (root module / properties) queries while recording every SQL statement executed.
fn live_sql_capture_fixture(
    objects: Vec<(i32, i32, i32, &'static str, &'static str)>,
    cross_refs: Vec<(i32, i32, i32, i32, i32)>,
) -> (Arc<UdmClient>, Arc<std::sync::Mutex<Vec<String>>>) {
    let captured = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let captured_hook = Arc::clone(&captured);

    let entity_types_raw = InMemoryDatabase::new()
        .entity_types
        .iter()
        .map(|et| format!("{}\t{}\t{}", et.entity_type_id, et.name, et.namespace))
        .collect::<Vec<_>>()
        .join("\n");

    let active_objects_raw = objects
        .iter()
        .map(|(ty, id, ver, name, _)| format!("{ty}\t{id}\t{ver}\t{name}"))
        .collect::<Vec<_>>()
        .join("\n");

    let mut comp_rows: Vec<(i32, i32, i32, i32, i32, i32)> = Vec::new();
    let mut part_rows: Vec<(i32, i32, i32, Vec<u8>)> = Vec::new();
    for (ty, id, ver, _name, src) in &objects {
        let comp_id = id * 10 + 1;
        let xml = build_token_data_list(src);
        let blob = encode_blob(&xml, true).unwrap();
        comp_rows.push((*ty, *id, *ver, 100, comp_id, 1));
        part_rows.push((100, comp_id, 1, blob));
    }

    let client = UdmClient::from_connection_info(live_test_connection_info()).with_live_sql_hook(
        move |sql| {
            captured_hook.lock().unwrap().push(sql.to_string());
            if sql.contains("FROM EntityType") {
                return Ok(entity_types_raw.clone());
            }
            if sql.contains("FROM ModelEntityVersion") && sql.contains("EntityGuid") {
                // system_root_module query: no root module in fixture.
                return Ok(String::new());
            }
            if sql.contains("FROM ModelEntityVersion") && sql.contains("ModelEntityVersionName") {
                return Ok(active_objects_raw.clone());
            }
            if sql.contains("FROM EntityVersionComposition") {
                if sql.contains("JOIN (VALUES ") {
                    let mut out = Vec::new();
                    for &(ct, ci, cv, pt, pi, pv) in &comp_rows {
                        if sql.contains(&format!("({ct}, {ci}, {cv})")) {
                            out.push(format!("{ct}\t{ci}\t{cv}\t{pt}\t{pi}\t{pv}"));
                        }
                    }
                    return Ok(out.join("\n"));
                }
                let mut out = Vec::new();
                for &(ct, ci, cv, pt, pi, pv) in &comp_rows {
                    if sql.contains(&format!("CompoundEntityTypeId = {ct}"))
                        && sql.contains(&format!("CompoundEntityId = {ci}"))
                        && sql.contains(&format!("CompoundEntityVersionId = {cv}"))
                    {
                        out.push(format!("{pt}\t{pi}\t{pv}"));
                    }
                }
                return Ok(out.join("\n"));
            }
            if sql.contains("FROM EntityVersion") && sql.contains("EntityVersionData") {
                if sql.contains("JOIN (VALUES ") {
                    let mut out = Vec::new();
                    for (pt, pi, pv, blob) in &part_rows {
                        if sql.contains(&format!("({pt}, {pi}, {pv})")) {
                            out.push(format!(
                                "{pt}\t{pi}\t{pv}\t{}\t{}\t0\t",
                                blob.len(),
                                hex_upper(blob)
                            ));
                        }
                    }
                    return Ok(out.join("\n"));
                }
                let mut out = Vec::new();
                for (pt, pi, pv, blob) in &part_rows {
                    if sql.contains(&format!("EntityTypeId = {pt}"))
                        && sql.contains(&format!("EntityId = {pi}"))
                        && sql.contains(&format!("EntityVersionId = {pv}"))
                    {
                        out.push(format!("PRESENT\t{}\t{}\t0\t", blob.len(), hex_upper(blob)));
                    }
                }
                return Ok(out.join("\n"));
            }
            if sql.contains("FROM ModelCrossReference") {
                if sql.contains("JOIN (VALUES ") {
                    let pairs = parse_values_pairs(sql);
                    let mut out = Vec::new();
                    for &(ft, fi, tt, ti, rt) in &cross_refs {
                        if pairs.contains(&(ft, fi)) {
                            out.push(format!("{ft}\t{fi}\t{tt}\t{ti}\t{rt}"));
                        }
                    }
                    return Ok(out.join("\n"));
                }
                let out = cross_refs
                    .iter()
                    .map(|&(ft, fi, tt, ti, rt)| format!("{ft}\t{fi}\t{tt}\t{ti}\t{rt}"))
                    .collect::<Vec<_>>()
                    .join("\n");
                return Ok(out);
            }
            // Generate/Main property lookups return no overrides.
            Ok(String::new())
        },
    );

    (Arc::new(client), captured)
}

#[test]
fn read_object_by_name_and_read_object_scope_cross_reference_sql_to_target_entity() {
    let objects = vec![
        (38, 100, 1, "PTarget", "Call(PCallee)"),
        (38, 200, 1, "PCallee", "&x = 1"),
        (38, 300, 1, "PUnrelatedA", "Call(PUnrelatedB)"),
        (38, 400, 1, "PUnrelatedB", "&y = 2"),
    ];
    let cross_refs = vec![
        (38, 100, 38, 200, 1), // PTarget -> PCallee
        (38, 300, 38, 400, 1), // PUnrelatedA -> PUnrelatedB
    ];

    let (client, captured) = live_sql_capture_fixture(objects, cross_refs);
    let reader = UdmReader::new(Arc::clone(&client));

    let obj = reader
        .read_object_by_name("PTarget")
        .expect("read_object_by_name")
        .expect("target exists");
    assert_eq!(obj.name, "PTarget");
    assert_eq!(obj.references.len(), 1);
    assert_eq!(obj.references[0].kind, ReferenceKind::Calls);
    assert_eq!(obj.references[0].target, ObjectId::new("pcallee").unwrap());

    let xr_queries: Vec<String> = captured
        .lock()
        .unwrap()
        .iter()
        .filter(|sql| sql.contains("FROM ModelCrossReference"))
        .cloned()
        .collect();
    assert_eq!(
        xr_queries.len(),
        1,
        "expected exactly one scoped ModelCrossReference query: {xr_queries:?}"
    );
    assert!(
        xr_queries[0].contains("JOIN (VALUES (38, 100)) AS k(t, i)"),
        "expected scoped VALUES for target entity only: {}",
        xr_queries[0]
    );

    // Only PTarget's cross-references were transferred into client storage; unrelated rows were not.
    let stored_xrs: Vec<ModelCrossReferenceRecord> = client
        .storage_for_test()
        .read()
        .unwrap()
        .model_cross_references
        .values()
        .flatten()
        .cloned()
        .collect();
    assert_eq!(stored_xrs.len(), 1);
    assert_eq!(stored_xrs[0].from_entity_id, 100);
    assert_eq!(stored_xrs[0].to_entity_id, 200);

    // Repeated read_object_by_name and read_object for the covered target issue zero new XR queries.
    let obj_repeat = reader
        .read_object_by_name("PTarget")
        .expect("repeat read_object_by_name")
        .expect("target exists");
    let obj_by_id = reader.read_object(38, 100).expect("read_object");
    assert_eq!(obj_repeat, obj);
    assert_eq!(obj_by_id, obj);

    let xr_queries_after: Vec<String> = captured
        .lock()
        .unwrap()
        .iter()
        .filter(|sql| sql.contains("FROM ModelCrossReference"))
        .cloned()
        .collect();
    assert_eq!(
        xr_queries_after.len(),
        1,
        "covered entity must not re-query ModelCrossReference"
    );
}

#[test]
fn read_closure_by_name_scopes_cross_references_per_wave_and_skips_covered_entities() {
    let objects = vec![
        (38, 100, 1, "PEntry", "Call(PMiddle)"),
        (38, 200, 1, "PMiddle", "Call(PLeaf)"),
        (38, 300, 1, "PLeaf", "&done = 1"),
        (38, 400, 1, "PUnrelatedA", "Call(PUnrelatedB)"),
        (38, 500, 1, "PUnrelatedB", "&other = 2"),
    ];
    let cross_refs = vec![
        (38, 100, 38, 200, 1), // PEntry -> PMiddle
        (38, 200, 38, 300, 1), // PMiddle -> PLeaf
        (38, 400, 38, 500, 1), // PUnrelatedA -> PUnrelatedB
    ];

    let (client, captured) = live_sql_capture_fixture(objects.clone(), cross_refs.clone());
    let reader = UdmReader::new(Arc::clone(&client));

    let (entry_id, closure_objs) = reader
        .read_closure_by_name("PEntry")
        .expect("read_closure_by_name")
        .expect("entry exists");
    assert_eq!(entry_id, ObjectId::new("pentry").unwrap());
    let names: Vec<&str> = closure_objs.iter().map(|o| o.name.as_str()).collect();
    assert_eq!(names, vec!["PEntry", "PLeaf", "PMiddle"]);

    let xr_queries: Vec<String> = captured
        .lock()
        .unwrap()
        .iter()
        .filter(|sql| sql.contains("FROM ModelCrossReference"))
        .cloned()
        .collect();
    assert_eq!(
        xr_queries.len(),
        3,
        "expected one scoped ModelCrossReference query per wave: {xr_queries:?}"
    );
    assert!(
        xr_queries.iter().all(|q| q.contains("JOIN (VALUES ")),
        "closure must execute zero full-table ModelCrossReference queries: {xr_queries:?}"
    );
    assert!(xr_queries[0].contains("VALUES (38, 100)"));
    assert!(xr_queries[1].contains("VALUES (38, 200)"));
    assert!(xr_queries[2].contains("VALUES (38, 300)"));

    // Unrelated cross-references were never transferred.
    let stored_xrs: Vec<ModelCrossReferenceRecord> = client
        .storage_for_test()
        .read()
        .unwrap()
        .model_cross_references
        .values()
        .flatten()
        .cloned()
        .collect();
    assert_eq!(stored_xrs.len(), 2);
    assert!(stored_xrs.iter().all(|xr| xr.from_entity_id != 400));

    // Repeating read_closure_by_name on the same client executes zero new ModelCrossReference queries.
    let (entry_id_2, closure_objs_2) = reader
        .read_closure_by_name("PEntry")
        .expect("repeat read_closure_by_name")
        .expect("entry exists");
    assert_eq!(entry_id_2, entry_id);
    assert_eq!(closure_objs_2, closure_objs);

    let xr_queries_after: Vec<String> = captured
        .lock()
        .unwrap()
        .iter()
        .filter(|sql| sql.contains("FROM ModelCrossReference"))
        .cloned()
        .collect();
    assert_eq!(
        xr_queries_after.len(),
        3,
        "repeated closure call must skip already-covered entities"
    );

    // Output parity check against in-memory client (which does not use live prefetch).
    let mem_client = Arc::new(UdmClient::new_in_memory());
    for (ty, id, ver, name, src) in &objects {
        mem_client
            .insert_model_entity_version(ModelEntityVersionRecord {
                model_id: 1,
                entity_type_id: *ty,
                entity_id: *id,
                entity_version_id: *ver,
                name: (*name).to_string(),
            })
            .unwrap();
        let comp_id = id * 10 + 1;
        mem_client
            .insert_entity_version(EntityVersionRecord {
                entity_type_id: 100,
                entity_id: comp_id,
                entity_version_id: 1,
                data: encode_blob(&build_token_data_list(src), true).unwrap(),
                properties: None,
            })
            .unwrap();
        mem_client
            .insert_composition(EntityVersionCompositionRecord {
                compound_entity_type_id: *ty,
                compound_entity_id: *id,
                compound_entity_version_id: *ver,
                component_entity_type_id: 100,
                component_entity_id: comp_id,
                component_entity_version_id: 1,
            })
            .unwrap();
    }
    for (ft, fi, tt, ti, rt) in &cross_refs {
        mem_client
            .insert_cross_reference(ModelCrossReferenceRecord {
                model_id: 1,
                from_entity_type_id: *ft,
                from_entity_id: *fi,
                to_entity_type_id: *tt,
                to_entity_id: *ti,
                reference_type: *rt,
            })
            .unwrap();
    }
    let mem_reader = UdmReader::new(mem_client);
    let (_, mem_closure) = mem_reader
        .read_closure_by_name("PEntry")
        .expect("in-memory closure")
        .expect("entry exists");
    assert_eq!(closure_objs, mem_closure);
}

#[test]
fn read_catalog_preserves_reader_order_of_parts_and_references() {
    let client = Arc::new(UdmClient::new_in_memory());

    for (entity_id, name) in [
        (100, "PMain"),
        (201, "PZeta"),
        (202, "PAlpha"),
        (203, "PMiddle"),
    ] {
        client
            .insert_model_entity_version(ModelEntityVersionRecord {
                model_id: 1,
                entity_type_id: 38,
                entity_id,
                entity_version_id: 1,
                name: name.to_string(),
            })
            .unwrap();
    }

    // Insert compositions in reverse-alphabetical order: SOURCE, RULES, CONDITIONS.
    let part_specs = [
        (
            100,
            1001,
            encode_blob(&build_token_data_list("Msg('hi')"), true).unwrap(),
        ),
        (
            102,
            1002,
            encode_blob(&build_token_data_list("parm(in:&x);"), true).unwrap(),
        ),
        (
            89,
            1003,
            encode_blob(&build_token_data_list("&x > 0;"), true).unwrap(),
        ),
    ];
    for (part_type, part_id, data) in part_specs {
        client
            .insert_entity_version(EntityVersionRecord {
                entity_type_id: part_type,
                entity_id: part_id,
                entity_version_id: 1,
                data,
                properties: None,
            })
            .unwrap();
        client
            .insert_composition(EntityVersionCompositionRecord {
                compound_entity_type_id: 38,
                compound_entity_id: 100,
                compound_entity_version_id: 1,
                component_entity_type_id: part_type,
                component_entity_id: part_id,
                component_entity_version_id: 1,
            })
            .unwrap();
    }

    // Insert cross-references in non-alphabetical order: PZeta, PAlpha, PMiddle.
    for (target_id, ref_type) in [(201, 1), (202, 2), (203, 1)] {
        client
            .insert_cross_reference(ModelCrossReferenceRecord {
                model_id: 1,
                from_entity_type_id: 38,
                from_entity_id: 100,
                to_entity_type_id: 38,
                to_entity_id: target_id,
                reference_type: ref_type,
            })
            .unwrap();
    }

    let catalog = UdmReader::new(client).read_catalog().expect("read catalog");
    let main = catalog
        .get(&ObjectId::new("pmain").unwrap())
        .expect("pmain object");
    let part_names: Vec<&str> = main.source_parts.iter().map(|p| p.name.as_str()).collect();
    assert_eq!(part_names, ["SOURCE", "RULES", "CONDITIONS"]);
    let ref_targets: Vec<&str> = main.references.iter().map(|r| r.target.as_str()).collect();
    assert_eq!(ref_targets, ["pzeta", "palpha", "pmiddle"]);
}

#[test]
fn read_catalog_rejects_invalid_catalog_via_validate() {
    let client = Arc::new(UdmClient::new_in_memory());
    client
        .insert_model_entity_version(ModelEntityVersionRecord {
            model_id: 1,
            entity_type_id: 38,
            entity_id: 100,
            entity_version_id: 1,
            name: "PBadSource".to_string(),
        })
        .unwrap();
    client
        .insert_entity_version(EntityVersionRecord {
            entity_type_id: 100,
            entity_id: 1001,
            entity_version_id: 1,
            data: encode_blob("Msg('a\0b')", false).unwrap(),
            properties: None,
        })
        .unwrap();
    client
        .insert_composition(EntityVersionCompositionRecord {
            compound_entity_type_id: 38,
            compound_entity_id: 100,
            compound_entity_version_id: 1,
            component_entity_type_id: 100,
            component_entity_id: 1001,
            component_entity_version_id: 1,
        })
        .unwrap();

    let err = UdmReader::new(client)
        .read_catalog()
        .expect_err("source with NUL byte must fail validation");
    assert!(
        err.starts_with("Catalog validation failed: ") && err.contains("contains a NUL byte"),
        "unexpected error: {err}"
    );
}

#[derive(Clone)]
struct SdtFixtureSpec {
    entity_id: i32,
    name: String,
    collection_root: bool,
    item_name: Option<String>,
    external_namespace: Option<String>,
    /// Number of child items under the root level (total nodes = 1 root level + item_count).
    item_count: usize,
    /// Optional nested level with one item inside it.
    include_nested_level: bool,
    /// Optional colliding item ID equal to root level ID.
    duplicate_root_node_id: bool,
}

/// Builds a live `UdmClient` backed by an in-memory SQL hook containing 1 Procedure referencing
/// `target_sdt` plus `extra_sdts`, supporting `SDT`, `SDTStructure`, `SDTLevelEntity`,
/// `SDTItemEntity`, `Variables`, `Source`, `ExternalNamespace`, KB root name, `prefetch_model_parts`,
/// and `prefetch_keys`, while recording every SQL statement executed.
fn live_sdt_sql_capture_fixture(
    proc_name: &str,
    proc_id: i32,
    referenced_sdt_id: i32,
    sdts: Vec<SdtFixtureSpec>,
    kb_name: Option<&str>,
) -> (Arc<UdmClient>, Arc<std::sync::Mutex<Vec<String>>>) {
    let captured = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let captured_hook = Arc::clone(&captured);

    let entity_types_raw = InMemoryDatabase::new()
        .entity_types
        .iter()
        .map(|et| format!("{}\t{}\t{}", et.entity_type_id, et.name, et.namespace))
        .collect::<Vec<_>>()
        .join("\n");

    let mut active_objects: Vec<(i32, i32, i32, String)> = Vec::new();
    let mut comp_rows: Vec<(i32, i32, i32, i32, i32, i32)> = Vec::new();
    // (entity_type, entity_id, version_id, data_blob, properties_opt)
    type EvRow = (i32, i32, i32, Vec<u8>, Option<String>);
    let mut ev_rows: Vec<EvRow> = Vec::new();
    let mut cross_refs: Vec<(i32, i32, i32, i32, i32)> = Vec::new();

    // KB root entity (EntityType 9, EntityId 1, Version 1) for knowledge_base_name fallback.
    if let Some(name) = kb_name {
        let props = format!(
            "<Properties><Property><Name>Name</Name><Value>{name}</Value></Property></Properties>"
        );
        ev_rows.push((9, 1, 1, Vec::new(), Some(props)));
    }

    // Target Procedure (EntityType 38) with SOURCE (100) and VARIABLES (105) referencing referenced_sdt_id.
    active_objects.push((38, proc_id, 1, proc_name.to_string()));
    let proc_source_id = proc_id * 100 + 1;
    let proc_vars_id = proc_id * 100 + 2;
    let source_blob = encode_blob(&build_token_data_list("&Item = new()"), true).unwrap();
    let vars_xml = format!(
        "<Variables><Variable Id=\"1\" Name=\"Item\"><Properties><Property><Name>Name</Name><Value>Item</Value></Property><Property><Name>OBJ_TYPE</Name><Value>id_OTYPE_VAR</Value></Property><Property><Name>ATTCUSTOMTYPE</Name><Value>&lt;AttCustomType&gt;&lt;DataType&gt;254&lt;/DataType&gt;&lt;Guid&gt;&amp;lt;StructureTypeReference&amp;gt;&amp;lt;Type&amp;gt;447527b5-9210-4523-898b-5dccb17be60a&amp;lt;/Type&amp;gt;&amp;lt;Id&amp;gt;{referenced_sdt_id}&amp;lt;/Id&amp;gt;&amp;lt;/StructureTypeReference&amp;gt;&lt;/Guid&gt;&lt;/AttCustomType&gt;</Value></Property></Properties></Variable></Variables>"
    );
    let vars_blob = encode_blob(&vars_xml, false).unwrap();
    comp_rows.push((38, proc_id, 1, 100, proc_source_id, 1));
    comp_rows.push((38, proc_id, 1, 105, proc_vars_id, 1));
    ev_rows.push((100, proc_source_id, 1, source_blob, None));
    ev_rows.push((105, proc_vars_id, 1, vars_blob, None));
    cross_refs.push((38, proc_id, 40, referenced_sdt_id, 2));

    // SDTs (EntityType 40) with SDTStructure (103), root SDTLevelEntity (151), and SDTItemEntity (152).
    for sdt in &sdts {
        active_objects.push((40, sdt.entity_id, 1, sdt.name.clone()));
        let sdt_props = sdt.external_namespace.as_ref().map(|ns| {
            format!(
                "<Properties><Property><Name>ExternalNamespace</Name><Value>{ns}</Value></Property></Properties>"
            )
        });
        ev_rows.push((40, sdt.entity_id, 1, Vec::new(), sdt_props));

        let struct_id = sdt.entity_id * 1000 + 1;
        comp_rows.push((40, sdt.entity_id, 1, 103, struct_id, 1));

        let root_level_id = sdt.entity_id * 1000 + 10;
        let mut root_props = format!(
            "<Properties><Property><Name>Name</Name><Value>{}</Value></Property>",
            sdt.name
        );
        if sdt.collection_root {
            root_props
                .push_str("<Property><Name>AttCollection</Name><Value>True</Value></Property>");
            if let Some(item_name) = &sdt.item_name {
                root_props.push_str(&format!(
                    "<Property><Name>idCollectionItemName</Name><Value>{item_name}</Value></Property>"
                ));
            }
        }
        root_props.push_str("</Properties>");
        comp_rows.push((103, struct_id, 1, 151, root_level_id, 1));
        ev_rows.push((151, root_level_id, 1, Vec::new(), Some(root_props)));

        let mut structure_xml = format!("<Level Id=\"{root_level_id}\">");
        for idx in 0..sdt.item_count {
            let item_id = root_level_id + 1 + (idx as i32);
            let item_props = format!(
                "<Properties><Property><Name>Name</Name><Value>Field{idx}</Value></Property><Property><Name>ATTCUSTOMTYPE</Name><Value>&lt;AttCustomType&gt;&lt;DataType&gt;5&lt;/DataType&gt;&lt;/AttCustomType&gt;</Value></Property><Property><Name>Length</Name><Value>20</Value></Property></Properties>"
            );
            comp_rows.push((103, struct_id, 1, 152, item_id, 1));
            ev_rows.push((152, item_id, 1, Vec::new(), Some(item_props)));
            structure_xml.push_str(&format!("<Item Id=\"{item_id}\" />"));
        }
        if sdt.include_nested_level {
            let nested_level_id = root_level_id + 500;
            let nested_item_id = root_level_id + 501;
            let nested_level_props = "<Properties><Property><Name>Name</Name><Value>Child</Value></Property></Properties>".to_string();
            let nested_item_props = "<Properties><Property><Name>Name</Name><Value>SubField</Value></Property><Property><Name>ATTCUSTOMTYPE</Name><Value>&lt;AttCustomType&gt;&lt;DataType&gt;5&lt;/DataType&gt;&lt;/AttCustomType&gt;</Value></Property><Property><Name>Length</Name><Value>10</Value></Property></Properties>".to_string();
            comp_rows.push((103, struct_id, 1, 151, nested_level_id, 1));
            ev_rows.push((
                151,
                nested_level_id,
                1,
                Vec::new(),
                Some(nested_level_props),
            ));
            comp_rows.push((103, struct_id, 1, 152, nested_item_id, 1));
            ev_rows.push((152, nested_item_id, 1, Vec::new(), Some(nested_item_props)));
            structure_xml.push_str(&format!(
                "<Level Id=\"{nested_level_id}\"><Item Id=\"{nested_item_id}\" /></Level>"
            ));
        }
        if sdt.duplicate_root_node_id {
            comp_rows.push((103, struct_id, 1, 152, root_level_id, 1));
            ev_rows.push((
                152,
                root_level_id,
                1,
                Vec::new(),
                Some("<Properties><Property><Name>Name</Name><Value>Dup</Value></Property></Properties>".into()),
            ));
        }
        structure_xml.push_str("</Level>");
        let structure_blob = encode_blob(&structure_xml, false).unwrap();
        ev_rows.push((103, struct_id, 1, structure_blob, None));
    }

    let active_objects_raw = active_objects
        .iter()
        .map(|(ty, id, ver, name)| format!("{ty}\t{id}\t{ver}\t{name}"))
        .collect::<Vec<_>>()
        .join("\n");
    let active_key_set: std::collections::HashSet<(i32, i32, i32)> = active_objects
        .iter()
        .map(|(ty, id, ver, _)| (*ty, *id, *ver))
        .collect();
    let first_level_comp_targets: std::collections::HashSet<(i32, i32, i32)> = comp_rows
        .iter()
        .filter(|(ct, ci, cv, _, _, _)| active_key_set.contains(&(*ct, *ci, *cv)))
        .map(|(_, _, _, pt, pi, pv)| (*pt, *pi, *pv))
        .collect();

    let format_payload = |blob: &[u8], props: &Option<String>| -> String {
        let (prop_len, prop_hex) = match props {
            Some(p) => (p.len(), hex_upper(p.as_bytes())),
            None => (0, String::new()),
        };
        format!(
            "{}\t{}\t{prop_len}\t{prop_hex}",
            blob.len(),
            hex_upper(blob)
        )
    };

    let client = UdmClient::from_connection_info(live_test_connection_info()).with_live_sql_hook(
        move |sql| {
            captured_hook.lock().unwrap().push(sql.to_string());
            if sql.contains("FROM EntityType") {
                return Ok(entity_types_raw.clone());
            }
            if sql.contains("FROM ModelEntityVersion") && sql.contains("EntityGuid") {
                return Ok(String::new());
            }
            if sql.contains("FROM ModelEntityVersion") && sql.contains("ModelEntityVersionName") {
                return Ok(active_objects_raw.clone());
            }
            if sql.contains(
                "SELECT EntityVersionId FROM EntityVersion WHERE EntityTypeId = 9 AND EntityId = 1",
            ) {
                if ev_rows.iter().any(|(t, i, _, _, _)| *t == 9 && *i == 1) {
                    return Ok("1".to_string());
                }
                return Ok(String::new());
            }
            if sql.contains("FROM EntityVersion") && sql.contains("EntityVersionData") {
                if sql.contains("JOIN (VALUES ") {
                    let mut out = Vec::new();
                    for (pt, pi, pv, blob, props) in &ev_rows {
                        if sql.contains(&format!("({pt}, {pi}, {pv})")) {
                            out.push(format!("{pt}\t{pi}\t{pv}\t{}", format_payload(blob, props)));
                        }
                    }
                    return Ok(out.join("\n"));
                }
                if sql.contains("e.EntityId % ") {
                    // prefetch_model_parts sharded first-level read
                    let shard_suffix = sql.rsplit(" = ").next().unwrap_or("0").trim();
                    let shard: i32 = shard_suffix.parse().unwrap_or(0);
                    let mut out = Vec::new();
                    for (pt, pi, pv, blob, props) in &ev_rows {
                        let is_first_level = active_key_set.contains(&(*pt, *pi, *pv))
                            || first_level_comp_targets.contains(&(*pt, *pi, *pv));
                        if is_first_level && (*pi % 4 == shard) {
                            out.push(format!("{pt}\t{pi}\t{pv}\t{}", format_payload(blob, props)));
                        }
                    }
                    return Ok(out.join("\n"));
                }
                let mut out = Vec::new();
                for (pt, pi, pv, blob, props) in &ev_rows {
                    if sql.contains(&format!("EntityTypeId = {pt}"))
                        && sql.contains(&format!("EntityId = {pi}"))
                        && sql.contains(&format!("EntityVersionId = {pv}"))
                    {
                        out.push(format!("PRESENT\t{}", format_payload(blob, props)));
                    }
                }
                return Ok(out.join("\n"));
            }
            if sql.contains("FROM EntityVersionComposition") {
                if sql.contains("JOIN (VALUES ") {
                    let mut out = Vec::new();
                    for &(ct, ci, cv, pt, pi, pv) in &comp_rows {
                        if sql.contains(&format!("({ct}, {ci}, {cv})")) {
                            out.push(format!("{ct}\t{ci}\t{cv}\t{pt}\t{pi}\t{pv}"));
                        }
                    }
                    return Ok(out.join("\n"));
                }
                if sql.contains("JOIN ModelEntityVersion m") {
                    let mut out = Vec::new();
                    for &(ct, ci, cv, pt, pi, pv) in &comp_rows {
                        if active_key_set.contains(&(ct, ci, cv)) {
                            out.push(format!("{ct}\t{ci}\t{cv}\t{pt}\t{pi}\t{pv}"));
                        }
                    }
                    return Ok(out.join("\n"));
                }
                let mut out = Vec::new();
                for &(ct, ci, cv, pt, pi, pv) in &comp_rows {
                    if sql.contains(&format!("CompoundEntityTypeId = {ct}"))
                        && sql.contains(&format!("CompoundEntityId = {ci}"))
                        && sql.contains(&format!("CompoundEntityVersionId = {cv}"))
                    {
                        out.push(format!("{pt}\t{pi}\t{pv}"));
                    }
                }
                return Ok(out.join("\n"));
            }
            if sql.contains("FROM ModelCrossReference") {
                if sql.contains("JOIN (VALUES ") {
                    let pairs = parse_values_pairs(sql);
                    let mut out = Vec::new();
                    for &(ft, fi, tt, ti, rt) in &cross_refs {
                        if pairs.contains(&(ft, fi)) {
                            out.push(format!("{ft}\t{fi}\t{tt}\t{ti}\t{rt}"));
                        }
                    }
                    return Ok(out.join("\n"));
                }
                let out = cross_refs
                    .iter()
                    .map(|&(ft, fi, tt, ti, rt)| format!("{ft}\t{fi}\t{tt}\t{ti}\t{rt}"))
                    .collect::<Vec<_>>()
                    .join("\n");
                return Ok(out);
            }
            Ok(String::new())
        },
    );

    (Arc::new(client), captured)
}

fn make_sdt_catalog_fixture(
    unrelated_count: usize,
    items_per_sdt: usize,
    target_collection_root: bool,
) -> (Arc<UdmClient>, Arc<std::sync::Mutex<Vec<String>>>, Vec<i32>) {
    let mut sdts = Vec::with_capacity(unrelated_count + 1);
    sdts.push(SdtFixtureSpec {
        entity_id: 200,
        name: "TargetSdt".to_string(),
        collection_root: target_collection_root,
        item_name: target_collection_root.then(|| "TargetItem".to_string()),
        external_namespace: target_collection_root.then(|| "CustomNs".to_string()),
        item_count: items_per_sdt,
        include_nested_level: false,
        duplicate_root_node_id: false,
    });
    let mut unrelated_ids = Vec::with_capacity(unrelated_count);
    for idx in 0..unrelated_count {
        let id = 300 + (idx as i32);
        unrelated_ids.push(id);
        sdts.push(SdtFixtureSpec {
            entity_id: id,
            name: format!("UnrelatedSdt{idx}"),
            collection_root: idx % 2 == 0,
            item_name: Some(format!("UnrelatedItem{idx}")),
            external_namespace: None,
            item_count: items_per_sdt,
            include_nested_level: false,
            duplicate_root_node_id: false,
        });
    }
    let (client, captured) =
        live_sdt_sql_capture_fixture("PTarget", 100, 200, sdts, Some("TestKB"));
    (client, captured, unrelated_ids)
}

#[test]
fn scoped_sdt_reads_touch_only_referenced_sdt_and_zero_unrelated_sdts() {
    // 1 Procedure referencing 1 SDT (id=200) + 20 unrelated SDTs averaging 10 nodes each (1 root + 9 items).
    let (client_load, cap_load, unrelated_ids) = make_sdt_catalog_fixture(20, 9, true);
    let reader_load = UdmReader::new(Arc::clone(&client_load));
    let loaded = reader_load
        .load_object_by_name("PTarget", None)
        .expect("load_object_by_name")
        .expect("PTarget exists");
    assert!(
        loaded.object.refusal.is_none(),
        "{:?}",
        loaded.object.refusal
    );
    let load_sql = cap_load.lock().unwrap().clone();
    let is_entity_version_query = |s: &&String| {
        s.contains("FROM EntityVersion ") && !s.contains("FROM EntityVersionComposition")
    };
    let load_ev_count = load_sql.iter().filter(is_entity_version_query).count();

    let (client_closure, cap_closure, _) = make_sdt_catalog_fixture(20, 9, true);
    let reader_closure = UdmReader::new(Arc::clone(&client_closure));
    let (_, closure_objs) = reader_closure
        .read_closure_by_name("PTarget")
        .expect("read_closure_by_name")
        .expect("PTarget exists");
    assert_eq!(closure_objs.len(), 2);
    assert!(
        closure_objs.iter().all(|o| o.refusal.is_none()),
        "{:?}",
        closure_objs
            .iter()
            .map(|o| (&o.name, &o.refusal))
            .collect::<Vec<_>>()
    );
    let closure_sql = cap_closure.lock().unwrap().clone();
    let closure_ev_count = closure_sql.iter().filter(is_entity_version_query).count();

    let (client_all, cap_all, _) = make_sdt_catalog_fixture(20, 9, true);
    let reader_all = UdmReader::new(Arc::clone(&client_all));
    let all_objs = reader_all.read_all_objects().expect("read_all_objects");
    assert_eq!(all_objs.len(), 22);
    assert!(
        all_objs.iter().all(|o| o.refusal.is_none()),
        "{:?}",
        all_objs
            .iter()
            .map(|o| (&o.name, &o.refusal))
            .collect::<Vec<_>>()
    );
    let all_sql = cap_all.lock().unwrap().clone();
    let all_ev_count = all_sql.iter().filter(is_entity_version_query).count();

    eprintln!(
        "SQL_COUNTS_20_SDTS: load_total={} load_ev={} closure_total={} closure_ev={} all_total={} all_ev={}",
        load_sql.len(),
        load_ev_count,
        closure_sql.len(),
        closure_ev_count,
        all_sql.len(),
        all_ev_count
    );

    // Zero SQL statements may reference any unrelated SDT entity ID during load_object_by_name or read_closure_by_name.
    for unrelated_id in &unrelated_ids {
        let struct_id = unrelated_id * 1000 + 1;
        let root_level_id = unrelated_id * 1000 + 10;
        for (label, queries) in [
            ("load_object_by_name", &load_sql),
            ("read_closure_by_name", &closure_sql),
        ] {
            for sql in queries {
                assert!(
                    !sql.contains(&format!("EntityId = {unrelated_id}"))
                        && !sql.contains(&format!("CompoundEntityId = {unrelated_id}"))
                        && !sql.contains(&format!("CompoundEntityId = {struct_id}"))
                        && !sql.contains(&format!("EntityId = {struct_id}"))
                        && !sql.contains(&format!("EntityId = {root_level_id}"))
                        && !sql.contains(&format!("(40, {unrelated_id},")),
                    "{label} touched unrelated SDT {unrelated_id} in SQL: {sql}"
                );
            }
        }
    }

    assert!(
        load_ev_count <= 6,
        "expected O(1) EntityVersion queries for load_object_by_name, got {load_ev_count}"
    );
    assert!(
        closure_ev_count <= 6,
        "expected O(1) EntityVersion queries for read_closure_by_name, got {closure_ev_count}"
    );
    assert!(
        all_ev_count <= 30,
        "expected batched EntityVersion queries for read_all_objects, got {all_ev_count}"
    );
}

#[test]
fn root_collection_resolution_reads_only_root_level_node_and_zero_items_or_nested_levels() {
    let target_sdt = SdtFixtureSpec {
        entity_id: 200,
        name: "TargetSdt".to_string(),
        collection_root: true,
        item_name: Some("TargetItem".to_string()),
        external_namespace: Some("CustomNs".to_string()),
        item_count: 5,
        include_nested_level: true,
        duplicate_root_node_id: false,
    };
    let (client, captured) =
        live_sdt_sql_capture_fixture("PTarget", 100, 200, vec![target_sdt], Some("TestKB"));
    let reader = UdmReader::new(Arc::clone(&client));
    let loaded = reader
        .load_object_by_name("PTarget", None)
        .expect("load_object_by_name")
        .expect("PTarget exists");
    assert!(
        loaded.object.refusal.is_none(),
        "{:?}",
        loaded.object.refusal
    );
    let vars_part = loaded
        .object
        .source_parts
        .iter()
        .find(|p| p.name == "VARIABLES")
        .expect("VARIABLES part");
    assert!(
        vars_part.source.contains("TargetSdt_TargetItem") && vars_part.source.contains("CustomNs"),
        "expected collection root TargetSdt_TargetItem in CustomNs, got: {}",
        vars_part.source
    );

    let queries = captured.lock().unwrap().clone();
    let root_level_id = 200 * 1000 + 10;
    let nested_level_id = root_level_id + 500;
    let nested_item_id = root_level_id + 501;
    for sql in &queries {
        if !sql.contains("FROM EntityVersion") {
            continue;
        }
        assert!(
            !sql.contains("EntityTypeId = 152"),
            "root-collection check must issue zero SDTItemEntity queries: {sql}"
        );
        assert!(
            !sql.contains(&format!("EntityId = {nested_level_id}"))
                && !sql.contains(&format!("EntityId = {nested_item_id}")),
            "root-collection check must issue zero nested level/item queries: {sql}"
        );
        for idx in 0..5 {
            let item_id = root_level_id + 1 + idx;
            assert!(
                !sql.contains(&format!("EntityId = {item_id}")),
                "root-collection check must issue zero item {item_id} queries: {sql}"
            );
        }
    }
    assert!(
        queries.iter().any(|s| s.contains("FROM EntityVersion")
            && s.contains(&format!("EntityId = {root_level_id}"))),
        "expected single root level EntityVersion query for {root_level_id}"
    );
}

#[test]
fn held_sdt_structure_batches_ten_nodes_into_one_values_query() {
    // 1 root level + 9 items = 10 nodes.
    let target_sdt = SdtFixtureSpec {
        entity_id: 200,
        name: "TenNodeSdt".to_string(),
        collection_root: false,
        item_name: None,
        external_namespace: None,
        item_count: 9,
        include_nested_level: false,
        duplicate_root_node_id: false,
    };
    let (client, captured) =
        live_sdt_sql_capture_fixture("PTarget", 100, 200, vec![target_sdt], Some("TestKB"));
    let reader = UdmReader::new(Arc::clone(&client));
    let loaded = reader
        .load_object_by_name("TenNodeSdt", None)
        .expect("load_object_by_name")
        .expect("TenNodeSdt exists");
    assert!(
        loaded.object.refusal.is_none(),
        "{:?}",
        loaded.object.refusal
    );
    assert!(
        loaded
            .object
            .source_parts
            .iter()
            .any(|p| p.name == "STRUCTURE" && p.source.contains("Field8")),
        "expected decoded STRUCTURE with all 9 fields"
    );

    let queries = captured.lock().unwrap().clone();
    let node_values_queries: Vec<&String> = queries
        .iter()
        .filter(|s| {
            s.contains("FROM EntityVersion")
                && s.contains("JOIN (VALUES ")
                && (s.contains("(151, ") || s.contains("(152, "))
        })
        .collect();
    let node_sequential_queries: Vec<&String> = queries
        .iter()
        .filter(|s| {
            s.contains("FROM EntityVersion")
                && !s.contains("JOIN (VALUES ")
                && (s.contains("EntityTypeId = 151") || s.contains("EntityTypeId = 152"))
        })
        .collect();

    assert_eq!(
        node_values_queries.len(),
        1,
        "expected exactly one set-based VALUES query for 10 SDT nodes, got: {node_values_queries:?}"
    );
    assert_eq!(
        node_sequential_queries.len(),
        0,
        "expected zero sequential SDT node EntityVersion queries, got: {node_sequential_queries:?}"
    );
}

#[test]
fn duplicate_sdt_node_ids_are_skipped_without_extra_node_queries() {
    let dup_sdt = SdtFixtureSpec {
        entity_id: 200,
        name: "DupSdt".to_string(),
        collection_root: true,
        item_name: Some("DupItem".to_string()),
        external_namespace: Some("CustomNs".to_string()),
        item_count: 3,
        include_nested_level: false,
        duplicate_root_node_id: true,
    };
    let (client, captured) =
        live_sdt_sql_capture_fixture("PTarget", 100, 200, vec![dup_sdt], Some("TestKB"));
    let reader = UdmReader::new(Arc::clone(&client));
    let loaded = reader
        .load_object_by_name("PTarget", None)
        .expect("load_object_by_name")
        .expect("PTarget exists");
    // A colliding node ID means root_collection_of skips it (caches None), so PTarget sees DupSdt as a record, not a collection.
    assert!(
        loaded.object.refusal.is_none(),
        "{:?}",
        loaded.object.refusal
    );
    let vars_part = loaded
        .object
        .source_parts
        .iter()
        .find(|p| p.name == "VARIABLES")
        .expect("VARIABLES part");
    assert!(
        !vars_part.source.contains("DupSdt_DupItem"),
        "colliding SDT must not be indexed as collection root: {}",
        vars_part.source
    );
    let queries = captured.lock().unwrap().clone();
    assert!(
        queries.iter().all(|s| !(s.contains("FROM EntityVersion")
            && (s.contains("EntityTypeId = 151") || s.contains("EntityTypeId = 152")))),
        "duplicate node ID detection must not issue SDT node EntityVersion queries: {queries:?}"
    );
}

#[test]
#[ignore = "benchmark: run explicitly with -- --ignored --nocapture"]
fn benchmark_200_sdts_15_nodes_scoped_reads() {
    let (client_load, cap_load, _) = make_sdt_catalog_fixture(199, 14, true);
    let reader_load = UdmReader::new(Arc::clone(&client_load));
    let t0 = std::time::Instant::now();
    let loaded = reader_load
        .load_object_by_name("PTarget", None)
        .expect("load_object_by_name")
        .expect("PTarget exists");
    let load_elapsed = t0.elapsed();
    assert!(loaded.object.refusal.is_none());
    let load_queries = cap_load.lock().unwrap().len();
    let load_ev_queries = cap_load
        .lock()
        .unwrap()
        .iter()
        .filter(|s| s.contains("FROM EntityVersion"))
        .count();

    let (client_closure, cap_closure, _) = make_sdt_catalog_fixture(199, 14, true);
    let reader_closure = UdmReader::new(Arc::clone(&client_closure));
    let t1 = std::time::Instant::now();
    let (_, closure_objs) = reader_closure
        .read_closure_by_name("PTarget")
        .expect("read_closure_by_name")
        .expect("PTarget exists");
    let closure_elapsed = t1.elapsed();
    assert_eq!(closure_objs.len(), 2);
    let closure_queries = cap_closure.lock().unwrap().len();
    let closure_ev_queries = cap_closure
        .lock()
        .unwrap()
        .iter()
        .filter(|s| s.contains("FROM EntityVersion"))
        .count();

    eprintln!(
        "BENCH_200_SDTS_15_NODES: load_total_sql={} load_ev_sql={} load_ms={:.2} | closure_total_sql={} closure_ev_sql={} closure_ms={:.2}",
        load_queries,
        load_ev_queries,
        load_elapsed.as_secs_f64() * 1000.0,
        closure_queries,
        closure_ev_queries,
        closure_elapsed.as_secs_f64() * 1000.0
    );
}

#[test]
fn root_collection_lookup_propagates_database_errors_on_requested_sdt() {
    let entity_types_raw = InMemoryDatabase::new()
        .entity_types
        .iter()
        .map(|et| format!("{}\t{}\t{}", et.entity_type_id, et.name, et.namespace))
        .collect::<Vec<_>>()
        .join("\n");
    let active_objects_raw = "38\t100\t1\tPTarget\n40\t200\t1\tTargetSdt".to_string();
    let source_blob = encode_blob(&build_token_data_list("&Item = new()"), true).unwrap();
    let vars_xml = "<Variables><Variable Id=\"1\" Name=\"Item\"><Properties><Property><Name>Name</Name><Value>Item</Value></Property><Property><Name>OBJ_TYPE</Name><Value>id_OTYPE_VAR</Value></Property><Property><Name>ATTCUSTOMTYPE</Name><Value>&lt;AttCustomType&gt;&lt;DataType&gt;254&lt;/DataType&gt;&lt;Guid&gt;&amp;lt;StructureTypeReference&amp;gt;&amp;lt;Type&amp;gt;447527b5-9210-4523-898b-5dccb17be60a&amp;lt;/Type&amp;gt;&amp;lt;Id&amp;gt;200&amp;lt;/Id&amp;gt;&amp;lt;/StructureTypeReference&amp;gt;&lt;/Guid&gt;&lt;/AttCustomType&gt;</Value></Property></Properties></Variable></Variables>";
    let vars_blob = encode_blob(vars_xml, false).unwrap();

    let client = UdmClient::from_connection_info(live_test_connection_info()).with_live_sql_hook(
        move |sql| {
            if sql.contains("FROM EntityType") {
                return Ok(entity_types_raw.clone());
            }
            if sql.contains("FROM ModelEntityVersion") && sql.contains("EntityGuid") {
                return Ok(String::new());
            }
            if sql.contains("FROM ModelEntityVersion") && sql.contains("ModelEntityVersionName") {
                return Ok(active_objects_raw.clone());
            }
            if sql.contains("FROM EntityVersionComposition") {
                if sql.contains("CompoundEntityTypeId = 38")
                    && sql.contains("CompoundEntityId = 100")
                {
                    return Ok("100\t10001\t1\n105\t10002\t1".to_string());
                }
                if sql.contains("CompoundEntityTypeId = 40")
                    && sql.contains("CompoundEntityId = 200")
                {
                    return Err("simulated SQL transport failure on SDT composition".to_string());
                }
            }
            if sql.contains("FROM EntityVersion") && sql.contains("EntityVersionData") {
                if sql.contains("EntityTypeId = 100") && sql.contains("EntityId = 10001") {
                    return Ok(format!(
                        "PRESENT\t{}\t{}\t0\t",
                        source_blob.len(),
                        hex_upper(&source_blob)
                    ));
                }
                if sql.contains("EntityTypeId = 105") && sql.contains("EntityId = 10002") {
                    return Ok(format!(
                        "PRESENT\t{}\t{}\t0\t",
                        vars_blob.len(),
                        hex_upper(&vars_blob)
                    ));
                }
            }
            Ok(String::new())
        },
    );
    let reader = UdmReader::new(Arc::new(client));
    let loaded = reader
        .load_object_by_name("PTarget", None)
        .expect("load_object_by_name returns refusal on VARIABLES")
        .expect("PTarget exists");
    let refusal = loaded
        .object
        .refusal
        .as_deref()
        .expect("DB transport failure must refuse VARIABLES instead of treating SDT as record");
    assert!(
        refusal.contains("simulated SQL transport failure on SDT composition"),
        "unexpected refusal: {refusal}"
    );
    assert!(
        reader.root_collections.read().unwrap().is_empty(),
        "failed DB lookup must not cache None in root_collections"
    );
}

fn tx_attr_numeric_props(name: &str, primary: bool) -> String {
    let class = if primary {
        "<Property><Name>Class</Name><Value>PRIMARY</Value></Property>"
    } else {
        ""
    };
    format!(
        r#"<Properties><Property><Name>Name</Name><Value>{name}</Value></Property>{class}<Property><Name>OBJ_TYPE</Name><Value>id_OTYPE_ATT</Value></Property><Property><Name>ATTCUSTOMTYPE</Name><Value>&lt;AttCustomType&gt;&lt;DataType&gt;4&lt;/DataType&gt;&lt;/AttCustomType&gt;</Value></Property><Property><Name>Length</Name><Value>4</Value></Property><Property><Name>Decimals</Name><Value>0</Value></Property><Property><Name>AttMaxLen</Name><Value>4</Value></Property><Property><Name>AttAvgLen</Name><Value>0</Value></Property><Property><Name>IsDefault</Name><Value>False</Value></Property></Properties>"#
    )
}

fn tx_attr_char_props(name: &str) -> String {
    format!(
        r#"<Properties><Property><Name>Name</Name><Value>{name}</Value></Property><Property><Name>OBJ_TYPE</Name><Value>id_OTYPE_ATT</Value></Property><Property><Name>ATTCUSTOMTYPE</Name><Value>&lt;AttCustomType&gt;&lt;DataType&gt;5&lt;/DataType&gt;&lt;/AttCustomType&gt;</Value></Property><Property><Name>IsDefault</Name><Value>False</Value></Property></Properties>"#
    )
}

fn tx_attr_super_key_props(name: &str, super_id: i32) -> String {
    format!(
        r#"<Properties><Property><Name>Name</Name><Value>{name}</Value></Property><Property><Name>Class</Name><Value>PRIMARY</Value></Property><Property><Name>OBJ_TYPE</Name><Value>id_OTYPE_ATT</Value></Property><Property><Name>SuperTypeKey</Name><Value>{super_id}</Value></Property><Property><Name>IsDefault</Name><Value>False</Value></Property></Properties>"#
    )
}

fn tx_structure_xml(attrs: &[(i32, bool)]) -> String {
    let mut xml =
        String::from(r#"<?xml version="1.0" encoding="utf-16"?><Level Id="1"><Properties />"#);
    for (id, is_key) in attrs {
        let key_str = if *is_key { "True" } else { "False" };
        xml.push_str(&format!(
            r#"<Attribute Id="{id}" IsKey="{key_str}"><Properties /></Attribute>"#
        ));
    }
    xml.push_str("</Level>");
    xml
}

fn parse_values_tuples(sql: &str) -> Vec<(i32, i32, i32)> {
    let Some(values_start) = sql.find("VALUES ") else {
        return Vec::new();
    };
    let rest = &sql[values_start + "VALUES ".len()..];
    let Some(values_end) = rest.find(") AS k") else {
        return Vec::new();
    };
    rest[..values_end]
        .split("), (")
        .map(|tuple| {
            let clean = tuple.trim_matches(|c| c == '(' || c == ')' || c == ' ');
            let parts: Vec<i32> = clean
                .split(',')
                .map(|p| p.trim().parse::<i32>().expect("numeric tuple part"))
                .collect();
            (parts[0], parts[1], parts[2])
        })
        .collect()
}

fn make_live_transaction_client(
    tx_name: &str,
    structure_xml: &str,
    catalog_attrs: Vec<(i32, String)>,
    attr_props: BTreeMap<i32, Option<String>>,
) -> (Arc<UdmClient>, Arc<std::sync::Mutex<Vec<String>>>) {
    let entity_types_raw = InMemoryDatabase::new()
        .entity_types
        .iter()
        .map(|et| format!("{}\t{}\t{}", et.entity_type_id, et.name, et.namespace))
        .collect::<Vec<_>>()
        .join("\n");
    let mut active_lines = vec![format!("43\t500\t1\t{tx_name}")];
    for (id, name) in &catalog_attrs {
        active_lines.push(format!("27\t{id}\t1\t{name}"));
    }
    let active_objects_raw = active_lines.join("\n");
    let structure_blob = encode_blob(structure_xml, true).unwrap();
    let captured: Arc<std::sync::Mutex<Vec<String>>> = Arc::new(std::sync::Mutex::new(Vec::new()));
    let captured_hook = Arc::clone(&captured);

    let client = UdmClient::from_connection_info(live_test_connection_info()).with_live_sql_hook(
        move |sql| {
            captured_hook.lock().unwrap().push(sql.to_string());
            if sql.contains("FROM EntityType") {
                return Ok(entity_types_raw.clone());
            }
            if sql.contains("FROM ModelEntityVersion") && sql.contains("EntityGuid") {
                return Ok(String::new());
            }
            if sql.contains("FROM ModelEntityVersion") && sql.contains("ModelEntityVersionName") {
                return Ok(active_objects_raw.clone());
            }
            if sql.contains("FROM EntityVersionComposition")
                && sql.contains("CompoundEntityTypeId = 43")
                && sql.contains("CompoundEntityId = 500")
            {
                return Ok("104\t5001\t1".to_string());
            }
            if sql.contains("FROM EntityVersion")
                && sql.contains("EntityVersionData")
                && sql.contains("EntityTypeId = 104")
                && sql.contains("EntityId = 5001")
            {
                return Ok(format!(
                    "PRESENT\t{}\t{}\t0\t",
                    structure_blob.len(),
                    hex_upper(&structure_blob)
                ));
            }
            if sql.contains("SELECT 'PRESENT'")
                && sql.contains("EntityVersionData")
                && sql.contains("EntityTypeId = 27")
                && let Some(id_start) = sql.find("EntityId = ")
            {
                let rest = &sql[id_start + "EntityId = ".len()..];
                let id_str = rest.split_whitespace().next().unwrap_or("");
                if let Ok(id) = id_str.parse::<i32>()
                    && let Some(maybe_props) = attr_props.get(&id)
                {
                    let data = b"BLOB";
                    return match maybe_props {
                        Some(props) => {
                            let bytes = props.as_bytes();
                            Ok(format!(
                                "PRESENT\t{}\t{}\t{}\t{}\r\n",
                                data.len(),
                                hex_upper(data),
                                bytes.len(),
                                hex_upper(bytes)
                            ))
                        }
                        None => Ok(format!(
                            "PRESENT\t{}\t{}\t0\tNULL\r\n",
                            data.len(),
                            hex_upper(data)
                        )),
                    };
                }
            }
            if sql.contains("FROM EntityVersion e JOIN (VALUES")
                && !sql.contains("EntityVersionData")
            {
                let mut out = String::new();
                for (ty, id, ver) in parse_values_tuples(sql) {
                    if ty != 27 {
                        continue;
                    }
                    if let Some(maybe_props) = attr_props.get(&id) {
                        match maybe_props {
                            Some(props) => {
                                let bytes = props.as_bytes();
                                out.push_str(&format!(
                                    "{ty}\t{id}\t{ver}\t{}\t{}\r\n",
                                    bytes.len(),
                                    hex_upper(bytes)
                                ));
                            }
                            None => {
                                out.push_str(&format!("{ty}\t{id}\t{ver}\t0\tNULL\r\n"));
                            }
                        }
                    }
                }
                return Ok(out);
            }
            Ok(String::new())
        },
    );
    (Arc::new(client), captured)
}

#[test]
fn transaction_structure_batches_attribute_properties_by_supertype_wave_without_data_blobs() {
    // 60 direct attributes:
    // - 1001 (key) -> SuperTypeKey 2001 -> SuperTypeKey 3001 (depth 2)
    // - 1002 (key) -> SuperTypeKey 2002 (depth 1)
    // - 1003..=1060 (non-key Character attributes)
    let mut structure_attrs = vec![(1001, true), (1002, true)];
    for id in 1003..=1060 {
        structure_attrs.push((id, false));
    }
    let structure_xml = tx_structure_xml(&structure_attrs);

    let mut catalog_attrs = vec![
        (1001, "OrderKeyA".to_string()),
        (1002, "OrderKeyB".to_string()),
        (2001, "MidKeyA".to_string()),
        (2002, "RootKeyB".to_string()),
        (3001, "RootKeyA".to_string()),
    ];
    let mut attr_props: BTreeMap<i32, Option<String>> = BTreeMap::from([
        (1001, Some(tx_attr_super_key_props("OrderKeyA", 2001))),
        (1002, Some(tx_attr_super_key_props("OrderKeyB", 2002))),
        (2001, Some(tx_attr_super_key_props("MidKeyA", 3001))),
        (2002, Some(tx_attr_numeric_props("RootKeyB", true))),
        (3001, Some(tx_attr_numeric_props("RootKeyA", true))),
    ]);
    for id in 1003..=1060 {
        let name = format!("OrderField{id}");
        attr_props.insert(id, Some(tx_attr_char_props(&name)));
        catalog_attrs.push((id, name));
    }

    // Live SQL path
    let (live_client, captured) = make_live_transaction_client(
        "TWideOrder",
        &structure_xml,
        catalog_attrs.clone(),
        attr_props.clone(),
    );
    let live_reader = UdmReader::new(Arc::clone(&live_client));
    let live_loaded = live_reader
        .load_object_by_name("TWideOrder", None)
        .expect("live load_object_by_name")
        .expect("TWideOrder exists");
    assert!(
        live_loaded.object.refusal.is_none(),
        "unexpected refusal: {:?}",
        live_loaded.object.refusal
    );
    let live_json = live_loaded
        .object
        .source_parts
        .iter()
        .find(|p| p.name == "STRUCTURE")
        .expect("STRUCTURE part")
        .source
        .clone();

    // Verify SQL behavior: exactly 3 batched properties-only waves (depth 0, 1, 2), zero EntityVersionData reads for attributes.
    let sqls = captured.lock().unwrap();
    let attr_ev_queries: Vec<&String> = sqls
        .iter()
        .filter(|s| {
            s.contains("FROM EntityVersion")
                && (s.contains("(27,") || s.contains("EntityTypeId = 27"))
        })
        .collect();
    assert_eq!(
        attr_ev_queries.len(),
        3,
        "expected exactly 3 BFS wave queries for depth-2 SuperTypeKey chain, got {}: {attr_ev_queries:#?}",
        attr_ev_queries.len()
    );
    for query in &attr_ev_queries {
        assert!(
            query.contains("EntityVersionProperties") && !query.contains("EntityVersionData"),
            "attribute query must select only EntityVersionProperties without EntityVersionData: {query}"
        );
    }
    assert_eq!(parse_values_tuples(attr_ev_queries[0]).len(), 60);
    assert_eq!(
        parse_values_tuples(attr_ev_queries[1]),
        vec![(27, 2001, 1), (27, 2002, 1)]
    );
    assert_eq!(parse_values_tuples(attr_ev_queries[2]), vec![(27, 3001, 1)]);

    // Cache integrity: properties-only batch must never insert partial Attribute records into
    // storage.entity_versions, so a subsequent full `get_entity_version` still queries SQL.
    drop(sqls);
    let _ = live_client.get_entity_version(27, 1001, 1);
    let post_sqls = captured.lock().unwrap();
    assert!(
        post_sqls.iter().any(|s| {
            s.contains("SELECT 'PRESENT'")
                && s.contains("EntityVersionData")
                && s.contains("EntityTypeId = 27")
                && s.contains("EntityId = 1001")
        }),
        "partial Attribute EntityVersion records must not be inserted into storage.entity_versions"
    );

    // In-memory parity: identical JSON output with zero SQL.
    let mem_client = Arc::new(UdmClient::new_in_memory());
    mem_client
        .insert_model_entity_version(ModelEntityVersionRecord {
            model_id: 1,
            entity_type_id: 43,
            entity_id: 500,
            entity_version_id: 1,
            name: "TWideOrder".to_string(),
        })
        .unwrap();
    mem_client
        .insert_entity_version(EntityVersionRecord {
            entity_type_id: 104,
            entity_id: 5001,
            entity_version_id: 1,
            data: encode_blob(&structure_xml, true).unwrap(),
            properties: None,
        })
        .unwrap();
    mem_client
        .insert_composition(EntityVersionCompositionRecord {
            compound_entity_type_id: 43,
            compound_entity_id: 500,
            compound_entity_version_id: 1,
            component_entity_type_id: 104,
            component_entity_id: 5001,
            component_entity_version_id: 1,
        })
        .unwrap();
    for (id, name) in &catalog_attrs {
        mem_client
            .insert_model_entity_version(ModelEntityVersionRecord {
                model_id: 1,
                entity_type_id: 27,
                entity_id: *id,
                entity_version_id: 1,
                name: name.clone(),
            })
            .unwrap();
        mem_client
            .insert_entity_version(EntityVersionRecord {
                entity_type_id: 27,
                entity_id: *id,
                entity_version_id: 1,
                data: Vec::new(),
                properties: attr_props.get(id).cloned().flatten(),
            })
            .unwrap();
    }
    let mem_reader = UdmReader::new(mem_client);
    let mem_loaded = mem_reader
        .load_object_by_name("TWideOrder", None)
        .expect("in-memory load")
        .expect("TWideOrder exists");
    let mem_json = mem_loaded
        .object
        .source_parts
        .iter()
        .find(|p| p.name == "STRUCTURE")
        .expect("STRUCTURE part")
        .source
        .clone();
    assert_eq!(live_json, mem_json);

    let parsed: crate::transaction::TransactionStructure =
        serde_json::from_str(&live_json).expect("valid TransactionStructure JSON");
    assert_eq!(parsed.root.attributes.len(), 60);
    assert_eq!(
        parsed.root.attributes[0].data_type,
        Some(DataType::Numeric {
            precision: 4,
            scale: 0
        })
    );
    assert_eq!(
        parsed.root.attributes[1].data_type,
        Some(DataType::Numeric {
            precision: 4,
            scale: 0
        })
    );
    assert_eq!(parsed.key_references.len(), 2);
}

#[test]
fn transaction_structure_prefetched_attributes_issue_zero_sql() {
    let structure_xml = tx_structure_xml(&[(1001, true), (1002, false)]);
    let catalog_attrs = vec![
        (1001, "PrefKey".to_string()),
        (1002, "PrefCode".to_string()),
        (2001, "PrefRootKey".to_string()),
    ];
    let attr_props: BTreeMap<i32, Option<String>> = BTreeMap::from([
        (1001, Some(tx_attr_super_key_props("PrefKey", 2001))),
        (1002, Some(tx_attr_char_props("PrefCode"))),
        (2001, Some(tx_attr_numeric_props("PrefRootKey", true))),
    ]);

    let (client, captured) = make_live_transaction_client(
        "TPrefetched",
        &structure_xml,
        catalog_attrs,
        BTreeMap::new(), // Live hook has NO attribute rows; all must be served from storage.
    );
    // Pre-seed storage.entity_versions as full-model prefetch would.
    for (id, props) in &attr_props {
        client
            .insert_entity_version(EntityVersionRecord {
                entity_type_id: 27,
                entity_id: *id,
                entity_version_id: 1,
                data: vec![1, 2, 3],
                properties: props.clone(),
            })
            .unwrap();
    }

    let reader = UdmReader::new(Arc::clone(&client));
    let loaded = reader
        .load_object_by_name("TPrefetched", None)
        .expect("load_object_by_name")
        .expect("TPrefetched exists");
    assert!(loaded.object.refusal.is_none());

    let sqls = captured.lock().unwrap();
    let attr_sql_count = sqls
        .iter()
        .filter(|s| {
            s.contains("FROM EntityVersion")
                && (s.contains("(27,") || s.contains("EntityTypeId = 27"))
        })
        .count();
    assert_eq!(
        attr_sql_count, 0,
        "prefetched attributes must issue zero SQL queries"
    );
}

#[test]
fn transaction_structure_refusals_and_edge_cases_preserve_errors_and_document_order() {
    // 1. Missing EntityVersion row for attribute
    let structure_xml = tx_structure_xml(&[(1001, true), (1002, false)]);
    let (client, _) = make_live_transaction_client(
        "TMissingRow",
        &structure_xml,
        vec![(1001, "KeyA".into()), (1002, "FieldB".into())],
        BTreeMap::from([(1001, Some(tx_attr_numeric_props("KeyA", true)))]),
    );
    let loaded = UdmReader::new(client)
        .load_object_by_name("TMissingRow", None)
        .unwrap()
        .unwrap();
    let refusal = loaded.object.refusal.as_deref().expect("refusal");
    assert!(
        refusal.contains("attribute 1002 ('FieldB') of 'TMissingRow': its Attribute row is not stored at the composed version"),
        "{refusal}"
    );

    // 2. Attribute row with None properties
    let (client, _) = make_live_transaction_client(
        "TNoneProps",
        &structure_xml,
        vec![(1001, "KeyA".into()), (1002, "FieldB".into())],
        BTreeMap::from([
            (1001, Some(tx_attr_numeric_props("KeyA", true))),
            (1002, None),
        ]),
    );
    let loaded = UdmReader::new(client)
        .load_object_by_name("TNoneProps", None)
        .unwrap()
        .unwrap();
    let refusal = loaded.object.refusal.as_deref().expect("refusal");
    assert!(
        refusal.contains(
            "attribute 1002 ('FieldB') of 'TNoneProps': its Attribute row stores no properties"
        ),
        "{refusal}"
    );

    // 3. Document-order preservation: attribute 1001 has no stored name, while attribute 1002 has
    // malformed XML. Prefetch must not fail early on 1002; decode must report 1001's missing name.
    let (client, _) = make_live_transaction_client(
        "TDocOrder",
        &structure_xml,
        vec![(1002, "FieldB".into())],
        BTreeMap::from([(1002, Some("<Properties><Broken".to_string()))]),
    );
    let loaded = UdmReader::new(client)
        .load_object_by_name("TDocOrder", None)
        .unwrap()
        .unwrap();
    let refusal = loaded.object.refusal.as_deref().expect("refusal");
    assert!(
        refusal.contains("attribute 1001 of 'TDocOrder' has no stored name"),
        "{refusal}"
    );

    // 4. Cyclic SuperTypeKey chain (1001 -> 2001 -> 1001): prefetch terminates and emits cycle refusal.
    let cycle_xml = tx_structure_xml(&[(1001, true)]);
    let (client, captured) = make_live_transaction_client(
        "TCycle",
        &cycle_xml,
        vec![(1001, "CycleA".into()), (2001, "CycleB".into())],
        BTreeMap::from([
            (1001, Some(tx_attr_super_key_props("CycleA", 2001))),
            (2001, Some(tx_attr_super_key_props("CycleB", 1001))),
        ]),
    );
    let loaded = UdmReader::new(client)
        .load_object_by_name("TCycle", None)
        .unwrap()
        .unwrap();
    let refusal = loaded.object.refusal.as_deref().expect("cycle refusal");
    assert!(
        refusal.contains("its SuperTypeKey chain is cyclic: attribute 1001 is reached twice"),
        "{refusal}"
    );
    let attr_queries = captured
        .lock()
        .unwrap()
        .iter()
        .filter(|s| s.contains("FROM EntityVersion") && s.contains("(27,"))
        .count();
    assert_eq!(attr_queries, 2, "2-node cycle should terminate in 2 waves");

    // 5. Non-native XML is held unchanged with zero attribute SQL queries.
    let non_native = r#"<Structure><Level Name="TNonNative"><Attribute Name="TNonNativeId" Key="True"/></Level></Structure>"#;
    let (client, captured) =
        make_live_transaction_client("TNonNative", non_native, Vec::new(), BTreeMap::new());
    let loaded = UdmReader::new(client)
        .load_object_by_name("TNonNative", None)
        .unwrap()
        .unwrap();
    assert!(loaded.object.refusal.is_none());
    let held = &loaded
        .object
        .source_parts
        .iter()
        .find(|p| p.name == "STRUCTURE")
        .unwrap()
        .source;
    assert_eq!(held, non_native);
    let attr_queries = captured
        .lock()
        .unwrap()
        .iter()
        .filter(|s| s.contains("FROM EntityVersion") && s.contains("(27,"))
        .count();
    assert_eq!(attr_queries, 0);
}

#[test]
fn transaction_structure_over_500_attributes_chunks_properties_batch_queries() {
    let mut structure_attrs = vec![(1, true)];
    for id in 2..=520 {
        structure_attrs.push((id, false));
    }
    let structure_xml = tx_structure_xml(&structure_attrs);
    let mut catalog_attrs = Vec::with_capacity(520);
    let mut attr_props = BTreeMap::new();
    for id in 1..=520 {
        let name = format!("WideAttr{id}");
        let props = if id == 1 {
            tx_attr_numeric_props(&name, true)
        } else {
            tx_attr_char_props(&name)
        };
        catalog_attrs.push((id, name));
        attr_props.insert(id, Some(props));
    }

    let (client, captured) =
        make_live_transaction_client("T520Attrs", &structure_xml, catalog_attrs, attr_props);
    let loaded = UdmReader::new(client)
        .load_object_by_name("T520Attrs", None)
        .unwrap()
        .unwrap();
    assert!(
        loaded.object.refusal.is_none(),
        "unexpected refusal: {:?}",
        loaded.object.refusal
    );
    let json = &loaded
        .object
        .source_parts
        .iter()
        .find(|p| p.name == "STRUCTURE")
        .unwrap()
        .source;
    let parsed: crate::transaction::TransactionStructure = serde_json::from_str(json).unwrap();
    assert_eq!(parsed.root.attributes.len(), 520);

    let sqls = captured.lock().unwrap();
    let attr_queries: Vec<&String> = sqls
        .iter()
        .filter(|s| s.contains("FROM EntityVersion") && s.contains("(27,"))
        .collect();
    assert_eq!(
        attr_queries.len(),
        2,
        "520 attributes must chunk into 2 VALUES queries (500 + 20)"
    );
    assert_eq!(parse_values_tuples(attr_queries[0]).len(), 500);
    assert_eq!(parse_values_tuples(attr_queries[1]).len(), 20);
    for query in &attr_queries {
        assert!(query.contains("EntityVersionProperties") && !query.contains("EntityVersionData"));
    }
}
