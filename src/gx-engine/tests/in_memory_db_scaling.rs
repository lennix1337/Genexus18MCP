//! Scaling benchmark and regression tests for `InMemoryDatabase` keyed map storage.

#![forbid(unsafe_code)]

use gx_engine::udm::{
    DEFAULT_DESIGN_MODEL_ID, EntityVersionCompositionRecord, EntityVersionRecord,
    ModelCrossReferenceRecord, ModelEntityVersionRecord, UdmClient, UdmReader, encode_blob,
};
use std::time::Instant;

const PROCEDURE_TYPE_ID: i32 = 38;
const PART_PROCEDURE_ID: i32 = 100;
const PART_RULES_ID: i32 = 102;
const PART_CONDITIONS_ID: i32 = 89;
const PART_VARIABLES_ID: i32 = 105;

fn populate_synthetic_model(object_count: usize) -> UdmClient {
    let client = UdmClient::new_in_memory();
    let model_id = DEFAULT_DESIGN_MODEL_ID;
    let source_blob = encode_blob("msg('hello')", false).expect("encode source");
    let rules_blob = encode_blob("parm(in:&x);", false).expect("encode rules");
    let conditions_blob = encode_blob("", false).expect("encode conditions");
    let variables_blob = Vec::new();
    let part_specs: [(i32, &Vec<u8>); 4] = [
        (PART_PROCEDURE_ID, &source_blob),
        (PART_RULES_ID, &rules_blob),
        (PART_CONDITIONS_ID, &conditions_blob),
        (PART_VARIABLES_ID, &variables_blob),
    ];

    for i in 0..object_count {
        let entity_id = 1000 + i as i32;
        client
            .insert_model_entity_version(ModelEntityVersionRecord {
                model_id,
                entity_type_id: PROCEDURE_TYPE_ID,
                entity_id,
                entity_version_id: 1,
                name: format!("Proc{i:05}"),
            })
            .expect("insert model entity version");

        for (part_idx, (part_type, payload)) in part_specs.iter().enumerate() {
            let part_id = 100_000 + (i * 4 + part_idx) as i32;
            client
                .insert_entity_version(EntityVersionRecord {
                    entity_type_id: *part_type,
                    entity_id: part_id,
                    entity_version_id: 1,
                    data: (*payload).clone(),
                    properties: None,
                })
                .expect("insert part version");
            client
                .insert_composition(EntityVersionCompositionRecord {
                    compound_entity_type_id: PROCEDURE_TYPE_ID,
                    compound_entity_id: entity_id,
                    compound_entity_version_id: 1,
                    component_entity_type_id: *part_type,
                    component_entity_id: part_id,
                    component_entity_version_id: 1,
                })
                .expect("insert composition");
        }

        for edge in 1..=5 {
            let target_idx = (i + edge) % object_count;
            let target_id = 1000 + target_idx as i32;
            client
                .insert_cross_reference(ModelCrossReferenceRecord {
                    model_id,
                    from_entity_type_id: PROCEDURE_TYPE_ID,
                    from_entity_id: entity_id,
                    to_entity_type_id: PROCEDURE_TYPE_ID,
                    to_entity_id: target_id,
                    reference_type: 1,
                })
                .expect("insert cross reference");
        }
    }

    client
}

fn measure_read_catalog(object_count: usize) -> std::time::Duration {
    let client = populate_synthetic_model(object_count);
    let reader = UdmReader::from_client(client);
    let started = Instant::now();
    let catalog = reader.read_catalog().expect("read_catalog");
    let elapsed = started.elapsed();
    assert_eq!(catalog.objects().count(), object_count);
    elapsed
}

#[test]
fn benchmark_read_catalog_scaling_1000_vs_4000_objects() {
    let d1000 = measure_read_catalog(1_000);
    let d4000 = measure_read_catalog(4_000);
    let ratio = d4000.as_secs_f64() / d1000.as_secs_f64().max(1e-9);
    eprintln!(
        "read_catalog scaling: 1000 objects = {:?}, 4000 objects = {:?}, ratio (4x size) = {:.2}x",
        d1000, d4000, ratio
    );
    // 4x input size scales ~4x linearly vs ~16x quadratically.
    // Allow generous headroom (8.5x) for debug builds and CI jitter while failing quadratic scans.
    assert!(
        ratio < 8.5,
        "expected sub-quadratic scaling for 4x object count (1000={d1000:?}, 4000={d4000:?}, ratio={ratio:.2}x)"
    );
}

#[test]
fn compositions_preserve_insertion_order() {
    let client = UdmClient::new_in_memory();
    let ordered_parts = [
        (PART_VARIABLES_ID, 501, 1),
        (PART_RULES_ID, 502, 1),
        (PART_PROCEDURE_ID, 503, 1),
        (PART_CONDITIONS_ID, 504, 1),
    ];
    for &(part_type, part_id, part_ver) in &ordered_parts {
        client
            .insert_composition(EntityVersionCompositionRecord {
                compound_entity_type_id: PROCEDURE_TYPE_ID,
                compound_entity_id: 42,
                compound_entity_version_id: 1,
                component_entity_type_id: part_type,
                component_entity_id: part_id,
                component_entity_version_id: part_ver,
            })
            .expect("insert composition");
    }

    let comps = client
        .get_compositions(PROCEDURE_TYPE_ID, 42, 1)
        .expect("get_compositions");
    let got: Vec<(i32, i32, i32)> = comps
        .iter()
        .map(|c| {
            (
                c.component_entity_type_id,
                c.component_entity_id,
                c.component_entity_version_id,
            )
        })
        .collect();
    assert_eq!(got, ordered_parts);
}

#[test]
fn cross_references_for_model_deduplicates_repeated_edges() {
    let client = UdmClient::new_in_memory();
    let edge = ModelCrossReferenceRecord {
        model_id: DEFAULT_DESIGN_MODEL_ID,
        from_entity_type_id: PROCEDURE_TYPE_ID,
        from_entity_id: 10,
        to_entity_type_id: PROCEDURE_TYPE_ID,
        to_entity_id: 20,
        reference_type: 1,
    };
    client.insert_cross_reference(edge.clone()).unwrap();
    client.insert_cross_reference(edge.clone()).unwrap();

    let distinct = ModelCrossReferenceRecord {
        reference_type: 2,
        ..edge.clone()
    };
    client.insert_cross_reference(distinct.clone()).unwrap();

    let all = client
        .get_cross_references_for_model(DEFAULT_DESIGN_MODEL_ID)
        .expect("get_cross_references_for_model");
    assert_eq!(all.len(), 2, "repeated edge must be deduplicated: {all:?}");
    assert!(all.contains(&edge));
    assert!(all.contains(&distinct));
}

#[test]
fn object_read_metadata_refuses_duplicate_parent_rows_via_mock_kb() {
    let temp = std::env::temp_dir().join(format!(
        "gxe-dup-parent-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("clock")
            .as_nanos()
    ));
    std::fs::create_dir_all(&temp).expect("mkdir");

    let client = UdmClient::new_in_memory();
    client
        .insert_model_parent(DEFAULT_DESIGN_MODEL_ID, PROCEDURE_TYPE_ID, 5, 12, 17)
        .expect("insert parent");
    client
        .insert_model_entity_version(ModelEntityVersionRecord {
            model_id: DEFAULT_DESIGN_MODEL_ID,
            entity_type_id: 12,
            entity_id: 17,
            entity_version_id: 4,
            name: "ParentA".to_string(),
        })
        .expect("insert parent row");
    client.save_mock_kb(&temp).expect("save_mock_kb");

    // Append a second row for the same parent with a different entity_version_id.
    let mock_path = temp.join("gxe-mock-udm.json");
    let mut json: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(&mock_path).expect("read mock json"))
            .expect("parse mock json");
    json["model_entity_versions"]
        .as_array_mut()
        .expect("model_entity_versions array")
        .push(serde_json::json!({
            "model_id": DEFAULT_DESIGN_MODEL_ID,
            "entity_type_id": 12,
            "entity_id": 17,
            "entity_version_id": 5,
            "name": "ParentB"
        }));
    std::fs::write(&mock_path, serde_json::to_string(&json).expect("serialize")).expect("write");

    let loaded = UdmClient::connect_kb(&temp).expect("connect mock kb");
    let err = loaded
        .get_object_read_metadata(DEFAULT_DESIGN_MODEL_ID, PROCEDURE_TYPE_ID, 5, 1)
        .expect_err("duplicate parent rows must be refused");
    assert!(err.contains("expected one"), "unexpected error: {err}");

    let _ = std::fs::remove_dir_all(&temp);
}
