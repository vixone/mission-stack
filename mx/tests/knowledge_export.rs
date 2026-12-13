mod common;
use common::Env;

#[test]
fn deep_history() {
    let e = Env::new();
    let root = e.epic("a");
    let id = e.child(&e.child(&root, "b"), "c");
    e.ok(&["comment", &id, "tail evidence"]);
    e.ok(&["knowledge", "init"]);
    let s = e.ok(&["knowledge", "export", "--json"]);
    assert!(s.contains(&id) && s.contains("tail evidence"));
}

use serde_json::{json, Value};
use sha2::{Digest, Sha256};

fn source(id: &str, body: &str) -> Value {
    json!({"id": id, "hash": format!("{:x}", Sha256::digest(body.as_bytes()))})
}

fn apply(e: &Env, source: Value) -> Value {
    let input = json!({"id":"guidance", "idempotency_key":"guidance-1", "expected_revision":0,
      "kind":"lesson", "scope":"transferable", "authority":"inferred", "status":"proposed",
      "claim":"A fixture claim", "rationale":"Fixture evidence", "applies_when":"In this fixture", "sources":[source],
      "verified_at":chrono::Utc::now().to_rfc3339()});
    write(e, &input)
}

fn write(e: &Env, input: &Value) -> Value {
    serde_json::from_str(&e.ok_stdin(&["knowledge", "apply", "--json"], &input.to_string()))
        .unwrap()
}

#[test]
fn export_marks_ambiguous_issue_and_comment_scope() {
    let e = Env::new();
    let root = e.epic("root");
    let child = e.child(&root, "child");
    let unscoped = e.epic("unscoped");
    e.ok(&["comment", &child, "comment on the child"]);
    e.ok(&["knowledge", "init"]);
    let associate = |project, id| {
        e.ok(&[
            "knowledge",
            "associate",
            "--project",
            project,
            "--mission",
            id,
        ]);
    };
    associate("parent-project", &root);
    associate("child-project", &child);
    let export = e.json(&["knowledge", "export", "--json"]);
    let records = export["records"].as_array().unwrap();
    let issue = |id| {
        records
            .iter()
            .find(|row| row["id"] == format!("issue:{id}"))
            .unwrap()
    };
    let comment = records
        .iter()
        .find(|row| row["metadata"]["issue_id"] == child)
        .unwrap();
    for row in [issue(&child), comment] {
        assert_eq!(row["ambiguous"], true);
        assert!(row.get("project").is_none());
    }
    assert_eq!(issue(&root)["project"], "parent-project");
    assert!(issue(&unscoped).get("ambiguous").is_none());
    assert!(issue(&unscoped).get("project").is_none());
}

#[test]
fn export_keeps_the_pinned_relationship_revision_and_hashes_it() {
    let e = Env::new();
    e.ok(&["remember", "relationship evidence", "--key", "legacy"]);
    e.ok(&["knowledge", "init"]);
    let mut request = apply(&e, source("lesson:legacy", "relationship evidence"));
    for key in ["contract_version", "freshness", "revision"] {
        request.as_object_mut().unwrap().remove(key);
    }
    request["id"] = json!("related");
    request["expected_revision"] = json!(0);
    request["idempotency_key"] = json!("related-1");
    request["relationships"] = json!([{"type":"depends_on","target":"guidance"}]);
    let related = write(&e, &request);
    assert_eq!(related["relationships"], request["relationships"]);

    request.as_object_mut().unwrap().remove("relationships");
    request["id"] = json!("guidance");
    request["expected_revision"] = json!(1);
    request["idempotency_key"] = json!("guidance-2");
    assert_eq!(write(&e, &request)["revision"], 2);
    let export = e.json(&["knowledge", "export", "--json"]);
    let record = export["knowledge"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["id"] == "related")
        .unwrap();
    assert_eq!(
        record["relationships"],
        json!([{"type":"depends_on","target":"guidance","target_revision":1}])
    );

    let page = e.json(&["knowledge", "export", "--json", "--limit", "1"]);
    // Change only the SQL pin to isolate its contribution to the cursor digest.
    e.exec("update knowledge_relationships set target_revision=2 where id='related'");
    let out = e.run(&[
        "knowledge",
        "export",
        "--json",
        "--cursor",
        page["cursor"].as_str().unwrap(),
    ]);
    assert_ne!(out.code, 0);
    assert!(out.stderr.contains("generation changed"));
}

#[test]
fn edited_supporting_source_cannot_provide_independent_feedback() {
    let e = Env::new();
    let id = e.ok(&[
        "create",
        "[finding] Original evidence",
        "--description",
        "original evidence",
        "--silent",
    ]);
    let source_id = format!("issue:{id}");
    e.ok(&["close", &id]);
    e.ok(&["knowledge", "init"]);
    apply(&e, source(&source_id, "original evidence"));
    e.ok(&["update", &id, "--description", "edited evidence"]);
    for kind in ["confirmed", "contradicted"] {
        let event = json!({"event_id":kind,"id":"guidance","revision":1,"kind":kind,"source":source(&source_id,"edited evidence")});
        let out = e.run_stdin(&["knowledge", "feedback", "--json"], &event.to_string());
        assert_ne!(out.code, 0);
        assert!(out.stderr.contains("independent evidence"));
    }
    assert_eq!(e.count("select count(*) from knowledge_feedback"), 0);
}

#[test]
fn full_history_and_paged_export_match_without_source_mutation() {
    let e = Env::new();
    let root = e.epic("root");
    let parent = e.child(&root, "intermediate");
    let body = format!("{}終端\n", "é".repeat(800));
    let id = e.ok(&[
        "create",
        "child",
        "--parent",
        &parent,
        "--description",
        &body,
        "--silent",
    ]);
    e.ok(&["note", &id, "raw note"]);
    e.ok(&["comment", &id, "raw comment"]);
    e.ok(&["remember", "sample legacy lesson", "--key", "legacy"]);
    e.ok(&["close", &id, "--reason", "done"]);
    e.ok(&["knowledge", "init"]);
    let record = apply(&e, source("lesson:legacy", "sample legacy lesson"));
    e.ok(&[
        "knowledge",
        "associate",
        "--project",
        "sample",
        "--mission",
        &root,
        "--repo",
        "git.example/team/repo",
    ]);
    let existing_events = e.count("select count(*) from events");
    let before = e.ok(&["export", "--json"]);
    let full = e.json(&["knowledge", "export", "--json"]);
    assert_eq!(full["complete"], true);
    let row = full["records"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["id"] == format!("issue:{id}"))
        .unwrap();
    assert_eq!(row["text"], body);
    assert_eq!(row["hash"], source("unused", &body)["hash"]);
    assert_eq!(row["metadata"]["close_reason"], "done");
    assert!(row["metadata"]["notes"]
        .as_str()
        .unwrap()
        .contains("raw note"));
    assert_eq!(row["project"], "sample");
    assert_eq!(full["knowledge"], json!([record]));
    assert_eq!(
        full["repositories"],
        json!([{"repo":"git.example/team/repo","project":"sample"}])
    );
    let mut page = e.json(&["knowledge", "export", "--json", "--limit", "1"]);
    assert_eq!(page["complete"], false);
    let mut count = 0;
    for i in 0..full["total"].as_u64().unwrap() {
        assert_eq!(page["offset"], i);
        assert_eq!(page["generation"], full["generation"]);
        let n: usize = [
            "records",
            "knowledge",
            "feedback",
            "projects",
            "repositories",
            "missions",
        ]
        .iter()
        .map(|k| page[*k].as_array().unwrap().len())
        .sum();
        assert_eq!(n, 1);
        count += n;
        let Some(cursor) = page["cursor"].as_str() else {
            break;
        };
        let args = [
            "knowledge",
            "export",
            "--json",
            "--limit",
            "1",
            "--cursor",
            cursor,
        ];
        let next = e.json(&args);
        assert_eq!(next, e.json(&args));
        page = next;
    }
    assert_eq!(page["complete"], true);
    assert_eq!(json!(count), full["total"]);
    assert_eq!(before, e.ok(&["export", "--json"]));
    assert_eq!(existing_events, e.count("select count(*) from events"));
}

#[test]
fn cursors_detect_metadata_edits_without_timestamp_changes_and_removed_sources() {
    let e = Env::new();
    let id = e.epic("original title");
    e.ok(&["remember", "legacy text for cursor test", "--key", "legacy"]);
    e.ok(&["knowledge", "init"]);
    let page = || e.json(&["knowledge", "export", "--json", "--limit", "1"]);
    let stale = |old: Value| {
        let o = e.run(&[
            "knowledge",
            "export",
            "--json",
            "--cursor",
            old["cursor"].as_str().unwrap(),
        ]);
        assert_ne!(o.code, 0);
        assert!(o.stderr.contains("generation changed"));
        assert!(o.stdout.is_empty());
    };
    let original = page();
    e.exec(&format!(
        "update issues set title='new title' where id='{id}'"
    ));
    stale(original);
    let updated = page();
    e.ok(&["forget", "legacy"]);
    stale(updated);
    let o = e.run(&["knowledge", "export", "--json", "--limit", "1001"]);
    assert_ne!(o.code, 0);
}

#[test]
fn feedback_is_separate_idempotent_and_requires_current_independent_evidence() {
    let e = Env::new();
    let one = e.ok(&[
        "create",
        "[finding] independent test",
        "--description",
        "Supports or disproves the claim",
        "--silent",
    ]);
    let legacy = source("lesson:legacy", "sample source for feedback");
    e.ok(&["remember", "sample source for feedback", "--key", "legacy"]);
    e.ok(&["knowledge", "init"]);
    let record = apply(&e, legacy.clone());
    let evidence = source(&format!("issue:{one}"), "Supports or disproves the claim");
    let send =
        |value: &Value| e.run_stdin(&["knowledge", "feedback", "--json"], &value.to_string());
    let mut event = json!({"event_id":"use-1", "id":"guidance", "revision":1, "kind":"applied", "source":legacy});
    assert_eq!(send(&event).code, 0);
    assert_eq!(send(&event).code, 0);
    event["kind"] = json!("confirmed");
    assert_ne!(send(&event).code, 0, "changed duplicate event id");
    event["event_id"] = json!("confirmation-1");
    assert_ne!(send(&event).code, 0, "use is not confirmation");
    event["source"] = evidence;
    assert_ne!(send(&event).code, 0, "open issue is not confirmation");
    e.ok(&["close", &one]);
    assert_eq!(send(&event).code, 0);
    event["event_id"] = json!("contradiction-1");
    event["kind"] = json!("contradicted");
    e.exec(&format!(
        "update issues set description='edited' where id='{one}'"
    ));
    assert_ne!(send(&event).code, 0, "stale evidence");
    event["source"] = source(&format!("issue:{one}"), "edited");
    assert_eq!(send(&event).code, 0);
    assert_eq!(e.count("select count(*) from knowledge_feedback"), 3);
    assert_eq!(
        e.count("select count(*) from events where kind='knowledge_feedback'"),
        3
    );
    assert_eq!(
        e.json(&["knowledge", "get", "--id", "guidance", "--json"]),
        record
    );
    assert_eq!(
        e.json(&["knowledge", "export", "--json"])["feedback"]
            .as_array()
            .unwrap()
            .len(),
        3
    );
}
