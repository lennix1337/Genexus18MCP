use super::*;
use crate::catalog::{KbObject, ObjectId, SourcePart};
use crate::udm::ModelEntityVersionRecord;
use crate::udm::writer::{UdmObjectIdentity, UdmWriter};

const ALPHA_SHA: &str = "8d6e1d4ad45838c31ecd8f897bb9909f6f81f58695b62e20b932165db2ac3e8b";

fn object(name: &str, parts: &[(&str, &str)]) -> KbObject {
    let mut object = KbObject::new(
        ObjectId::new(name).expect("object id"),
        name,
        ObjectKind::Procedure,
    );
    for (part, source) in parts {
        object.source_parts.push(SourcePart {
            name: part.to_string(),
            source: source.to_string(),
        });
    }
    object
}

fn seed_metadata(
    client: &UdmClient,
    identity: &UdmObjectIdentity,
    parent: Option<(i32, i32)>,
    parent_guid: Option<&str>,
    parent_name: Option<&str>,
    object_saved_ticks: Option<i64>,
    model_ticks: Option<i64>,
) {
    let model_id = client.design_model_id();
    let mut store = client.storage_for_test().write().expect("store");
    store.entity_guids.insert(
        (identity.entity_type_id, identity.entity_id),
        "83a55789-716f-4c13-a03c-215b167050e8".to_string(),
    );
    if let Some(parent) = parent {
        store.model_parents.insert(
            (model_id, identity.entity_type_id, identity.entity_id),
            parent,
        );
        if let Some(guid) = parent_guid {
            store.entity_guids.insert(parent, guid.to_string());
        }
        if let Some(name) = parent_name {
            store.insert_model_entity_version_record(ModelEntityVersionRecord {
                model_id,
                entity_type_id: parent.0,
                entity_id: parent.1,
                entity_version_id: 1,
                name: name.to_string(),
            });
        }
    }
    if let Some(ticks) = object_saved_ticks {
        store.object_saved_timestamps.insert(
            (
                model_id,
                identity.entity_type_id,
                identity.entity_id,
                identity.version_id,
            ),
            ticks,
        );
    }
    if let Some(ticks) = model_ticks {
        store.model_entity_version_timestamps.insert(
            (
                model_id,
                identity.entity_type_id,
                identity.entity_id,
                identity.version_id,
            ),
            ticks,
        );
    }
}

#[test]
fn an_unverified_kind_cannot_get_a_flat_sdk_page_or_token() {
    let client = UdmClient::new_in_memory();
    let writer = UdmWriter::new(Arc::new(client.clone()));
    let mut provider = object("Provider", &[("SOURCE", "// provider")]);
    provider.kind = ObjectKind::DataProvider;
    let identity = writer.create_object(&provider).expect("create provider");
    seed_metadata(
        &client,
        &identity,
        None,
        None,
        None,
        Some(SAVED_TICKS),
        None,
    );
    let read =
        read_object(&client, "Provider", Some(&["Source".to_string()])).expect("read stored text");
    assert_eq!(read.version_token, None);
    let error = read_object_page(&client, "Provider", "Source", None, None, ReadClient::Mcp)
        .expect_err("unverified object kind must not claim SDK page parity");
    assert!(
        error.contains("not served by the native SDK-text read route"),
        "{error}"
    );
}

#[test]
fn a_single_part_read_emits_the_sdk_version_token() {
    let client = UdmClient::new_in_memory();
    let writer = UdmWriter::new(Arc::new(client.clone()));
    let identity = writer
        .create_object(&object("PAlpha", &[("SOURCE", "// alpha")]))
        .expect("create PAlpha");
    seed_metadata(
        &client,
        &identity,
        Some((12, 17)),
        Some("81eb782b-33a0-4f12-84bc-d6694a9d78f4"),
        Some("ParentModule"),
        Some(636_163_074_130_000_000),
        Some(637_847_356_281_230_000),
    );

    let read = read_object(&client, "PAlpha", Some(&["Source".to_string()])).expect("read");
    assert_eq!(read.parts.len(), 1);
    let expected = format!("636163074130000000:81eb782b33a04f1284bcd6694a9d78f4:{ALPHA_SHA}");
    assert_eq!(read.version_token.as_deref(), Some(expected.as_str()));
}

#[test]
fn a_full_read_of_a_one_part_object_does_not_borrow_the_single_part_token() {
    let client = UdmClient::new_in_memory();
    let writer = UdmWriter::new(Arc::new(client.clone()));
    let identity = writer
        .create_object(&object("PAlpha", &[("SOURCE", "// alpha")]))
        .expect("create PAlpha");
    seed_metadata(
        &client,
        &identity,
        Some((12, 17)),
        Some("81eb782b-33a0-4f12-84bc-d6694a9d78f4"),
        None,
        Some(636_163_074_130_000_000),
        None,
    );

    let read = read_object(&client, "PAlpha", None).expect("read");
    assert_eq!(read.parts.len(), 1);
    assert_eq!(read.version_token, None);
}

#[test]
fn a_missing_object_saved_output_uses_the_model_timestamp_and_root_parent() {
    let client = UdmClient::new_in_memory();
    let writer = UdmWriter::new(Arc::new(client.clone()));
    let identity = writer
        .create_object(&object("PAlpha", &[("SOURCE", "// alpha")]))
        .expect("create PAlpha");
    seed_metadata(
        &client,
        &identity,
        None,
        None,
        None,
        None,
        Some(637_847_356_281_230_000),
    );

    let read = read_object(&client, "PAlpha", Some(&["Source".to_string()])).expect("read");
    let expected = format!("637847356281230000:root:{ALPHA_SHA}");
    assert_eq!(read.version_token.as_deref(), Some(expected.as_str()));
}

#[test]
fn a_parent_without_a_guid_uses_the_parent_name() {
    let client = UdmClient::new_in_memory();
    let writer = UdmWriter::new(Arc::new(client.clone()));
    let identity = writer
        .create_object(&object("PAlpha", &[("SOURCE", "// alpha")]))
        .expect("create PAlpha");
    seed_metadata(
        &client,
        &identity,
        Some((12, 17)),
        None,
        Some("ParentModule"),
        Some(636_163_074_130_000_000),
        None,
    );

    let read = read_object(&client, "PAlpha", Some(&["Source".to_string()])).expect("read");
    let expected = format!("636163074130000000:ParentModule:{ALPHA_SHA}");
    assert_eq!(read.version_token.as_deref(), Some(expected.as_str()));
}

#[test]
fn a_multi_part_read_has_no_single_part_version_token() {
    let client = UdmClient::new_in_memory();
    let writer = UdmWriter::new(Arc::new(client.clone()));
    let identity = writer
        .create_object(&object(
            "PAlpha",
            &[("SOURCE", "// alpha"), ("RULES", "parm(&x);")],
        ))
        .expect("create PAlpha");
    seed_metadata(
        &client,
        &identity,
        Some((12, 17)),
        Some("81eb782b-33a0-4f12-84bc-d6694a9d78f4"),
        None,
        Some(636_163_074_130_000_000),
        None,
    );

    let read = read_object(&client, "PAlpha", None).expect("read");
    assert_eq!(read.parts.len(), 2);
    assert_eq!(read.version_token, None);
}

fn mark_not_generated(client: &UdmClient, identity: &UdmObjectIdentity) {
    client
        .storage_for_test()
        .write()
        .expect("store")
        .generate_flags
        .insert(
            (
                client.design_model_id(),
                identity.entity_type_id,
                identity.entity_id,
            ),
            "False".into(),
        );
}

#[test]
fn a_rules_only_procedure_page_uses_the_sdk_source_alias() {
    let client = UdmClient::new_in_memory();
    let writer = UdmWriter::new(Arc::new(client.clone()));
    let identity = writer
        .create_object(&object("RulesOnly", &[("RULES", "parm(&x);\n")]))
        .expect("create procedure");
    seed_metadata(&client, &identity, None, None, None, Some(10), None);
    mark_not_generated(&client, &identity);

    for (offset, limit) in [(None, None), (None, Some(0)), (Some(99999), Some(0))] {
        let rules = read_object_page(
            &client,
            "RulesOnly",
            "Rules",
            offset,
            limit,
            ReadClient::Mcp,
        )
        .expect("Rules page");
        let page = read_object_page(
            &client,
            "RulesOnly",
            "Source",
            offset,
            limit,
            ReadClient::Mcp,
        )
        .expect("SDK Source alias");
        assert_eq!(page.part, "Source");
        assert_eq!(page.source, rules.source);
        assert_eq!(page.version_token, rules.version_token);
        assert_eq!(page.offset, rules.offset);
        assert_eq!(page.limit, rules.limit);
        assert_eq!(page.explicit_full_read, limit == Some(0));
    }
    assert!(read_object_page(&client, "RulesOnly", "Events", None, None, ReadClient::Mcp).is_err());
}

#[test]
fn the_source_alias_does_not_guess_between_stored_text_parts() {
    for parts in [
        vec![("RULES", "parm(&x);"), ("EVENTS", "Event Start\nEndEvent")],
        vec![("RULES", "parm(&x);"), ("CONDITIONS", "1 = 1")],
        vec![("RULES", "parm(&x);"), ("RULES", "parm(&y);")],
        vec![("EVENTS", "Event Start\nEndEvent")],
    ] {
        let client = UdmClient::new_in_memory();
        let writer = UdmWriter::new(Arc::new(client.clone()));
        let identity = writer
            .create_object(&object("NoAlias", &parts))
            .expect("create");
        seed_metadata(&client, &identity, None, None, None, Some(10), None);
        mark_not_generated(&client, &identity);
        assert!(
            read_object_page(&client, "NoAlias", "Source", None, None, ReadClient::Mcp).is_err()
        );
    }
}

#[test]
fn the_source_alias_never_replaces_an_explicit_source_or_other_object_kind() {
    let client = UdmClient::new_in_memory();
    let writer = UdmWriter::new(Arc::new(client.clone()));
    let identity = writer
        .create_object(&object(
            "HasSource",
            &[("SOURCE", "// source"), ("RULES", "parm();")],
        ))
        .expect("create");
    seed_metadata(&client, &identity, None, None, None, Some(10), None);
    let page = read_object_page(&client, "HasSource", "Source", None, None, ReadClient::Mcp)
        .expect("source");
    assert_eq!(page.source, "// source");

    for kind in [
        ObjectKind::WebPanel,
        ObjectKind::Transaction,
        ObjectKind::DataProvider,
    ] {
        let client = UdmClient::new_in_memory();
        let writer = UdmWriter::new(Arc::new(client.clone()));
        let mut obj = object("OtherKind", &[("RULES", "parm();")]);
        obj.kind = kind;
        let identity = writer.create_object(&obj).expect("create other kind");
        seed_metadata(&client, &identity, None, None, None, Some(10), None);
        assert!(
            read_object_page(&client, "OtherKind", "Source", None, None, ReadClient::Mcp).is_err()
        );
    }
}

#[test]
fn a_default_mcp_page_uses_the_sdk_defaults_and_keeps_the_full_text_token() {
    let client = UdmClient::new_in_memory();
    let writer = UdmWriter::new(Arc::new(client.clone()));
    let source = (0..250)
        .map(|index| format!("line{index}"))
        .collect::<Vec<_>>()
        .join("\n");
    let identity = writer
        .create_object(&object("PAlpha", &[("SOURCE", &source)]))
        .expect("create PAlpha");
    seed_metadata(
        &client,
        &identity,
        Some((12, 17)),
        Some("81eb782b-33a0-4f12-84bc-d6694a9d78f4"),
        Some("ParentModule"),
        Some(636_163_074_130_000_000),
        None,
    );

    let full_read =
        read_object(&client, "PAlpha", Some(&["Source".to_string()])).expect("full read");
    let page = read_object_page(&client, "PAlpha", "Source", None, None, ReadClient::Mcp)
        .expect("page read");

    assert_eq!(page.part, "Source");
    assert_eq!(page.offset, 0);
    assert_eq!(page.limit, 200);
    assert_eq!(page.total_lines, 250);
    assert_eq!(page.total_bytes, source.len());
    assert!(page.truncated);
    assert!(page.is_truncated_by_worker);
    assert!(!page.explicit_full_read);
    assert_eq!(page.suggested_next_offset, Some(200));
    assert_eq!(page.suggested_next_limit, Some(200));
    assert!(page.source.starts_with("line0\nline1\n"));
    assert!(page.source.ends_with(TRUNCATION_MARKER));
    assert_eq!(page.version_token, full_read.version_token.expect("token"));
}

#[test]
fn a_limit_zero_read_returns_the_original_slice_and_the_same_token() {
    let client = UdmClient::new_in_memory();
    let writer = UdmWriter::new(Arc::new(client.clone()));
    let identity = writer
        .create_object(&object("PAlpha", &[("SOURCE", "// alpha\n")]))
        .expect("create PAlpha");
    seed_metadata(
        &client,
        &identity,
        None,
        None,
        None,
        Some(636_163_074_130_000_000),
        None,
    );

    let full_read =
        read_object(&client, "PAlpha", Some(&["Source".to_string()])).expect("full read");
    let page = read_object_page(&client, "PAlpha", "Source", None, Some(0), ReadClient::Mcp)
        .expect("page read");

    assert_eq!(page.source, "// alpha\n");
    assert_eq!(page.offset, 0);
    assert_eq!(page.limit, 1);
    assert_eq!(page.total_lines, 1);
    assert!(!page.truncated);
    assert!(page.explicit_full_read);
    assert_eq!(page.version_token, full_read.version_token.expect("token"));
}

#[test]
fn an_explicit_window_returns_only_that_window() {
    let client = UdmClient::new_in_memory();
    let writer = UdmWriter::new(Arc::new(client.clone()));
    let identity = writer
        .create_object(&object("PAlpha", &[("SOURCE", "a\nb\nc")]))
        .expect("create PAlpha");
    seed_metadata(
        &client,
        &identity,
        None,
        None,
        None,
        Some(636_163_074_130_000_000),
        None,
    );

    let page = read_object_page(
        &client,
        "PAlpha",
        "source",
        Some(1),
        Some(1),
        ReadClient::Mcp,
    )
    .expect("page read");

    assert_eq!(page.part, "Source");
    assert!(page.source.starts_with('b'));
    assert!(page.source.ends_with(TRUNCATION_MARKER));
    assert_eq!(page.offset, 1);
    assert_eq!(page.limit, 1);
    assert_eq!(page.total_lines, 3);
    assert!(page.truncated);
    assert_eq!(page.suggested_next_offset, Some(2));
    assert_eq!(page.suggested_next_limit, Some(1));
}

#[test]
fn a_part_without_an_sdk_text_token_is_refused_by_the_page_route() {
    let client = UdmClient::new_in_memory();
    let writer = UdmWriter::new(Arc::new(client.clone()));
    let identity = writer
        .create_object(&object(
            "PAlpha",
            &[("SOURCE", "// alpha"), ("VARIABLES", "<Variables/>")],
        ))
        .expect("create PAlpha");
    seed_metadata(
        &client,
        &identity,
        None,
        None,
        None,
        Some(636_163_074_130_000_000),
        None,
    );

    let error = read_object_page(&client, "PAlpha", "Variables", None, None, ReadClient::Mcp)
        .expect_err("Variables has no SDK-text token");
    assert!(error.contains("not served"), "{error}");
}

#[test]
fn a_missing_part_is_refused_by_the_page_route() {
    let client = UdmClient::new_in_memory();
    let writer = UdmWriter::new(Arc::new(client.clone()));
    writer
        .create_object(&object("PAlpha", &[("SOURCE", "// alpha")]))
        .expect("create PAlpha");

    let error = read_object_page(&client, "PAlpha", "Events", None, None, ReadClient::Mcp)
        .expect_err("Events is absent");
    assert!(error.contains("does not have part"), "{error}");
}

#[test]
fn variable_ids_are_not_exposed_and_variables_has_no_sdk_token() {
    let client = UdmClient::new_in_memory();
    let writer = UdmWriter::new(Arc::new(client.clone()));
    let variables = "<Variables><Variable Name=\"Page\" Id=\"7\"><Properties>\
         <Property><Name>OBJ_TYPE</Name><Value>id_OTYPE_VAR</Value></Property>\
         <Property><Name>ATTCUSTOMTYPE</Name><Value>&lt;AttCustomType&gt;&lt;DataType&gt;4&lt;/DataType&gt;&lt;/AttCustomType&gt;</Value></Property>\
         <Property><Name>Length</Name><Value>6</Value></Property>\
         </Properties></Variable></Variables>";
    let identity = writer
        .create_object(&object(
            "PAlpha",
            &[("SOURCE", "&Page = 1\n"), ("VARIABLES", variables)],
        ))
        .expect("create PAlpha");
    seed_metadata(
        &client,
        &identity,
        None,
        None,
        None,
        Some(636_163_074_130_000_000),
        None,
    );

    // The fixture must really carry the code-generator-only part, otherwise the
    // product assertion below would pass without exercising the filter.
    let loaded = UdmReader::new(Arc::new(client.clone()))
        .read_object_by_name("PAlpha")
        .expect("read stored object")
        .expect("PAlpha exists");
    assert!(
        loaded
            .source_parts
            .iter()
            .any(|part| part.name == VARIABLE_IDS_PART),
        "the reader must expose the synthetic part to generators"
    );

    let read = read_object(&client, "PAlpha", Some(&["Variables".to_string()])).expect("read");
    assert_eq!(read.parts.len(), 1);
    assert_eq!(read.parts[0].name, "VARIABLES");
    // The SDK Variables part is declaration text; this payload is the engine's
    // portable JSON, so no SDK-matching token may be emitted for it.
    assert_eq!(read.version_token, None);
}

#[test]
fn an_in_memory_object_without_metadata_keeps_reading_without_a_token() {
    let client = UdmClient::new_in_memory();
    let writer = UdmWriter::new(Arc::new(client.clone()));
    writer
        .create_object(&object("PAlpha", &[("SOURCE", "// alpha")]))
        .expect("create PAlpha");

    let read = read_object(&client, "PAlpha", None).expect("read");
    assert_eq!(read.version_token, None);
}

const SAVED_TICKS: i64 = 636_163_074_130_000_000;

/// A one-`SOURCE` Procedure whose stored metadata the caller seeds below.
fn alpha_with_metadata(
    parent: Option<(i32, i32)>,
    parent_guid: Option<&str>,
    parent_name: Option<&str>,
    object_saved_ticks: Option<i64>,
    model_ticks: Option<i64>,
) -> UdmClient {
    let client = UdmClient::new_in_memory();
    let writer = UdmWriter::new(Arc::new(client.clone()));
    let identity = writer
        .create_object(&object("PAlpha", &[("SOURCE", "// alpha")]))
        .expect("create PAlpha");
    seed_metadata(
        &client,
        &identity,
        parent,
        parent_guid,
        parent_name,
        object_saved_ticks,
        model_ticks,
    );
    client
}

fn source_read_error(client: &UdmClient) -> String {
    read_object(client, "PAlpha", Some(&["Source".to_string()]))
        .expect_err("unsound token inputs must refuse the read")
}

#[test]
fn a_parent_stored_with_a_zero_half_is_refused_not_treated_as_root() {
    for parent in [(12, 0), (0, 17)] {
        let client = alpha_with_metadata(Some(parent), None, None, Some(SAVED_TICKS), None);
        let error = source_read_error(&client);
        assert!(error.contains("zero half"), "{parent:?}: {error}");
    }
}

#[test]
fn a_malformed_parent_guid_is_refused_instead_of_falling_back_to_the_name() {
    let client = alpha_with_metadata(
        Some((12, 17)),
        Some("not-a-guid"),
        Some("ParentModule"),
        Some(SAVED_TICKS),
        None,
    );
    let error = source_read_error(&client);
    assert!(error.contains("parent cannot be established"), "{error}");
    assert!(error.contains("GUID"), "{error}");
}

#[test]
fn a_parent_name_with_a_colon_is_refused() {
    let client = alpha_with_metadata(
        Some((12, 17)),
        None,
        Some("Parent:Module"),
        Some(SAVED_TICKS),
        None,
    );
    let error = source_read_error(&client);
    assert!(error.contains("parent cannot be established"), "{error}");
    assert!(error.contains("':'"), "{error}");
}

#[test]
fn a_parent_with_neither_guid_nor_name_is_refused() {
    let client = alpha_with_metadata(Some((12, 17)), None, None, Some(SAVED_TICKS), None);
    let error = source_read_error(&client);
    assert!(error.contains("neither a GUID nor a name"), "{error}");
}

#[test]
fn missing_last_update_ticks_are_refused() {
    let client = alpha_with_metadata(None, None, None, None, None);
    let error = source_read_error(&client);
    assert!(error.contains("no stored last-update timestamp"), "{error}");
}

#[test]
fn out_of_range_ticks_are_refused_and_not_rescued_by_the_fallback_timestamp() {
    for ticks in [-1, 3_155_378_976_000_000_000] {
        let client =
            alpha_with_metadata(None, None, None, Some(ticks), Some(637_847_356_281_230_000));
        let error = source_read_error(&client);
        assert!(
            error.contains("last-update timestamp is invalid"),
            "{ticks}: {error}"
        );
    }
}

#[test]
fn a_duplicate_stored_source_part_has_no_token_and_is_refused_by_the_page_route() {
    let client = UdmClient::new_in_memory();
    let writer = UdmWriter::new(Arc::new(client.clone()));
    let identity = writer
        .create_object(&object(
            "PAlpha",
            &[("SOURCE", "// first"), ("SOURCE", "// second")],
        ))
        .expect("create PAlpha");
    seed_metadata(
        &client,
        &identity,
        None,
        None,
        None,
        Some(SAVED_TICKS),
        None,
    );

    let read = read_object(&client, "PAlpha", Some(&["Source".to_string()])).expect("read");
    assert_eq!(read.parts.len(), 2);
    assert_eq!(read.version_token, None);
    let error = read_object_page(&client, "PAlpha", "Source", None, None, ReadClient::Mcp)
        .expect_err("two stored SOURCE parts are ambiguous");
    assert!(
        error.contains("did not resolve to one stored part"),
        "{error}"
    );
}

#[test]
fn only_the_verified_object_kinds_receive_an_sdk_text_token() {
    let kinds = [
        ObjectKind::Attribute,
        ObjectKind::DataProvider,
        ObjectKind::DataSelector,
        ObjectKind::DataView,
        ObjectKind::DesignSystem,
        ObjectKind::Domain,
        ObjectKind::Module,
        ObjectKind::Procedure,
        ObjectKind::StructuredDataType,
        ObjectKind::Table,
        ObjectKind::Transaction,
        ObjectKind::WebPanel,
    ];
    for kind in kinds {
        let verified = matches!(
            kind,
            ObjectKind::Procedure | ObjectKind::WebPanel | ObjectKind::Transaction
        );
        for part in ["SOURCE", "EVENTS", "RULES", "CONDITIONS"] {
            assert_eq!(
                sdk_text_token_eligible(kind, part),
                verified,
                "{kind:?} {part}"
            );
        }
        for part in ["VARIABLES", "STRUCTURE", "WEBFORM", "PATTERNINSTANCE"] {
            assert!(!sdk_text_token_eligible(kind, part), "{kind:?} {part}");
        }
        // The page route resolves the kind from the type name `read_object` reports.
        assert_eq!(
            kind_from_type_name(type_name(kind)).is_some_and(sdk_text_object_kind),
            verified,
            "{kind:?}"
        );
    }
}

#[test]
fn scoped_reads_select_the_active_design_model_inside_the_read_view() {
    let trunk = UdmClient::new_in_memory();
    let branch = trunk.clone().with_design_model_id(4);
    let trunk_id = UdmWriter::new(Arc::new(trunk.clone()))
        .create_object(&object("PAlpha", &[("SOURCE", "// alpha")]))
        .expect("create trunk PAlpha");
    seed_metadata(&trunk, &trunk_id, None, None, None, Some(SAVED_TICKS), None);

    let branch_id = UdmWriter::new(Arc::new(branch.clone()))
        .create_object(&object("PAlpha", &[("SOURCE", "// branch")]))
        .expect("create branch PAlpha");
    seed_metadata(
        &branch,
        &branch_id,
        None,
        None,
        None,
        Some(637_847_356_281_230_000),
        None,
    );

    let unnamed_read =
        read_object_scoped(&trunk, None, "PAlpha", Some(&["Source".to_string()])).unwrap_err();
    assert!(
        matches!(&unnamed_read, KbReadError::VersionScope(msg) if msg.contains("active version must be named")),
        "{unnamed_read:?}"
    );
    let unnamed_page = read_object_page_scoped(
        &trunk,
        None,
        "PAlpha",
        "Source",
        None,
        None,
        ReadClient::Mcp,
    )
    .unwrap_err();
    assert!(
        matches!(&unnamed_page, KbReadError::VersionScope(msg) if msg.contains("active version must be named")),
        "{unnamed_page:?}"
    );

    let active_branch = Some(ActiveVersion {
        design_model_id: 4,
        kb_version_id: 4,
    });
    let expected_branch =
        read_object(&branch, "PAlpha", Some(&["Source".to_string()])).expect("direct branch read");
    let scoped_read = read_object_scoped(
        &trunk,
        active_branch,
        "PAlpha",
        Some(&["Source".to_string()]),
    )
    .expect("scoped branch read from trunk client");
    assert_eq!(scoped_read.parts[0].source, "// branch");
    assert_eq!(scoped_read.version_token, expected_branch.version_token);

    let scoped_page = read_object_page_scoped(
        &trunk,
        active_branch,
        "PAlpha",
        "Source",
        None,
        None,
        ReadClient::Mcp,
    )
    .expect("scoped branch page read from trunk client");
    assert_eq!(scoped_page.source, "// branch");
    assert_eq!(
        Some(scoped_page.version_token.as_str()),
        expected_branch.version_token.as_deref()
    );

    let wrong_version = read_object_page_scoped(
        &trunk,
        Some(ActiveVersion {
            design_model_id: 4,
            kb_version_id: 99,
        }),
        "PAlpha",
        "Source",
        None,
        None,
        ReadClient::Mcp,
    )
    .unwrap_err();
    assert!(
        matches!(&wrong_version, KbReadError::VersionScope(msg) if msg.contains("not to the active version 99")),
        "{wrong_version:?}"
    );
}

#[test]
fn scoped_reads_validate_inputs_before_selecting_version_scope() {
    let trunk = UdmClient::new_in_memory();
    let branch = trunk.clone().with_design_model_id(4);
    UdmWriter::new(Arc::new(trunk.clone()))
        .create_object(&object("PAlpha", &[("SOURCE", "// trunk")]))
        .expect("create trunk PAlpha");
    UdmWriter::new(Arc::new(branch))
        .create_object(&object("PAlpha", &[("SOURCE", "// branch")]))
        .expect("create branch PAlpha");

    assert_eq!(
        read_object_scoped(&trunk, None, "   ", None),
        Err(KbReadError::Operation("object name is required".into()))
    );
    assert_eq!(
        read_object_page_scoped(&trunk, None, "PAlpha", " ", None, None, ReadClient::Mcp),
        Err(KbReadError::Operation(
            "part is required for a single-part page read".into()
        ))
    );
    assert_eq!(
        read_object_page_scoped(&trunk, None, " ", "Source", None, None, ReadClient::Mcp),
        Err(KbReadError::Operation("object name is required".into()))
    );
}

#[test]
fn autonomous_metadata_and_version_token_resolution() {
    assert!(sdk_text_part("SOURCE"));
    assert!(sdk_text_part("EVENTS"));
    assert!(sdk_text_part("RULES"));
    assert!(sdk_text_part("CONDITIONS"));
    assert!(sdk_text_token_eligible(ObjectKind::Procedure, "SOURCE"));

    let client = UdmClient::new_in_memory();
    let source_text = "// autonomous procedure logic";
    let identity = UdmWriter::new(Arc::new(client.clone()))
        .create_object(&object("PAutoTokenProc", &[("SOURCE", source_text)]))
        .expect("create PAutoTokenProc");
    seed_metadata(
        &client,
        &identity,
        None,
        None,
        None,
        Some(SAVED_TICKS),
        None,
    );

    let read_all = read_object(&client, "PAutoTokenProc", None).expect("read PAutoTokenProc");
    assert_eq!(read_all.parts.len(), 1);
    let part = &read_all.parts[0];
    assert_eq!(part.name, "SOURCE");
    assert_eq!(part.source, source_text);

    let token_page = read_object_page(
        &client,
        "PAutoTokenProc",
        "SOURCE",
        None,
        None,
        ReadClient::Mcp,
    )
    .expect("read page with token");
    assert_eq!(token_page.source, source_text);
    assert!(!token_page.version_token.is_empty());
}

fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &byte in bytes {
        out.push(HEX[(byte >> 4) as usize] as char);
        out.push(HEX[(byte & 0x0F) as usize] as char);
    }
    out
}

fn webpanel_properties_xml(id: i32) -> String {
    let flag = match id % 10 {
        0 => "<Property><Name>WEB_COMP</Name><Value>Master</Value></Property>",
        1 => "<Property><Name>WEB_COMP</Name><Value>Yes</Value></Property>",
        _ => "",
    };
    format!(
        "<Properties><Property><Name>Name</Name><Value>Wp{id:04}</Value></Property>{flag}</Properties>"
    )
}

#[derive(Default)]
struct CapturedSqlStats {
    queries: Vec<String>,
    response_bytes: usize,
}

fn hooked_webpanel_live_client(
    webpanel_count: i32,
    blob_bytes_per_webpanel: usize,
) -> (UdmClient, Arc<std::sync::Mutex<CapturedSqlStats>>) {
    use crate::udm::client::InMemoryDatabase;
    use crate::udm::connection::{AuthMode, KbConnectionInfo};

    let stats = Arc::new(std::sync::Mutex::new(CapturedSqlStats::default()));
    let stats_hook = Arc::clone(&stats);

    let mut active_rows = String::new();
    active_rows.push_str("12\t1\t1\tRootModule\r\n");
    for id in 1..=20 {
        active_rows.push_str(&format!("38\t{id}\t1\tProc{id:03}\r\n"));
    }
    for id in 1..=webpanel_count {
        active_rows.push_str(&format!("47\t{id}\t1\tWp{id:04}\r\n"));
    }

    let data_blob = vec![0xABu8; blob_bytes_per_webpanel];
    let data_hex = hex_encode(&data_blob);
    let props_by_id: std::collections::HashMap<i32, (usize, String)> = (1..=webpanel_count)
        .map(|id| {
            let xml = webpanel_properties_xml(id);
            let len = xml.len();
            let hex = hex_encode(xml.as_bytes());
            (id, (len, hex))
        })
        .collect();

    let entity_type_rows: String = InMemoryDatabase::new()
        .entity_types
        .into_iter()
        .map(|et| format!("{}\t{}\t{}\r\n", et.entity_type_id, et.name, et.namespace))
        .collect();

    let client = UdmClient::from_connection_info(KbConnectionInfo {
        server_instance: "(LocalDB)\\GxEngineHookedTest".to_string(),
        db_name: "gx_engine_hooked_test".to_string(),
        auth_mode: AuthMode::Integrated,
        create_db_in_kb_folder: None,
        directory: None,
        data_file: None,
        log_file: None,
        host_name: None,
        detach_on_close: None,
    })
    .with_live_sql_hook(move |sql| {
        let response = if sql.contains("FROM EntityType") {
            entity_type_rows.clone()
        } else if sql.contains("FROM ModelEntityVersion") {
            active_rows.clone()
        } else if sql.contains("FROM EntityVersion") {
            let selects_data = sql.contains("EntityVersionData");
            if let Some(values_start) = sql.find("VALUES ") {
                let rest = &sql[values_start + "VALUES ".len()..];
                let values_end = rest.find(") AS k").unwrap_or(rest.len());
                let tuples = &rest[..values_end];
                let mut out = String::new();
                for tuple in tuples.split("), (") {
                    let clean = tuple.trim_matches(|c| c == '(' || c == ')' || c == ' ');
                    let parts: Vec<&str> = clean.split(',').map(str::trim).collect();
                    if parts.len() == 3 {
                        let entity_type: i32 = parts[0].parse().unwrap_or(0);
                        let entity_id: i32 = parts[1].parse().unwrap_or(0);
                        let version_id: i32 = parts[2].parse().unwrap_or(0);
                        if entity_type == 47 && version_id == 1 {
                            if let Some((props_len, props_hex)) = props_by_id.get(&entity_id) {
                                if selects_data {
                                    out.push_str(&format!(
                                        "47\t{entity_id}\t1\t{}\t{data_hex}\t{props_len}\t{props_hex}\r\n",
                                        data_blob.len()
                                    ));
                                } else {
                                    out.push_str(&format!(
                                        "47\t{entity_id}\t1\t{props_len}\t{props_hex}\r\n"
                                    ));
                                }
                            }
                        }
                    }
                }
                out
            } else {
                // Single-row fallback path: WHERE EntityTypeId = 47 AND EntityId = <id> AND EntityVersionId = 1
                let entity_id: i32 = sql
                    .split("EntityId = ")
                    .nth(1)
                    .and_then(|s| s.split_whitespace().next())
                    .and_then(|s| s.parse().ok())
                    .unwrap_or(0);
                if let Some((props_len, props_hex)) = props_by_id.get(&entity_id) {
                    format!(
                        "PRESENT\t{}\t{data_hex}\t{props_len}\t{props_hex}\r\n",
                        data_blob.len()
                    )
                } else {
                    String::new()
                }
            }
        } else {
            return Err(format!("unexpected SQL in hook: {sql}"));
        };
        let mut guard = stats_hook.lock().expect("stats lock");
        guard.queries.push(sql.to_string());
        guard.response_bytes += response.len();
        Ok(response)
    });

    client
        .storage_for_test()
        .write()
        .expect("store")
        .entity_types = InMemoryDatabase::new().entity_types;

    (client, stats)
}

#[test]
#[ignore = "synthetic benchmark; run by name with --ignored --nocapture"]
fn benchmark_query_objects_600_webpanels() {
    const WEBPANELS: i32 = 600;
    const BLOB_BYTES: usize = 4096;
    const ITERATIONS: usize = 10;

    let mut samples_ms = Vec::with_capacity(ITERATIONS);
    let mut total_queries = 0usize;
    let mut ev_queries = 0usize;
    let mut response_bytes = 0usize;
    let mut selects_data_count = 0usize;

    for _ in 0..ITERATIONS {
        let (client, stats) = hooked_webpanel_live_client(WEBPANELS, BLOB_BYTES);
        let started = std::time::Instant::now();
        let result = query_objects(&client, None, Some("WebPanel"), None, 50).expect("query");
        let elapsed_ms = started.elapsed().as_secs_f64() * 1000.0;
        assert_eq!(result.total, 480);
        assert!(result.truncated);
        assert_eq!(result.objects.len(), 50);
        samples_ms.push(elapsed_ms);

        let guard = stats.lock().expect("stats");
        total_queries = guard.queries.len();
        ev_queries = guard
            .queries
            .iter()
            .filter(|q| q.contains("FROM EntityVersion"))
            .count();
        selects_data_count = guard
            .queries
            .iter()
            .filter(|q| q.contains("EntityVersionData"))
            .count();
        response_bytes = guard.response_bytes;
    }

    samples_ms.sort_by(f64::total_cmp);
    let median_ms = samples_ms[samples_ms.len() / 2];
    let min_ms = samples_ms[0];
    println!(
        "query_objects benchmark (W={WEBPANELS}, blob={BLOB_BYTES}B, {ITERATIONS} iters): total_sql={total_queries}, entity_version_sql={ev_queries}, selects_data={selects_data_count}, response_bytes={response_bytes}, median={median_ms:.3} ms, min={min_ms:.3} ms"
    );
}

#[test]
fn query_objects_batches_webpanel_properties_without_entity_version_data() {
    // 600 matched WebPanels (480 WebPanel, 60 MasterPage, 60 WebComponent) plus 1 Module + 20 Procedures.
    let (client, stats) = hooked_webpanel_live_client(600, 4096);
    let filtered =
        query_objects(&client, None, Some("WebPanel"), None, 50).expect("WebPanel query");
    assert_eq!(filtered.total, 480);
    assert!(filtered.truncated);
    assert_eq!(filtered.objects.len(), 50);
    assert!(
        filtered
            .objects
            .iter()
            .all(|obj| obj.object_type == "WebPanel")
    );
    assert_eq!(filtered.objects[0].name, "Wp0002");
    assert_eq!(filtered.objects[1].name, "Wp0003");

    {
        let guard = stats.lock().expect("stats");
        let mev_queries = guard
            .queries
            .iter()
            .filter(|q| q.contains("FROM ModelEntityVersion"))
            .count();
        let ev_queries: Vec<&String> = guard
            .queries
            .iter()
            .filter(|q| q.contains("FROM EntityVersion"))
            .collect();
        assert_eq!(
            mev_queries, 1,
            "expected exactly 1 ModelEntityVersion query"
        );
        assert_eq!(
            ev_queries.len(),
            2,
            "600 WebPanels must batch into ceil(600 / 500) = 2 EntityVersion queries, got {}",
            ev_queries.len()
        );
        for sql in &ev_queries {
            assert!(
                !sql.contains("EntityVersionData"),
                "kb-query must not select EntityVersionData: {sql}"
            );
            assert!(
                sql.contains("EntityVersionProperties"),
                "kb-query must select EntityVersionProperties: {sql}"
            );
            assert!(
                sql.contains("JOIN (VALUES "),
                "kb-query must use chunked VALUES join: {sql}"
            );
        }
    }

    // Unscoped query on a fresh live client: Module-first ordinal order, all subtypes classified in 2 batches.
    let (unscoped_client, unscoped_stats) = hooked_webpanel_live_client(600, 4096);
    let unscoped = query_objects(&unscoped_client, None, None, None, 200).expect("unscoped query");
    assert_eq!(unscoped.total, 621);
    assert!(unscoped.truncated);
    assert_eq!(unscoped.objects.len(), 200);
    assert_eq!(unscoped.objects[0].name, "RootModule");
    assert_eq!(unscoped.objects[0].object_type, "Module");
    assert_eq!(unscoped.objects[1].name, "Proc001");
    assert_eq!(unscoped.objects[1].object_type, "Procedure");
    // Wp0001 -> WebComponent (1 % 10 == 1), Wp0002 -> WebPanel, Wp0010 -> MasterPage (10 % 10 == 0).
    let find_type = |name: &str| {
        unscoped
            .objects
            .iter()
            .find(|obj| obj.name == name)
            .map(|obj| obj.object_type.as_str())
    };
    assert_eq!(find_type("Wp0001"), Some("WebComponent"));
    assert_eq!(find_type("Wp0002"), Some("WebPanel"));
    assert_eq!(find_type("Wp0010"), Some("MasterPage"));

    {
        let guard = unscoped_stats.lock().expect("stats");
        let ev_queries: Vec<&String> = guard
            .queries
            .iter()
            .filter(|q| q.contains("FROM EntityVersion"))
            .collect();
        assert_eq!(ev_queries.len(), 2);
        assert!(ev_queries.iter().all(|q| !q.contains("EntityVersionData")));
    }

    // Non-WebPanel filtered query must issue zero EntityVersion queries.
    let (proc_client, proc_stats) = hooked_webpanel_live_client(600, 4096);
    let procs = query_objects(&proc_client, None, Some("Procedure"), None, 50).expect("proc query");
    assert_eq!(procs.total, 20);
    assert_eq!(
        proc_stats
            .lock()
            .expect("stats")
            .queries
            .iter()
            .filter(|q| q.contains("FROM EntityVersion"))
            .count(),
        0
    );
}

#[test]
fn query_objects_preserves_fail_closed_webpanel_errors_on_live_batch_reads() {
    use crate::udm::client::InMemoryDatabase;
    use crate::udm::connection::{AuthMode, KbConnectionInfo};

    let entity_type_rows: String = InMemoryDatabase::new()
        .entity_types
        .into_iter()
        .map(|et| format!("{}\t{}\t{}\r\n", et.entity_type_id, et.name, et.namespace))
        .collect();

    let make_client = |ev_response: String| {
        let et_rows = entity_type_rows.clone();
        UdmClient::from_connection_info(KbConnectionInfo {
            server_instance: "(LocalDB)\\GxEngineHookedErr".to_string(),
            db_name: "gx_engine_hooked_err".to_string(),
            auth_mode: AuthMode::Integrated,
            create_db_in_kb_folder: None,
            directory: None,
            data_file: None,
            log_file: None,
            host_name: None,
            detach_on_close: None,
        })
        .with_live_sql_hook(move |sql| {
            if sql.contains("FROM EntityType") {
                Ok(et_rows.clone())
            } else if sql.contains("FROM ModelEntityVersion") {
                Ok("47\t42\t3\tBrokenPanel\r\n".to_string())
            } else if sql.contains("FROM EntityVersion") {
                assert!(!sql.contains("EntityVersionData"), "{sql}");
                Ok(ev_response.clone())
            } else {
                Err(format!("unexpected SQL: {sql}"))
            }
        })
    };

    // Missing EntityVersion row
    let err = query_objects(
        &make_client(String::new()),
        None,
        Some("WebPanel"),
        None,
        10,
    )
    .unwrap_err();
    assert_eq!(
        err,
        "cannot classify WebPanel 'BrokenPanel' (47/42/3): the active version record is missing"
    );

    // NULL EntityVersionProperties
    let err = query_objects(
        &make_client("47\t42\t3\t0\tNULL\r\n".to_string()),
        None,
        Some("WebPanel"),
        None,
        10,
    )
    .unwrap_err();
    assert_eq!(
        err,
        "cannot classify WebPanel 'BrokenPanel' (47/42/3): stored properties are missing"
    );

    // Unsupported WEB_COMP value
    let bad_xml =
        "<Properties><Property><Name>WEB_COMP</Name><Value>No</Value></Property></Properties>";
    let err = query_objects(
        &make_client(format!(
            "47\t42\t3\t{}\t{}\r\n",
            bad_xml.len(),
            hex_encode(bad_xml.as_bytes())
        )),
        None,
        Some("WebPanel"),
        None,
        10,
    )
    .unwrap_err();
    assert_eq!(
        err,
        "cannot classify WebPanel 'BrokenPanel' (47/42/3): unsupported WEB_COMP value"
    );
}

#[test]
fn query_objects_pushes_type_and_used_by_filters_into_live_sql() {
    use crate::udm::client::InMemoryDatabase;
    use crate::udm::connection::{AuthMode, KbConnectionInfo};
    use std::sync::{Arc, Mutex};

    let entity_type_rows: String = InMemoryDatabase::new()
        .entity_types
        .into_iter()
        .map(|et| format!("{}\t{}\t{}\r\n", et.entity_type_id, et.name, et.namespace))
        .collect();

    let make_client = || {
        let captured: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let captured_hook = Arc::clone(&captured);
        let et_rows = entity_type_rows.clone();
        let client = UdmClient::from_connection_info(KbConnectionInfo {
            server_instance: "(LocalDB)\\GxEngineQueryFilterTest".to_string(),
            db_name: "gx_engine_query_filter_test".to_string(),
            auth_mode: AuthMode::Integrated,
            create_db_in_kb_folder: None,
            directory: None,
            data_file: None,
            log_file: None,
            host_name: None,
            detach_on_close: None,
        })
        .with_live_sql_hook(move |sql| {
            captured_hook.lock().expect("lock").push(sql.to_string());
            if sql.contains("FROM EntityType") {
                Ok(et_rows.clone())
            } else if sql
                .contains("FROM ModelEntityVersion WHERE ModelId = 1 AND EntityTypeId IN (38)")
            {
                Ok("38\t10\t1\tAlphaProc\r\n38\t11\t1\tBetaProc\r\n".to_string())
            } else if sql.contains(
                "FROM ModelEntityVersion WHERE ModelId = 1 AND EntityTypeId IN (12, 27, 29, 30, 31, 33, 38, 40, 41, 43, 47, 57)",
            ) {
                Ok("12\t1\t1\tRootMod\r\n38\t10\t1\tAlphaProc\r\n43\t20\t1\tCustomer\r\n".to_string())
            } else if sql.contains(
                "FROM ModelEntityVersion WHERE ModelId = 1 AND LOWER(ModelEntityVersionName) = N'customer'",
            ) {
                Ok("43\t20\t1\tCustomer\r\n".to_string())
            } else if sql.contains("FROM ModelCrossReference WHERE ModelId = 1") {
                Ok("38\t10\t43\t20\t1\r\n".to_string())
            } else {
                Err(format!("unexpected or unfiltered SQL in query_objects hook: {sql}"))
            }
        });
        (client, captured)
    };

    // 1. Type-filtered query pushes EntityTypeId IN (38) only.
    let (client, captured) = make_client();
    let res = query_objects(&client, None, Some("Procedure"), None, 5).expect("type query");
    assert_eq!(res.total, 2);
    assert_eq!(res.objects[0].name, "AlphaProc");
    let queries = captured.lock().unwrap();
    assert!(
        queries
            .iter()
            .any(|q| q.contains("WHERE ModelId = 1 AND EntityTypeId IN (38)")),
        "{queries:#?}"
    );
    assert!(
        !queries
            .iter()
            .any(|q| q.ends_with("FROM ModelEntityVersion WHERE ModelId = 1")),
        "{queries:#?}"
    );

    // 2. Unfiltered query pushes the 12 served object EntityTypeIds only.
    let (client, captured) = make_client();
    let res = query_objects(&client, None, None, None, 10).expect("unfiltered query");
    assert_eq!(res.total, 3);
    assert_eq!(res.objects[0].name, "RootMod");
    let queries = captured.lock().unwrap();
    assert!(
        queries.iter().any(|q| {
            q.contains("EntityTypeId IN (12, 27, 29, 30, 31, 33, 38, 40, 41, 43, 47, 57)")
        }),
        "{queries:#?}"
    );

    // 3. used_by + type query resolves target by name first, then queries only Procedure rows.
    let (client, captured) = make_client();
    let res = query_objects(&client, None, Some("Procedure"), Some("Customer"), 10)
        .expect("used_by query");
    assert_eq!(res.total, 1);
    assert_eq!(res.objects[0].name, "AlphaProc");
    let queries = captured.lock().unwrap();
    assert!(
        queries
            .iter()
            .any(|q| q.contains("LOWER(ModelEntityVersionName) = N'customer'")),
        "{queries:#?}"
    );
    assert!(
        queries
            .iter()
            .any(|q| q.contains("WHERE ModelId = 1 AND EntityTypeId IN (38)")),
        "{queries:#?}"
    );
    assert!(
        !queries
            .iter()
            .any(|q| q.ends_with("FROM ModelEntityVersion WHERE ModelId = 1")),
        "{queries:#?}"
    );
}

/// Synthetic KBTeste-shaped benchmark (3,701 ModelEntityVersion rows: 200 Procedures, 320 served
/// objects, 3,381 parts/metadata) comparing unfiltered baseline scans against targeted SQL filters
/// across `object_inspect_minimal`, `procedure_list_page`, and `query_objects --type Procedure --limit 5`.
/// Run with:
/// `cargo test --release --manifest-path src/gx-engine/Cargo.toml --lib benchmark_kbteste_targeted_sql_filters -- --ignored --nocapture`
#[test]
#[ignore = "synthetic benchmark; run by name with --ignored --nocapture"]
fn benchmark_kbteste_targeted_sql_filters() {
    use crate::udm::client::InMemoryDatabase;
    use crate::udm::connection::{AuthMode, KbConnectionInfo};
    use std::sync::{Arc, Mutex};
    use std::time::Instant;

    let entity_type_rows: String = InMemoryDatabase::new()
        .entity_types
        .into_iter()
        .map(|et| format!("{}\t{}\t{}\r\n", et.entity_type_id, et.name, et.namespace))
        .collect();

    // Build 3,701 ModelEntityVersion rows mirroring KBTeste (docs/udm_storage_notes.md):
    // 200 Procedures (38), 61 Attributes (27), 15 WebPanels (47), 14 SDTs (40), 14 Domains (33),
    // 8 Tables (41), 8 Transactions (43), plus 3,381 non-object part/metadata rows (95, 152, 98, ...).
    let mut all_rows: Vec<(i32, i32, i32, String)> = Vec::with_capacity(3701);
    for i in 1..=200 {
        all_rows.push((38, i, 1, format!("Proc{i:04}")));
    }
    for i in 1..=61 {
        all_rows.push((27, i, 1, format!("Attr{i:04}")));
    }
    for i in 1..=15 {
        all_rows.push((47, i, 1, format!("Panel{i:04}")));
    }
    for i in 1..=14 {
        all_rows.push((40, i, 1, format!("Sdt{i:04}")));
    }
    for i in 1..=14 {
        all_rows.push((33, i, 1, format!("Dom{i:04}")));
    }
    for i in 1..=8 {
        all_rows.push((41, i, 1, format!("Tbl{i:04}")));
    }
    for i in 1..=8 {
        all_rows.push((43, i, 1, format!("Trn{i:04}")));
    }
    for i in 1..=3381 {
        let ty = match i % 5 {
            0 => 95,  // Documentation
            1 => 152, // SDTItemEntity
            2 => 98,  // Help
            3 => 102, // Rules
            _ => 105, // Variables
        };
        all_rows.push((ty, i, 1, format!("Part{i:04}")));
    }
    assert_eq!(all_rows.len(), 3701);

    let all_rows = Arc::new(all_rows);
    let utf16_hex = |text: &str| -> (usize, String) {
        let bytes: Vec<u8> = text.encode_utf16().flat_map(u16::to_le_bytes).collect();
        let hex: String = bytes.iter().map(|b| format!("{b:02X}")).collect();
        (bytes.len(), hex)
    };
    let (desc_len, desc_hex) = utf16_hex("Bench proc");
    let (root_len, root_hex) = utf16_hex("Root Module");
    let (user_len, user_hex) = utf16_hex("GeneXus");
    let (part_len, part_hex) = utf16_hex("Rules");

    let make_client = || {
        let mev_rows_returned = Arc::new(Mutex::new(0usize));
        let mev_queries = Arc::new(Mutex::new(0usize));
        let rows_ref = Arc::clone(&all_rows);
        let returned_ref = Arc::clone(&mev_rows_returned);
        let queries_ref = Arc::clone(&mev_queries);
        let et_rows = entity_type_rows.clone();
        let desc_hex = desc_hex.clone();
        let root_hex = root_hex.clone();
        let user_hex = user_hex.clone();
        let part_hex = part_hex.clone();

        let client = UdmClient::from_connection_info(KbConnectionInfo {
            server_instance: "(LocalDB)\\GxEngineKbTesteBench".to_string(),
            db_name: "gx_engine_kbteste_bench".to_string(),
            auth_mode: AuthMode::Integrated,
            create_db_in_kb_folder: None,
            directory: None,
            data_file: None,
            log_file: None,
            host_name: None,
            detach_on_close: None,
        })
        .with_live_sql_hook(move |sql| {
            if sql.contains("FROM UdmModel") {
                return Ok("1\t0\t13\t3C50726F706572746965732F3E\r\n".to_string());
            }
            if sql.contains("FROM EntityType") {
                return Ok(et_rows.clone());
            }
            if sql.contains("FROM ModelEntityVersion m JOIN Entity e") {
                return Ok(
                    "83a55789-716f-4c13-a03c-215b167050e8\t12\t1\tafa47377-41d5-4ae8-9755-6f53150aa361\tPRESENT\tRoot Module\tPRESENT\t2026-01-01T00:00:00\t2026-01-01T00:00:00\r\n"
                        .to_string(),
                );
            }
            if sql.contains("FROM ModelEntityVersion m JOIN EntityVersion v") {
                return Ok(format!(
                    "3\t3\t{desc_len}\t{desc_hex}\t{desc_len}\t{desc_hex}\t12\t1\r\n"
                ));
            }
            if sql.contains("FROM ModelEntityVersion m JOIN EntityType t") {
                return Ok(format!("12\t1\t{root_len}\t{root_hex}\t0\t0\r\n"));
            }
            if sql.contains("Udm.Types.User") {
                return Ok(format!("3\t{user_len}\t{user_hex}\r\n"));
            }
            if sql.contains("FROM EntityVersionComposition c JOIN EntityType t") {
                return Ok(format!("{part_len}\t{part_hex}\t0\t\r\n"));
            }
            if sql.contains("FROM ModelEntityVersion m LEFT JOIN ModelEntityOutput o") {
                let mut out = String::new();
                for id in 1..=20 {
                    out.push_str(&format!("{id}\t0\t\t2026-01-01T00:00:00\r\n"));
                }
                return Ok(out);
            }
            if sql.contains("FROM EntityVersion e JOIN (VALUES ") {
                let wp_xml = "<Properties/>";
                let wp_hex = hex_encode(wp_xml.as_bytes());
                let mut out = String::new();
                for id in 1..=15 {
                    out.push_str(&format!("47\t{id}\t1\t{}\t{wp_hex}\r\n", wp_xml.len()));
                }
                return Ok(out);
            }
            if sql.contains("FROM ModelEntityVersion WHERE ModelId = 1") {
                *queries_ref.lock().unwrap() += 1;
                let mut out = String::new();
                let mut count = 0usize;
                if let Some(in_idx) = sql.find("EntityTypeId IN (") {
                    let rest = &sql[in_idx + "EntityTypeId IN (".len()..];
                    let end = rest.find(')').unwrap_or(rest.len());
                    let allowed: Vec<i32> = rest[..end]
                        .split(',')
                        .filter_map(|s| s.trim().parse::<i32>().ok())
                        .collect();
                    for (ty, id, ver, name) in rows_ref.iter() {
                        if allowed.contains(ty) {
                            out.push_str(&format!("{ty}\t{id}\t{ver}\t{name}\r\n"));
                            count += 1;
                        }
                    }
                } else if let Some(name_idx) = sql.find("LOWER(ModelEntityVersionName) = N'") {
                    let rest = &sql[name_idx + "LOWER(ModelEntityVersionName) = N'".len()..];
                    let end = rest.find('\'').unwrap_or(rest.len());
                    let wanted = &rest[..end];
                    for (ty, id, ver, name) in rows_ref.iter() {
                        if name.eq_ignore_ascii_case(wanted) {
                            out.push_str(&format!("{ty}\t{id}\t{ver}\t{name}\r\n"));
                            count += 1;
                        }
                    }
                } else {
                    for (ty, id, ver, name) in rows_ref.iter() {
                        out.push_str(&format!("{ty}\t{id}\t{ver}\t{name}\r\n"));
                        count += 1;
                    }
                }
                *returned_ref.lock().unwrap() += count;
                return Ok(out);
            }
            Err(format!("unexpected SQL in benchmark hook: {sql}"))
        });
        (client, mev_queries, mev_rows_returned)
    };

    const ITERATIONS: usize = 15;
    let median = |mut v: Vec<f64>| {
        v.sort_by(f64::total_cmp);
        v[v.len() / 2]
    };

    let mut inspect_ms = Vec::with_capacity(ITERATIONS);
    let mut list_ms = Vec::with_capacity(ITERATIONS);
    let mut query_proc_ms = Vec::with_capacity(ITERATIONS);
    let mut query_all_ms = Vec::with_capacity(ITERATIONS);
    let mut baseline_scan_ms = Vec::with_capacity(ITERATIONS);

    for _ in 0..ITERATIONS {
        // Baseline full-table scan (what get_active_objects used to transfer on every cold call).
        let (c, q, r) = make_client();
        let t0 = Instant::now();
        let all = c.get_active_objects(1).unwrap();
        baseline_scan_ms.push(t0.elapsed().as_secs_f64() * 1000.0);
        assert_eq!(all.len(), 3701);
        assert_eq!(*q.lock().unwrap(), 1);
        assert_eq!(*r.lock().unwrap(), 3701);

        // kb-inspect
        let (c, q, r) = make_client();
        let t0 = Instant::now();
        let insp = c.procedure_inspect_minimal(None, "Proc0042").unwrap();
        inspect_ms.push(t0.elapsed().as_secs_f64() * 1000.0);
        assert_eq!(insp.name, "Proc0042");
        assert_eq!(*q.lock().unwrap(), 1);
        assert_eq!(*r.lock().unwrap(), 1);

        // kb-list-procedures
        let (c, q, r) = make_client();
        let t0 = Instant::now();
        let page = c.procedure_list_page(None, 0, 20).unwrap();
        list_ms.push(t0.elapsed().as_secs_f64() * 1000.0);
        assert_eq!(page.total, 200);
        assert_eq!(*q.lock().unwrap(), 1);
        assert_eq!(*r.lock().unwrap(), 200);

        // kb-query --type Procedure --limit 5
        let (c, q, r) = make_client();
        let t0 = Instant::now();
        let res = query_objects(&c, None, Some("Procedure"), None, 5).unwrap();
        query_proc_ms.push(t0.elapsed().as_secs_f64() * 1000.0);
        assert_eq!(res.total, 200);
        assert_eq!(res.objects.len(), 5);
        assert_eq!(*q.lock().unwrap(), 1);
        assert_eq!(*r.lock().unwrap(), 200);

        // kb-query (unfiltered)
        let (c, q, r) = make_client();
        let t0 = Instant::now();
        let res = query_objects(&c, None, None, None, 20).unwrap();
        query_all_ms.push(t0.elapsed().as_secs_f64() * 1000.0);
        assert_eq!(res.total, 320);
        assert_eq!(*q.lock().unwrap(), 1);
        assert_eq!(*r.lock().unwrap(), 320);
    }

    println!(
        "KBTeste-shaped 3,701-row synthetic benchmark (median of {ITERATIONS} runs):\n\
         - baseline unfiltered scan: 3,701 rows, {:.3} ms\n\
         - kb-inspect: 1 row (99.97% fewer), {:.3} ms\n\
         - kb-list-procedures: 200 rows (94.60% fewer), {:.3} ms\n\
         - kb-query --type Procedure --limit 5: 200 rows (94.60% fewer), {:.3} ms\n\
         - kb-query (unfiltered): 320 rows (91.35% fewer), {:.3} ms",
        median(baseline_scan_ms),
        median(inspect_ms),
        median(list_ms),
        median(query_proc_ms),
        median(query_all_ms),
    );
}
