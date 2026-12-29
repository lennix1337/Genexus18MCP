//! Synthetic benchmark for catalog type resolution scaling across:
//! - `derive_tables_partial`
//! - `specify_phase` (measured via `rebuild_all` with `skip_compile(true)`)
//! - `project_from_catalog`
//!
//! Constructs synthetic catalogs at N = 500, 1,500, and 4,096 objects with
//! Transactions, chained `BasedOn` Domains of depth 4 to 8, Attributes based
//! on those domain chains, and Procedures with `BasedOn` variables and return types.
//!
//! ```text
//! cargo bench --manifest-path src/gx-engine/Cargo.toml --bench type_resolver -- [iterations]
//! ```

use gx_engine::{
    catalog::{
        Catalog, Edit, KbObject, ObjectId, ObjectKind, Reference, ReferenceKind, SourcePart,
    },
    kb::project_from_catalog,
    model::DataType,
    rebuild::{RebuildOptions, rebuild_all},
    table::derive_tables_partial,
    transaction::{TransactionAttributeRef, TransactionLevel, TransactionStructure},
};
use serde_json::json;
use std::{env, fs, hint::black_box, path::PathBuf, process::ExitCode, time::Instant};

struct SyntheticCatalog {
    size: usize,
    catalog: Catalog,
    entry_procedure: ObjectId,
    domains: usize,
    attributes: usize,
    transactions: usize,
    procedures: usize,
}

fn build_synthetic_catalog(target_objects: usize, based_on_proc_vars: bool) -> SyntheticCatalog {
    assert!((100..=4096).contains(&target_objects));

    let mut objects: Vec<KbObject> = Vec::with_capacity(target_objects);
    let mut domain_leaves: Vec<(ObjectId, String)> = Vec::new();
    let mut attributes: Vec<(ObjectId, String)> = Vec::new();

    // 1. ~20% of catalog: chained BasedOn domains of depth 4..=8 (5..=9 nodes per chain).
    let domain_budget = target_objects / 5;
    let mut domain_idx = 0usize;
    let mut chain_idx = 0usize;
    while domain_idx < domain_budget {
        let depth = 4 + (chain_idx % 5); // depths 4, 5, 6, 7, 8
        let chain_len = depth + 1;
        if domain_idx + chain_len > domain_budget {
            break;
        }
        let mut prev_id: Option<ObjectId> = None;
        let mut prev_name: Option<String> = None;
        for step in 0..chain_len {
            let id = ObjectId::new(format!("dom-{chain_idx}-{step}")).unwrap();
            let name = format!("Dom_{chain_idx}_{step}");
            let mut obj = KbObject::new(id.clone(), name.clone(), ObjectKind::Domain);
            if let (Some(pid), Some(pname)) = (&prev_id, &prev_name) {
                obj.references.push(Reference {
                    kind: ReferenceKind::BasedOn,
                    target: pid.clone(),
                });
                obj.source_parts.push(SourcePart {
                    name: "TYPE".into(),
                    source: format!(r#"{{"based_on":"{pname}"}}"#),
                });
            } else {
                let dt = match chain_idx % 3 {
                    0 => DataType::Numeric {
                        precision: 10,
                        scale: 2,
                    },
                    1 => DataType::Varchar { length: 60 },
                    _ => DataType::Character { length: 12 },
                };
                obj.source_parts.push(SourcePart {
                    name: "TYPE".into(),
                    source: serde_json::to_string(&dt).unwrap(),
                });
            }
            objects.push(obj);
            prev_id = Some(id);
            prev_name = Some(name);
            domain_idx += 1;
        }
        if let (Some(leaf_id), Some(leaf_name)) = (prev_id, prev_name) {
            domain_leaves.push((leaf_id, leaf_name));
        }
        chain_idx += 1;
    }

    // 2. ~35% of catalog: Attributes based on leaf domains of the depth 4..8 chains.
    let attr_count = (target_objects * 35) / 100;
    for i in 0..attr_count {
        let (leaf_id, leaf_name) = &domain_leaves[i % domain_leaves.len()];
        let id = ObjectId::new(format!("att-{i}")).unwrap();
        let name = format!("Attr_{i}");
        let mut obj = KbObject::new(id.clone(), name.clone(), ObjectKind::Attribute);
        obj.references.push(Reference {
            kind: ReferenceKind::BasedOn,
            target: leaf_id.clone(),
        });
        obj.source_parts.push(SourcePart {
            name: "TYPE".into(),
            source: format!(r#"{{"based_on":"{leaf_name}"}}"#),
        });
        objects.push(obj);
        attributes.push((id, name));
    }

    // 3. ~25% of catalog: Transactions referencing catalog Attributes (without inline data_type).
    let txn_count = (target_objects * 25) / 100;
    for t in 0..txn_count {
        let id = ObjectId::new(format!("trn-{t}")).unwrap();
        let name = format!("Txn_{t}");
        let mut obj = KbObject::new(id, name.clone(), ObjectKind::Transaction);
        let pk_idx = t % attributes.len();
        let mut level_attrs = Vec::with_capacity(5);
        level_attrs.push(TransactionAttributeRef {
            name: attributes[pk_idx].1.clone(),
            is_key: true,
            data_type: None,
            formula: None,
            is_nullable: false,
            is_foreign_key: false,
        });
        for offset in 1..5 {
            let a_idx = (pk_idx + offset * 7) % attributes.len();
            if a_idx == pk_idx {
                continue;
            }
            level_attrs.push(TransactionAttributeRef {
                name: attributes[a_idx].1.clone(),
                is_key: false,
                data_type: None,
                formula: None,
                is_nullable: true,
                is_foreign_key: false,
            });
        }
        let structure = TransactionStructure {
            root: TransactionLevel {
                name,
                description: None,
                attributes: level_attrs,
                levels: Vec::new(),
            },
            is_business_component: false,
            rules: Vec::new(),
            key_references: Vec::new(),
        };
        obj.source_parts.push(SourcePart {
            name: "STRUCTURE".into(),
            source: serde_json::to_string(&structure).unwrap(),
        });
        objects.push(obj);
    }

    // 4. Remaining objects: Procedures with BasedOn variables and return types.
    //    Chain up to 160 procedures from Proc_0 so project_from_catalog exercises
    //    many BasedOn variable and return-type resolutions while staying well under
    //    the 1,152 reachable-object limit.
    let proc_count = target_objects - objects.len();
    let chain_limit = proc_count.min(30);
    let vars_per_proc = 8usize;
    let attr_pool = attributes.len().min(120);
    for p in 0..proc_count {
        let id = ObjectId::new(format!("prc-{p}")).unwrap();
        let name = format!("Proc_{p}");
        let mut obj = KbObject::new(id, name, ObjectKind::Procedure);
        let mut vars_map = serde_json::Map::new();
        let mut ref_targets = Vec::new();
        if based_on_proc_vars {
            for v in 0..vars_per_proc {
                let a_idx = (p * vars_per_proc + v) % attr_pool;
                let (ref_id, ref_name) = &attributes[a_idx];
                vars_map.insert(format!("V{v}"), json!({ "based_on": ref_name }));
                if !ref_targets.contains(ref_id) {
                    ref_targets.push(ref_id.clone());
                }
            }
            let (ret_id, _) = &domain_leaves[p % domain_leaves.len().min(40)];
            if !ref_targets.contains(ret_id) {
                ref_targets.push(ret_id.clone());
            }
            for target in ref_targets {
                obj.references.push(Reference {
                    kind: ReferenceKind::BasedOn,
                    target,
                });
            }
        } else {
            vars_map.insert(
                "V0".into(),
                json!({ "kind": "numeric", "precision": 10, "scale": 2 }),
            );
        }
        let mut source = String::from("msg('ok', status)\n");
        if based_on_proc_vars && p + 1 < chain_limit {
            let next_id = ObjectId::new(format!("prc-{}", p + 1)).unwrap();
            obj.references.push(Reference {
                kind: ReferenceKind::Calls,
                target: next_id,
            });
            source.push_str(&format!("Proc_{}()\n", p + 1));
        }
        obj.source_parts.push(SourcePart {
            name: "SOURCE".into(),
            source,
        });
        obj.source_parts.push(SourcePart {
            name: "VARIABLES".into(),
            source: serde_json::Value::Object(vars_map).to_string(),
        });
        if based_on_proc_vars {
            let (_, ret_name) = &domain_leaves[p % domain_leaves.len().min(40)];
            obj.source_parts.push(SourcePart {
                name: "SIGNATURE".into(),
                source: json!({
                    "params": [],
                    "return_type": { "based_on": ret_name }
                })
                .to_string(),
            });
        }
        objects.push(obj);
    }

    assert_eq!(objects.len(), target_objects);
    let edits: Vec<Edit> = objects.into_iter().map(Edit::Upsert).collect();
    let mut catalog = Catalog::empty();
    catalog.apply(0, &edits).expect("synthetic catalog valid");

    SyntheticCatalog {
        size: target_objects,
        catalog,
        entry_procedure: ObjectId::new("prc-0").unwrap(),
        domains: domain_idx,
        attributes: attr_count,
        transactions: txn_count,
        procedures: proc_count,
    }
}

fn median(sorted: &[f64]) -> f64 {
    let n = sorted.len();
    if n == 0 {
        0.0
    } else if n % 2 == 1 {
        sorted[n / 2]
    } else {
        (sorted[n / 2 - 1] + sorted[n / 2]) / 2.0
    }
}

fn round2(ms: f64) -> f64 {
    (ms * 100.0).round() / 100.0
}

fn measure<F: FnMut()>(iterations: usize, mut f: F) -> (f64, f64, f64) {
    // 1 warmup iteration
    f();
    let mut samples = Vec::with_capacity(iterations);
    for _ in 0..iterations {
        let start = Instant::now();
        f();
        samples.push(start.elapsed().as_secs_f64() * 1000.0);
    }
    samples.sort_by(|a, b| a.total_cmp(b));
    (
        round2(median(&samples)),
        round2(samples.first().copied().unwrap_or_default()),
        round2(samples.last().copied().unwrap_or_default()),
    )
}

fn main() -> ExitCode {
    let iterations: usize = env::args()
        .skip(1)
        .find_map(|arg| arg.parse::<usize>().ok())
        .unwrap_or(20)
        .max(1);

    let root: PathBuf =
        env::temp_dir().join(format!("gx_type_resolver_bench_{}", std::process::id()));
    let _ = fs::remove_dir_all(&root);

    let sizes = [500usize, 1_500, 4_096];
    let mut results = Vec::new();

    for &size in &sizes {
        let synth = build_synthetic_catalog(size, true);
        let rebuild_synth = build_synthetic_catalog(size, false);

        let (derive_median, derive_min, derive_max) = measure(iterations, || {
            let (tables, failures) = derive_tables_partial(&synth.catalog);
            assert!(failures.is_empty(), "derive failures: {failures:?}");
            black_box(tables.len());
        });

        let (project_median, project_min, project_max) = measure(iterations, || {
            let project = project_from_catalog(&synth.catalog, &synth.entry_procedure, None)
                .expect("project_from_catalog");
            black_box(project.procedures.len());
        });

        let options = RebuildOptions::new("net8.0")
            .with_clean(false)
            .with_skip_compile(true);
        let mut spec_samples_ms = Vec::with_capacity(iterations);
        // Warmup rebuild
        {
            let dir = root.join(format!("n{size}_warmup"));
            let report =
                rebuild_all(&rebuild_synth.catalog, &dir, &options).expect("rebuild warmup");
            assert!(
                report.errors.is_empty(),
                "rebuild errors: {:?}",
                report.errors
            );
            let _ = fs::remove_dir_all(&dir);
        }
        let mut rebuild_wall_samples = Vec::with_capacity(iterations);
        for iter in 0..iterations {
            let dir = root.join(format!("n{size}_iter{iter}"));
            let start = Instant::now();
            let report = rebuild_all(&rebuild_synth.catalog, &dir, &options).expect("rebuild");
            let wall_ms = start.elapsed().as_secs_f64() * 1000.0;
            assert!(
                report.errors.is_empty(),
                "rebuild errors: {:?}",
                report.errors
            );
            rebuild_wall_samples.push(wall_ms);
            spec_samples_ms.push(report.spec_ms as f64);
            let _ = fs::remove_dir_all(&dir);
        }
        rebuild_wall_samples.sort_by(|a, b| a.total_cmp(b));
        spec_samples_ms.sort_by(|a, b| a.total_cmp(b));

        results.push(json!({
            "objects": synth.size,
            "breakdown": {
                "domains": synth.domains,
                "attributes": synth.attributes,
                "transactions": synth.transactions,
                "procedures": synth.procedures,
            },
            "iterations": iterations,
            "derive_tables_partial_ms": {
                "median": derive_median,
                "min": derive_min,
                "max": derive_max,
            },
            "project_from_catalog_ms": {
                "median": project_median,
                "min": project_min,
                "max": project_max,
            },
            "specify_phase_ms": {
                "median": round2(median(&spec_samples_ms)),
                "min": round2(spec_samples_ms.first().copied().unwrap_or_default()),
                "max": round2(spec_samples_ms.last().copied().unwrap_or_default()),
            },
            "rebuild_all_wall_ms": {
                "median": round2(median(&rebuild_wall_samples)),
                "min": round2(rebuild_wall_samples.first().copied().unwrap_or_default()),
                "max": round2(rebuild_wall_samples.last().copied().unwrap_or_default()),
            },
        }));
    }

    let _ = fs::remove_dir_all(&root);
    println!(
        "{}",
        serde_json::to_string_pretty(&json!({ "bench": "type_resolver", "results": results }))
            .unwrap()
    );
    ExitCode::SUCCESS
}
