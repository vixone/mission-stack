mod common;

use common::Env;
use rusqlite::Connection;
use serde_json::{json, Value};
use std::fs;

fn setup() -> (Env, String) {
    let e = Env::new();
    let id = e.epic("Archive orchid evidence");
    e.ok(&["knowledge", "init"]);
    e.ok(&[
        "knowledge",
        "associate",
        "--project",
        "alpha",
        "--mission",
        &id,
    ]);
    (e, id)
}

fn archive(e: &Env, query: &str) -> Value {
    e.json(&[
        "memory",
        "lookup",
        "--mode",
        "archive",
        "--query",
        query,
        "--project",
        "alpha",
        "--no-model",
        "--json",
    ])
}

fn publish(e: &Env) -> Value {
    let wire = e.json(&["memory", "reconcile", "--no-model", "--json"]);
    assert_eq!(wire["contract_version"], "memory-v2");
    assert_eq!(wire["outcome"], "ok");
    let status = &wire["status"];
    assert_eq!(status["verified"], true);
    assert_eq!(status["pending"], 0);
    assert_eq!(
        status["checked"],
        e.json(&["knowledge", "export", "--json"])["generation"]
    );
    status.clone()
}

#[test]
fn reconcile_seals_fts_after_deletion_shifts_mission_rows() {
    let (e, _) = setup();
    for _ in 0..2 {
        let id = e.epic("extra");
        e.ok(&[
            "knowledge",
            "associate",
            "--project",
            "alpha",
            "--mission",
            &id,
        ]);
    }
    for key in ["alpha", "beta", "gamma"] {
        e.ok(&["remember", &format!("old {key}"), "--key", key]);
    }
    publish(&e);
    e.ok(&["forget", "alpha"]);
    e.ok(&["remember", "new berries", "--key", "beta"]);
    let status = publish(&e);
    assert_eq!(status["lesson_vectors"]["pending"], 2);
    assert_eq!(
        e.json(&["memory", "status", "--verify", "--json"])["status"],
        status
    );
    assert_eq!(archive(&e, "orchid")["outcome"], "ok");
}

#[test]
fn missing_store_never_created_or_migrated() {
    let e = Env::new();
    let result = e.run(&["memory", "rebuild", "--json"]);
    assert_ne!(result.code, 0);
    assert_eq!(
        serde_json::from_str::<Value>(&result.stdout).unwrap()["outcome"],
        "unavailable"
    );
    assert!(!e.db.exists());
    e.epic("v1");
    assert_ne!(e.run(&["memory", "reconcile", "--json"]).code, 0);
    assert_eq!(
        e.scalar("select value from meta where key='schema_version'"),
        "1"
    );
}

#[test]
fn archive_prioritizes_a_named_child_even_below_the_text_threshold() {
    let (e, parent) = setup();
    let child = e.child(&parent, "[decision] Orchard hours");
    let prose = "approval window duration observation owner policy rollout gate";
    e.ok(&["note", &parent, &format!("{child} {prose}")]);
    let query = format!("{prose} ({child})");
    assert_eq!(archive(&e, &query)["hits"][0]["id"], child);
    publish(&e);
    for q in [query, format!("issue:{child} {prose}")] {
        let result = archive(&e, &q);
        assert_eq!(result["hits"][0]["id"], child);
        assert_eq!(result["hits"][1]["id"], parent);
        let scoped = e.json(&[
            "memory", "lookup", "--mode", "archive", "--query", &q, "--json",
        ]);
        assert_eq!(scoped["hits"], json!([]));
    }
}

#[test]
fn archive_ranks_focused_matches_above_scattered_note_terms() {
    let (e, parent) = setup();
    let orchid = e.child(&parent, "Orchid rollout approval");
    let tulip = e.child(&parent, "Tulip rollout approval");
    // Model a shared workflow. Without background tickets, "window" is
    // the only rare word and the epic is its only match.
    for topic in ["rose", "lily", "iris", "poppy", "daisy"] {
        e.child(&parent, &format!("{topic} rollout approval window"));
    }
    let filler = "unrelated material ".repeat(1000);
    e.ok(&[
        "note",
        &parent,
        &format!("orchid tulip {filler} rollout approval window"),
    ]);
    publish(&e);
    for (topic, expected) in [("orchid", orchid), ("tulip", tulip)] {
        let result = archive(&e, &format!("{topic} rollout approval window"));
        assert_eq!(result["hits"][0]["id"], expected);
    }
}

#[test]
fn archive_hits_bound_long_issue_text() {
    let (e, id) = setup();
    let notes = "orchid ledger entry ".repeat(10_000);
    let description = "é".repeat(3_000);
    e.ok(&[
        "update",
        &id,
        "--notes",
        &notes,
        "--description",
        &description,
    ]);
    publish(&e);
    let hit = archive(&e, &id)["hits"][0].clone();
    let source = format!("issue:{id}");
    for text in [&hit["metadata"]["notes"], &hit["claim"]] {
        let text = text.as_str().unwrap();
        assert!(
            text.len() < 2_100,
            "unbounded hit text: {} bytes",
            text.len()
        );
        assert!(text.ends_with(&format!("truncated; full text in {source}]")));
    }
    assert_eq!(hit["metadata"]["status"], "open");
}

#[test]
fn archive_falls_back_to_current_source_then_refreshes() {
    let (e, id) = setup();
    let dir = e.db.with_file_name("mx.db.memory-rust-v1");
    let fallback = archive(&e, "orchid");
    assert_eq!(fallback["outcome"], "degraded");
    assert_eq!(fallback["hits"][0]["id"], id);
    assert!(!dir.exists());
    let first = publish(&e);
    assert_eq!(archive(&e, "orchid")["outcome"], "ok");
    assert_eq!(archive(&e, &id)["hits"][0]["historical"], true);
    let status = e.json(&["memory", "status", "--json"]);
    assert_eq!(status["status"]["verified"], false);
    assert_eq!(status["status"]["checked"], first["checked"]);
    let old = fs::read(dir.join("index.db")).unwrap();
    let child = e.child(&id, "Saffron receipt");
    let stale = e.run(&["memory", "status", "--verify", "--json"]);
    assert_ne!(stale.code, 0);
    assert_eq!(
        serde_json::from_str::<Value>(&stale.stdout).unwrap()["outcome"],
        "degraded"
    );
    let current = archive(&e, "saffron");
    assert_eq!(current["outcome"], "degraded");
    assert_eq!(current["hits"][0]["id"], child);
    assert_eq!(fs::read(dir.join("index.db")).unwrap(), old);
    assert_ne!(publish(&e)["checked"], first["checked"]);
    assert_eq!(archive(&e, "saffron")["hits"], current["hits"]);
    assert_eq!(
        e.json(&["memory", "status", "--verify", "--json"])["status"]["verified"],
        true
    );
}

#[test]
fn verification_counts_changed_keys_not_shifted_rows() {
    let (e, _) = setup();
    e.ok(&["remember", "Text one", "--key", "first"]);
    e.ok(&["remember", "Text two", "--key", "second"]);
    publish(&e);
    let db = Connection::open(&e.db).unwrap();
    db.execute_batch("DELETE FROM memories WHERE key='first';
        UPDATE memories SET text='changed' WHERE key='second';
        INSERT INTO memories SELECT 'third',text,created_at,updated_at FROM memories WHERE key='second';").unwrap();
    let result = e.run(&["memory", "status", "--verify", "--json"]);
    assert_ne!(result.code, 0);
    let status: Value = serde_json::from_str(&result.stdout).unwrap();
    assert_eq!(status["status"]["pending"], 3);
    publish(&e);
}

#[test]
fn supersession_precedes_contradiction_in_either_discovery_order() {
    use sha2::{Digest, Sha256};
    let (e, _) = setup();
    e.ok(&["remember", "Orchid care", "--key", "orchid"]);
    let hash = format!("{:x}", Sha256::digest(b"Orchid care"));
    let db = Connection::open(&e.db).unwrap();
    for (target, supersedes, contradicts) in [("first", "a", "z"), ("second", "y", "b")] {
        for (id, edge) in [
            (target, None),
            (supersedes, Some("supersedes")),
            (contradicts, Some("contradicts")),
        ] {
            let mut record = json!({"id":id,"revision":1,"claim":"Orchid care","rationale":"Tested",
                "applies_when":"Growing","scope":"personal","kind":"preference","authority":"user",
                "status":"established","verified_at":"2025-01-01T00:00:00Z",
                "sources":[{"id":"lesson:orchid","hash":hash}]});
            if let Some(kind) = edge {
                record["relationships"] = json!([{"type":kind,"target":target}]);
            }
            db.execute(
                "INSERT INTO knowledge_revisions VALUES(?,1,?)",
                (id, record.to_string()),
            )
            .unwrap();
            if let Some(kind) = edge {
                db.execute(
                    "INSERT INTO knowledge_relationships VALUES(?,1,?,?,1)",
                    (id, kind, target),
                )
                .unwrap();
            }
        }
    }
    publish(&e);
    for (id, reason) in [
        ("first", "superseded by current guidance"),
        ("second", "superseded by current guidance"),
        ("z", "contradicted by current guidance"),
        ("b", "contradicted by current guidance"),
    ] {
        let wire = e.json(&[
            "memory",
            "lookup",
            "--no-model",
            "--query",
            &format!("knowledge:{id}"),
            "--diagnostic",
            "--json",
        ]);
        assert_eq!(wire["hits"], json!([]));
        assert_eq!(wire["diagnostics"][0]["reason"], reason, "{id}");
    }
}

#[test]
fn archive_ties_keep_numeric_revisions_together_at_the_cutoff() {
    let (e, _) = setup();
    let db = Connection::open(&e.db).unwrap();
    for (id, revision) in [
        ("a", 1),
        ("b", 1),
        ("c", 1),
        ("d", 1),
        ("e", 1),
        ("repeat", 1),
        ("repeat", 2),
        ("repeat", 10),
        ("repeat:1", 1),
    ] {
        let record = json!({"id":id,"revision":revision,"project":"alpha","kind":"lesson","claim":"Bubble circle"});
        db.execute(
            "INSERT INTO knowledge_revisions VALUES(?,?,?)",
            (id, revision, record.to_string()),
        )
        .unwrap();
    }
    publish(&e);
    let wire = archive(&e, "bubble circle");
    let keys: Vec<_> = wire["hits"]
        .as_array()
        .unwrap()
        .iter()
        .map(|hit| (&hit["id"], &hit["revision"]))
        .collect();
    assert_eq!(
        json!(keys),
        json!([
            ["a", 1],
            ["b", 1],
            ["c", 1],
            ["d", 1],
            ["e", 1],
            ["repeat", 10],
            ["repeat", 2],
            ["repeat", 1]
        ])
    );
}

#[test]
fn rejects_stale_guidance_and_preserves_scopes() {
    let (e, id) = setup();
    e.ok(&[
        "knowledge",
        "associate",
        "--project",
        "beta",
        "--repo",
        "example.test/fixture/beta",
    ]);
    e.ok(&["remember", "Orchid release checklist", "--key", "orchid"]);
    let finding = e.ok(&[
        "create",
        "[finding] Orchid",
        "--description",
        "Orchid release checklist",
        "--silent",
    ]);
    e.ok(&["close", &finding, "--reason", "verified"]);
    e.ok(&[
        "knowledge",
        "associate",
        "--project",
        "alpha",
        "--mission",
        &finding,
    ]);
    use sha2::{Digest, Sha256};
    let hash = format!("{:x}", Sha256::digest(b"Orchid release checklist"));
    let data = json!({"id":"orchid-check","expected_revision":0,"idempotency_key":"orchid-1",
        "claim":"Orchid release checklist","rationale":"Tested a release","applies_when":"Releasing",
        "authority":"verified","scope":"project","project":"alpha","kind":"lesson",
        "status":"established","verified_at":chrono::Utc::now().to_rfc3339(),
        "sources":[{"id":"lesson:orchid","hash":hash},{"id":format!("issue:{finding}"),"hash":hash}]});
    publish(&e);
    e.ok_stdin(&["knowledge", "apply", "--json"], &data.to_string());
    let result = e.run(&["memory", "status", "--verify", "--json"]);
    let status: Value = serde_json::from_str(&result.stdout).unwrap();
    // One new revision and two evidence references.
    assert_eq!(status["status"]["pending"], 3);
    publish(&e);
    let guidance = |project| {
        e.json(&[
            "memory",
            "lookup",
            "--project",
            project,
            "--query",
            "orchid release",
            "--no-model",
            "--json",
        ])
    };
    assert_eq!(guidance("alpha")["hits"][0]["id"], "orchid-check");
    assert_eq!(guidance("beta")["hits"], json!([]));
    let wrong = e.run(&[
        "memory",
        "lookup",
        "--project",
        "beta",
        "--mission",
        &id,
        "--query",
        "orchid",
        "--json",
    ]);
    assert_ne!(wrong.code, 0);
    assert_eq!(
        serde_json::from_str::<Value>(&wrong.stdout).unwrap()["outcome"],
        "error"
    );
    e.ok(&["remember", "Changed evidence", "--key", "orchid"]);
    assert_eq!(guidance("alpha")["hits"], json!([]));
    publish(&e);
    assert_eq!(guidance("alpha")["hits"], json!([]));
    let path = e.db.with_file_name("mx.db.memory-rust-v1/index.db");
    let previous = fs::read(&path).unwrap();
    e.exec("UPDATE knowledge_revisions SET record=json_set(record,'$.revision',2)");
    for operation in ["lookup", "reconcile", "rebuild"] {
        let out = e.run(&["memory", operation, "--json"]);
        assert_ne!(out.code, 0);
        let wire: Value = serde_json::from_str(&out.stdout).unwrap();
        assert_eq!(wire["outcome"], "unavailable");
        assert_eq!(wire["hits"], json!([]));
    }
    assert_eq!(fs::read(path).unwrap(), previous);
}

#[test]
fn publication_with_an_open_reader_preserves_both_snapshots() {
    let (e, id) = setup();
    let old = publish(&e);
    let path = e.db.with_file_name("mx.db.memory-rust-v1/index.db");
    let reader =
        Connection::open_with_flags(&path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
    reader.execute_batch("BEGIN").unwrap();
    let generation = || {
        reader
            .query_row("SELECT generation FROM seal", [], |row| {
                row.get::<_, String>(0)
            })
            .unwrap()
    };
    assert_eq!(generation(), old["checked"]);
    let child = e.child(&id, "Saffron receipt");
    let result = e.run(&["memory", "reconcile", "--no-model", "--json"]);
    let wire: Value = serde_json::from_str(&result.stdout).unwrap();
    assert_eq!(generation(), old["checked"]);
    if result.code == 0 {
        assert_eq!(wire["outcome"], "ok");
        assert_ne!(wire["status"]["checked"], old["checked"]);
    } else {
        // Windows SQLite readers may deny replacement until the handle closes.
        assert!(cfg!(windows), "{}", result.stdout);
        assert!(wire["error"]
            .as_str()
            .unwrap()
            .starts_with("index replacement denied"));
        assert_eq!(wire["outcome"], "unavailable");
        assert_eq!(
            e.json(&["memory", "status", "--json"])["status"]["checked"],
            old["checked"]
        );
        let fallback = archive(&e, "saffron");
        assert_eq!(fallback["outcome"], "degraded");
        assert_eq!(fallback["hits"][0]["id"], child);
    }
    drop(reader);
    if result.code != 0 {
        publish(&e);
    }
    let current = archive(&e, "saffron");
    assert_eq!(current["outcome"], "ok");
    assert_eq!(current["hits"][0]["id"], child);
}

#[test]
fn damaged_index_never_supplies_results_and_writer_is_exclusive() {
    let (e, id) = setup();
    publish(&e);
    let dir = e.db.with_file_name("mx.db.memory-rust-v1");
    let path = dir.join("index.db");
    let writer = fs::File::open(dir.join("writer")).unwrap();
    writer.try_lock().unwrap();
    assert_ne!(e.run(&["memory", "rebuild", "--json"]).code, 0);
    assert_eq!(archive(&e, "orchid")["outcome"], "ok");
    drop(writer);
    for damage in [
        "UPDATE item SET body='wrong' WHERE section='records'",
        "DELETE FROM search_data",
    ] {
        Connection::open(&path)
            .unwrap()
            .execute(damage, [])
            .unwrap();
        let fallback = archive(&e, "orchid");
        assert_eq!(fallback["outcome"], "degraded");
        assert_eq!(fallback["hits"][0]["id"], id);
        assert_ne!(e.run(&["memory", "status", "--verify", "--json"]).code, 0);
        e.ok(&["memory", "rebuild", "--json"]);
        assert_eq!(archive(&e, "orchid")["outcome"], "ok");
    }
}

#[cfg(unix)]
#[test]
fn index_symlinks_are_not_followed() {
    let (e, _) = setup();
    publish(&e);
    let target = e.db.with_file_name("mx.db.memory-rust-v1/index.db");
    fs::remove_file(&target).unwrap();
    std::os::unix::fs::symlink(&e.db, &target).unwrap();
    let before = fs::read(&e.db).unwrap();
    assert_ne!(e.run(&["memory", "rebuild", "--json"]).code, 0);
    assert_eq!(archive(&e, "orchid")["outcome"], "degraded");
    assert_eq!(before, fs::read(&e.db).unwrap());
    assert!(target.is_symlink());
}
