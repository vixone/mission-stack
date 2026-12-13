mod common;
use common::Env;
use serde_json::{json, Value};
use std::fs;

fn unavailable(e: &Env) {
    let output = e.run(&["memory", "check-duplicate", "--text", "hello", "--json"]);
    assert_ne!(output.code, 0);
    let response: Value = serde_json::from_str(&output.stdout).unwrap();
    assert_eq!(response["contract_version"], "memory-v2");
    assert_eq!(response["outcome"], "unavailable");
    assert!(response["error"].is_string());
    assert!(response.get("duplicate").is_none());
}

#[test]
fn no_aliases_or_flags_and_no_implicit_store_creation() {
    let e = Env::new();
    for args in [
        &["memory", "--status"][..],
        &["memory", "--check-dup", "hello"],
        &["memory", "--sync"],
        &["v2", "status"],
    ] {
        assert_eq!(e.run(args).code, 2);
    }
    unavailable(&e);
    assert!(!e.db.exists());
    assert!(!e.db.with_file_name("mx.db.memory-rust-v1").exists());
}

#[test]
fn lexical_success_is_not_duplicate_coverage() {
    let e = Env::new();
    e.epic("test");
    e.ok(&["knowledge", "init"]);
    e.ok(&["memory", "rebuild"]);
    unavailable(&e);
    e.ok(&["remember", "Orchid release", "--key", "custom-apple"]);
    unavailable(&e);
    let wire = e.json(&["memory", "reconcile", "--no-model", "--json"]);
    let status = &wire["status"];
    assert_eq!(status["verified"], true);
    assert_eq!(status["vectors"]["pending"], 0);
    assert_eq!(
        status["lesson_vectors"],
        json!({"present":0,"pending":1,"state":"unavailable"})
    );
    assert_eq!(
        e.json(&["memory", "status", "--verify", "--json"])["status"],
        *status
    );
    unavailable(&e);
    let dir = e.db.with_file_name("mx.db.memory-rust-v1");
    assert!(dir.join("index.db").is_file());
    assert!(!dir.join("lessons.db").exists());
}

#[test]
fn scoped_archive_and_installed_domains() {
    let e = Env::new();
    let epic = e.epic("Amber orchard");
    let child = e.child(&epic, "Amber evidence");
    e.ok(&["remember", "Orchid release", "--key", "custom-apple"]);
    let lookup = |query: &str, domain: &str, project: &str| {
        e.json(&[
            "memory",
            "lookup",
            "--mode",
            "archive",
            "--query",
            query,
            "--domain",
            domain,
            "--project",
            project,
            "--json",
        ])
    };
    assert_eq!(lookup(&child, "", "")["hits"][0]["id"], child);
    e.ok(&["knowledge", "init"]);
    e.ok(&[
        "knowledge",
        "associate",
        "--project",
        "alpha",
        "--mission",
        &epic,
    ]);
    let path = e.db.with_file_name(".missions/knowledge/domains.json");
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    let registry = |domain: &str| {
        fs::write(
            &path,
            json!({"version":1,"domains":[{"prefix":"custom-","domain":domain}]}).to_string(),
        )
        .unwrap()
    };
    registry("apple");
    e.ok(&["memory", "rebuild"]);
    assert_eq!(
        lookup("lesson:custom-apple", "apple", "")["hits"][0]["id"],
        "custom-apple"
    );
    assert_eq!(lookup(&child, "", "")["hits"], json!([]));
    assert_eq!(lookup(&child, "", "alpha")["hits"][0]["id"], child);
    registry("fruit");
    let stale = e.run(&["memory", "status", "--verify", "--json"]);
    assert_ne!(stale.code, 0);
    let status: Value = serde_json::from_str(&stale.stdout).unwrap();
    assert_eq!(status["status"]["pending"], 1);
    let fresh = lookup("lesson:custom-apple", "fruit", "");
    assert_eq!(fresh["outcome"], "degraded");
    assert_eq!(fresh["hits"][0]["id"], "custom-apple");
    e.ok(&["memory", "reconcile", "--no-model"]);
    assert_eq!(
        e.json(&["memory", "status", "--verify", "--json"])["status"]["verified"],
        true
    );
    fs::write(&path, "{}").unwrap();
    assert_ne!(
        e.run(&[
            "memory",
            "lookup",
            "--mode",
            "archive",
            "--query",
            "lesson:custom-apple"
        ])
        .code,
        0
    );
}

#[test]
fn next_writer_discards_only_its_recorded_stage() {
    let e = Env::new();
    e.epic("work");
    e.ok(&["knowledge", "init"]);
    e.ok(&["memory", "rebuild"]);
    let dir = e.db.with_file_name("mx.db.memory-rust-v1");
    let abandoned = dir.join("candidate-0000000000000001.db");
    let unrelated = dir.join("candidate-0000000000000002.db");
    for path in [&abandoned, &unrelated] {
        let mut options = fs::OpenOptions::new();
        options.create_new(true).write(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        options.open(path).unwrap();
    }
    fs::write(
        dir.join("writer"),
        [&b"mx-stage-v1:"[..], &1u64.to_be_bytes()].concat(),
    )
    .unwrap();
    e.ok(&["memory", "reconcile", "--no-model"]);
    assert!(!abandoned.exists());
    assert!(unrelated.exists());
    assert_eq!(
        e.json(&["memory", "status", "--verify", "--json"])["outcome"],
        "ok"
    );
}
