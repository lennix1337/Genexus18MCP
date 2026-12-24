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
            reader.root_collections.get().is_none(),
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
