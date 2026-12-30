use super::*;

#[test]
fn a_write_drops_the_entity_version_coverage() {
    let client = UdmClient::new_in_memory();
    client
        .bulk
        .write()
        .expect("bulk")
        .entity_versions
        .insert((7, 8, 9));
    assert!(client.entity_version_is_covered(7, 8, 9));
    client
        .insert_entity_version(EntityVersionRecord {
            entity_type_id: 1,
            entity_id: 1,
            entity_version_id: 1,
            data: Vec::new(),
            properties: None,
        })
        .expect("insert");
    assert!(!client.entity_version_is_covered(7, 8, 9));
}

#[test]
fn a_write_drops_the_composition_coverage() {
    let client = UdmClient::new_in_memory();
    client
        .bulk
        .write()
        .expect("bulk")
        .compositions
        .insert((7, 8, 9));
    assert!(client.composition_is_covered(7, 8, 9));
    client
        .insert_composition(EntityVersionCompositionRecord {
            compound_entity_type_id: 1,
            compound_entity_id: 1,
            compound_entity_version_id: 1,
            component_entity_type_id: 2,
            component_entity_id: 2,
            component_entity_version_id: 2,
        })
        .expect("insert");
    assert!(!client.composition_is_covered(7, 8, 9));
}

/// A connection that cannot answer: any query fails, so an `Ok` answer proves the lookup stayed
/// in memory. The query fails in the hook: `sqlcmd` keeps retrying an instance that does not
/// exist until its 60 second login timeout, and that wait proves nothing about the lookup.
fn unreachable_live_client() -> UdmClient {
    use crate::udm::connection::AuthMode;
    UdmClient::from_connection_info(KbConnectionInfo {
        server_instance: "(LocalDB)\\GxEngineNoSuchInstance".to_string(),
        db_name: "gx_engine_no_such_database".to_string(),
        auth_mode: AuthMode::Integrated,
        create_db_in_kb_folder: None,
        directory: None,
        data_file: None,
        log_file: None,
        host_name: None,
        detach_on_close: None,
    })
    .with_live_sql_hook(|_sql| Err("the database cannot answer".to_string()))
}

#[test]
fn a_covered_key_answers_a_missing_part_with_no_row_and_no_query() {
    let client = unreachable_live_client();
    client
        .bulk
        .write()
        .expect("bulk")
        .entity_versions
        .insert((47, 3, 9));
    assert_eq!(client.get_entity_version(47, 3, 9).expect("no query"), None);
}

#[test]
fn an_uncovered_key_still_queries_on_a_miss() {
    // Mutation check for the coverage test: an uncovered miss must reach the database, which
    // fails on this connection. A broken shortcut would answer Ok(None) here.
    let client = unreachable_live_client();
    assert!(client.get_entity_version(47, 3, 9).is_err());
}

#[test]
fn a_rollback_drops_the_entity_version_coverage_of_a_prefetch_inside_the_transaction() {
    // Rollback restores the whole snapshot taken at begin, so a row a prefetch loaded inside the
    // transaction is gone from memory afterwards. Its key must not stay covered, or a lookup
    // would answer "absent" for a row that exists in the database.
    let client = unreachable_live_client();
    client.begin_transaction().expect("begin");
    client
        .storage
        .write()
        .expect("storage")
        .insert_entity_version_record(EntityVersionRecord {
            entity_type_id: 47,
            entity_id: 3,
            entity_version_id: 1,
            data: vec![1],
            properties: None,
        });
    client
        .bulk
        .write()
        .expect("bulk")
        .entity_versions
        .insert((47, 3, 1));
    client.rollback_transaction().expect("rollback");

    assert!(client.get_entity_version(47, 3, 1).is_err());
}

#[test]
fn a_rollback_drops_the_composition_coverage_of_a_prefetch_inside_the_transaction() {
    let client = unreachable_live_client();
    client.begin_transaction().expect("begin");
    client
        .storage
        .write()
        .expect("storage")
        .insert_composition_record(EntityVersionCompositionRecord {
            compound_entity_type_id: 47,
            compound_entity_id: 3,
            compound_entity_version_id: 1,
            component_entity_type_id: 2,
            component_entity_id: 2,
            component_entity_version_id: 2,
        });
    client
        .bulk
        .write()
        .expect("bulk")
        .compositions
        .insert((47, 3, 1));
    client.rollback_transaction().expect("rollback");

    assert!(client.get_compositions(47, 3, 1).is_err());
}

#[test]
fn the_model_part_read_takes_served_types_only() {
    let sql = UdmClient::model_parts_sql(2, &[38, 81, 201], 1, false);
    assert!(sql.contains("m.ModelId = 2"), "{sql}");
    assert!(sql.contains("AND e.EntityTypeId IN (38, 81, 201)"), "{sql}");
    assert!(
        sql.ends_with(&format!("e.EntityId % {PART_READ_SHARDS} = 1")),
        "{sql}"
    );
    // A Knowledge Base serving no type reads no part.
    assert!(UdmClient::model_parts_sql(2, &[], 0, false).contains("AND 1 = 0"));
}

#[test]
fn the_model_part_read_differs_between_transports_only_in_its_payload_columns() {
    // The statement sqlcmd receives is the one it received before the TDS transport existed.
    let hex = UdmClient::model_parts_sql(2, &[38], 1, false);
    assert!(
        hex.starts_with("SET NOCOUNT ON; SELECT e.EntityTypeId, e.EntityId, e.EntityVersionId, ISNULL(DATALENGTH(e.EntityVersionData), 0), CONVERT(VARCHAR(MAX), e.EntityVersionData, 2), ISNULL(DATALENGTH(e.EntityVersionProperties), 0), CONVERT(VARCHAR(MAX), CAST(e.EntityVersionProperties AS VARBINARY(MAX)), 2) FROM EntityVersion e WHERE (EXISTS "),
        "{hex}"
    );
    // The binary form selects the same rows; only the two payloads lose their hex conversion.
    let binary = UdmClient::model_parts_sql(2, &[38], 1, true);
    assert!(
        binary.starts_with("SET NOCOUNT ON; SELECT e.EntityTypeId, e.EntityId, e.EntityVersionId, ISNULL(DATALENGTH(e.EntityVersionData), 0), e.EntityVersionData, ISNULL(DATALENGTH(e.EntityVersionProperties), 0), CAST(e.EntityVersionProperties AS VARBINARY(MAX)) FROM EntityVersion e WHERE (EXISTS "),
        "{binary}"
    );
    let from = |sql: &str| sql[sql.find(" FROM EntityVersion e ").unwrap()..].to_string();
    assert_eq!(from(&hex), from(&binary));
}

#[test]
fn only_served_part_keys_are_covered_by_the_model_read() {
    let keys = [(38, 1, 1), (130, 5, 1), (81, 2, 3)];
    assert_eq!(
        UdmClient::served_keys(keys.iter().copied(), &[38, 81]),
        vec![(38, 1, 1), (81, 2, 3)]
    );
}

#[test]
fn in_memory_prefetch_cross_references_is_a_noop() {
    let client = UdmClient::new_in_memory();
    client
        .insert_cross_reference(ModelCrossReferenceRecord {
            model_id: 1,
            from_entity_type_id: 38,
            from_entity_id: 10,
            to_entity_type_id: 38,
            to_entity_id: 20,
            reference_type: 1,
        })
        .expect("insert");
    let before = client
        .storage
        .read()
        .expect("storage")
        .model_cross_references
        .clone();
    client
        .prefetch_cross_references_for_entities(1, &[(38, 10), (38, 99)])
        .expect("in-memory prefetch");
    let after = client
        .storage
        .read()
        .expect("storage")
        .model_cross_references
        .clone();
    assert_eq!(before.len(), after.len());
    assert!(!client.cross_reference_entity_is_covered(1, 38, 10));
    assert!(!client.cross_reference_entity_is_covered(1, 38, 99));
}

#[test]
fn prefetch_cross_references_chunks_at_500_keys_and_skips_covered_entities() {
    let captured: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let captured_hook = Arc::clone(&captured);
    let client = unreachable_live_client().with_live_sql_hook(move |sql| {
        captured_hook.lock().expect("lock").push(sql.to_string());
        Ok(String::new())
    });

    // 1,205 distinct keys plus duplicates -> 3 chunks of 500, 500, and 205.
    let mut keys: Vec<(i32, i32)> = (1..=1205).map(|id| (38, id)).collect();
    keys.push((38, 1));
    keys.push((38, 500));

    client
        .prefetch_cross_references_for_entities(2, &keys)
        .expect("chunked prefetch");

    {
        let queries = captured.lock().expect("lock");
        assert_eq!(queries.len(), 3, "expected 3 chunks of <= 500 keys");
        for (idx, expected_count) in [(0, 500usize), (1, 500usize), (2, 205usize)] {
            let sql = &queries[idx];
            assert!(
                sql.contains("FROM ModelCrossReference xr JOIN (VALUES "),
                "chunk {idx} should use scoped VALUES join: {sql}"
            );
            assert!(sql.contains("WHERE xr.ModelId = 2"), "{sql}");
            let tuple_count = sql.matches("(38, ").count();
            assert_eq!(
                tuple_count, expected_count,
                "chunk {idx} tuple count mismatch"
            );
        }
    }

    // Re-requesting already-covered keys issues zero SQL queries.
    client
        .prefetch_cross_references_for_entities(2, &[(38, 1), (38, 500), (38, 1205)])
        .expect("covered prefetch");
    assert_eq!(captured.lock().expect("lock").len(), 3);

    // Requesting a mix of covered and uncovered keys queries only the uncovered ones.
    client
        .prefetch_cross_references_for_entities(2, &[(38, 1), (38, 2000), (38, 2001)])
        .expect("partial prefetch");
    {
        let queries = captured.lock().expect("lock");
        assert_eq!(queries.len(), 4);
        assert!(queries[3].contains("VALUES (38, 2000), (38, 2001)"));
        assert!(!queries[3].contains("(38, 1)"));
    }
}

#[test]
fn cross_reference_writes_delete_and_rollback_clear_cross_reference_coverage() {
    let seed_coverage = |client: &UdmClient| {
        let mut bulk = client.bulk.write().expect("bulk");
        bulk.cross_reference_models.insert(1);
        bulk.cross_reference_entities.insert((1, 38, 100));
    };

    // 1. insert_cross_reference
    let client = UdmClient::new_in_memory();
    seed_coverage(&client);
    assert!(client.cross_reference_model_is_covered(1));
    assert!(client.cross_reference_entity_is_covered(1, 38, 100));
    client
        .insert_cross_reference(ModelCrossReferenceRecord {
            model_id: 1,
            from_entity_type_id: 38,
            from_entity_id: 100,
            to_entity_type_id: 38,
            to_entity_id: 200,
            reference_type: 1,
        })
        .expect("insert_cross_reference");
    assert!(!client.cross_reference_model_is_covered(1));
    assert!(!client.cross_reference_entity_is_covered(1, 38, 100));

    // 2. clear_cross_references
    seed_coverage(&client);
    client
        .clear_cross_references(1, 38, 100)
        .expect("clear_cross_references");
    assert!(!client.cross_reference_model_is_covered(1));
    assert!(!client.cross_reference_entity_is_covered(1, 38, 100));

    // 3. delete_object
    seed_coverage(&client);
    client.delete_object(1, 38, 100).expect("delete_object");
    assert!(!client.cross_reference_model_is_covered(1));
    assert!(!client.cross_reference_entity_is_covered(1, 38, 100));

    // 4. rollback_transaction
    client.begin_transaction().expect("begin");
    seed_coverage(&client);
    client.rollback_transaction().expect("rollback");
    assert!(!client.cross_reference_model_is_covered(1));
    assert!(!client.cross_reference_entity_is_covered(1, 38, 100));
}

#[test]
fn failed_cross_reference_queries_stay_fail_closed_and_do_not_mark_coverage() {
    let client = unreachable_live_client()
        .with_live_sql_hook(|_sql| Err("simulated sqlcmd failure".to_string()));

    let err = client
        .prefetch_cross_references_for_entities(1, &[(38, 100)])
        .unwrap_err();
    assert!(err.contains("simulated sqlcmd failure"), "{err}");
    assert!(!client.cross_reference_entity_is_covered(1, 38, 100));

    let err = client.get_cross_references_for_model(1).unwrap_err();
    assert!(err.contains("simulated sqlcmd failure"), "{err}");
    assert!(!client.cross_reference_model_is_covered(1));
}

#[test]
fn get_cross_references_for_model_merges_20000_rows_linearly_and_caches_model_coverage() {
    // Build 20,000 distinct rows plus 1,000 duplicates in tab-separated sqlcmd format.
    let mut raw = String::with_capacity(21_000 * 24);
    for id in 0..20_000_i32 {
        use std::fmt::Write;
        writeln!(raw, "38\t{}\t38\t{}\t1", id / 10 + 1, id + 100_000).unwrap();
    }
    for id in 0..1_000_i32 {
        use std::fmt::Write;
        writeln!(raw, "38\t{}\t38\t{}\t1", id / 10 + 1, id + 100_000).unwrap();
    }

    let query_count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let query_count_hook = Arc::clone(&query_count);
    let raw_arc = Arc::new(raw);
    let client = unreachable_live_client().with_live_sql_hook(move |_sql| {
        query_count_hook.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        Ok((*raw_arc).clone())
    });

    let start = std::time::Instant::now();
    let first = client
        .get_cross_references_for_model(1)
        .expect("first full-model load");
    let elapsed = start.elapsed();

    assert_eq!(first.len(), 20_000);
    assert_eq!(query_count.load(std::sync::atomic::Ordering::SeqCst), 1);
    assert!(
        elapsed < std::time::Duration::from_secs(5),
        "expected O(R) merge for 20,000 rows, took {elapsed:?}"
    );
    assert!(client.cross_reference_model_is_covered(1));

    // Repeated full-model call and scoped prefetch both issue zero live SQL queries.
    let second = client
        .get_cross_references_for_model(1)
        .expect("cached full-model load");
    assert_eq!(second.len(), 20_000);
    client
        .prefetch_cross_references_for_entities(1, &[(38, 1), (38, 999999)])
        .expect("scoped prefetch skipped when model is covered");
    assert_eq!(query_count.load(std::sync::atomic::Ordering::SeqCst), 1);
}

#[test]
fn in_memory_get_entity_version_properties_batch_reads_cached_entries_with_zero_sql() {
    let client = UdmClient::new_in_memory();
    client
        .insert_entity_version(EntityVersionRecord {
            entity_type_id: 47,
            entity_id: 1,
            entity_version_id: 1,
            data: vec![1, 2, 3],
            properties: Some("<Properties/>".into()),
        })
        .expect("insert 1");
    client
        .insert_entity_version(EntityVersionRecord {
            entity_type_id: 47,
            entity_id: 2,
            entity_version_id: 1,
            data: vec![4, 5, 6],
            properties: None,
        })
        .expect("insert 2");

    let map = client
        .get_entity_version_properties_batch(&[(47, 1, 1), (47, 2, 1), (47, 99, 1), (47, 1, 1)])
        .expect("batch read");
    assert_eq!(map.len(), 2);
    assert_eq!(
        map.get(&(47, 1, 1)),
        Some(&Some("<Properties/>".to_string()))
    );
    assert_eq!(map.get(&(47, 2, 1)), Some(&None));
    assert_eq!(map.get(&(47, 99, 1)), None);
    assert!(
        client
            .get_entity_version_properties_batch(&[])
            .expect("empty")
            .is_empty()
    );
}

#[test]
fn live_get_entity_version_properties_batch_chunks_at_500_omits_data_and_preserves_cache_integrity()
{
    let captured: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let captured_hook = Arc::clone(&captured);
    let client = unreachable_live_client().with_live_sql_hook(move |sql| {
        captured_hook.lock().expect("lock").push(sql.to_string());
        if sql.contains("SELECT 'PRESENT'") {
            // Single-row full EntityVersion read (after batch read) must still reach SQL for full data.
            return Ok("PRESENT\t3\t414243\t13\t3C50726F706572746965732F3E\r\n".to_string());
        }
        // Return one properties-only row for each tuple in VALUES (47, id, 1).
        let values_start = sql.find("VALUES ").expect("VALUES clause");
        let rest = &sql[values_start + "VALUES ".len()..];
        let values_end = rest.find(") AS k").expect("AS k");
        let mut out = String::new();
        for tuple in rest[..values_end].split("), (") {
            let clean = tuple.trim_matches(|c| c == '(' || c == ')' || c == ' ');
            let parts: Vec<&str> = clean.split(',').map(str::trim).collect();
            let id: i32 = parts[1].parse().expect("id");
            if id == 600 {
                out.push_str(&format!("47\t{id}\t1\t0\tNULL\r\n"));
            } else {
                out.push_str(&format!("47\t{id}\t1\t13\t3C50726F706572746965732F3E\r\n"));
            }
        }
        Ok(out)
    });

    // Seed one cached key and one bulk-covered absent key so neither is queried live.
    client
        .storage
        .write()
        .expect("storage")
        .insert_entity_version_record(EntityVersionRecord {
            entity_type_id: 47,
            entity_id: 1,
            entity_version_id: 1,
            data: vec![9, 9],
            properties: Some("<Properties><Cached/></Properties>".into()),
        });
    client
        .bulk
        .write()
        .expect("bulk")
        .entity_versions
        .insert((47, 999, 1));

    // 600 uncached keys (2..=601 -> wait: 2..=600 is 599 + 601 = 600) plus cached (1), covered (999), and duplicates.
    let mut keys: Vec<(i32, i32, i32)> = (1..=601).map(|id| (47, id, 1)).collect();
    keys.push((47, 999, 1));
    keys.push((47, 2, 1));
    keys.push((47, 502, 1));

    let map = client
        .get_entity_version_properties_batch(&keys)
        .expect("batch read");
    assert_eq!(map.len(), 601);
    assert_eq!(
        map.get(&(47, 1, 1)),
        Some(&Some("<Properties><Cached/></Properties>".to_string()))
    );
    assert_eq!(
        map.get(&(47, 2, 1)),
        Some(&Some("<Properties/>".to_string()))
    );
    assert_eq!(map.get(&(47, 600, 1)), Some(&None));
    assert_eq!(map.get(&(47, 999, 1)), None);

    {
        let queries = captured.lock().expect("lock");
        assert_eq!(queries.len(), 2, "600 uncached keys should take 2 chunks");
        for (idx, expected_tuples) in [(0, 500usize), (1, 100usize)] {
            let sql = &queries[idx];
            assert!(!sql.contains("EntityVersionData"), "chunk {idx}: {sql}");
            assert!(
                sql.contains("EntityVersionProperties"),
                "chunk {idx}: {sql}"
            );
            assert!(sql.contains("FROM EntityVersion e JOIN (VALUES "), "{sql}");
            assert_eq!(sql.matches("(47, ").count(), expected_tuples);
            assert!(
                !sql.contains("(47, 1, 1)"),
                "cached key must not be queried"
            );
            assert!(
                !sql.contains("(47, 999, 1)"),
                "covered key must not be queried"
            );
        }
    }

    // Batch properties read must NOT populate storage.entity_versions or bulk.entity_versions with partial data.
    assert!(
        !client
            .storage
            .read()
            .expect("storage")
            .entity_versions
            .contains_key(&(47, 2, 1))
    );
    assert!(!client.entity_version_is_covered(47, 2, 1));

    // A subsequent get_entity_version must still query live and retrieve the full EntityVersionData.
    let full = client
        .get_entity_version(47, 2, 1)
        .expect("full read")
        .expect("present");
    assert_eq!(full.data, b"ABC".to_vec());
    assert_eq!(full.properties.as_deref(), Some("<Properties/>"));
    assert_eq!(captured.lock().expect("lock").len(), 3);
}

#[test]
fn live_get_entity_version_properties_batch_refuses_duplicate_rows() {
    let client = unreachable_live_client()
        .with_live_sql_hook(|_sql| Ok("47\t5\t1\t0\tNULL\r\n47\t5\t1\t0\tNULL\r\n".to_string()));
    let err = client
        .get_entity_version_properties_batch(&[(47, 5, 1)])
        .unwrap_err();
    assert!(err.contains("matched more than one row"), "{err}");
}
