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
fn all_projects_archive_widens_scope_and_composes() {
    let e = Env::new();
    let alpha = e.epic("Amber orchard alpha");
    let beta = e.epic("Amber orchard beta");
    let loose = e.epic("Amber orchard loose");
    e.ok(&["knowledge", "init"]);
    for (project, mission) in [("alpha", &alpha), ("beta", &beta)] {
        e.ok(&[
            "knowledge",
            "associate",
            "--project",
            project,
            "--mission",
            mission,
        ]);
    }
    e.ok(&["memory", "rebuild"]);
    let lookup = |extra: &[&str]| {
        let mut args = vec![
            "memory",
            "lookup",
            "--mode",
            "archive",
            "--query",
            "amber orchard",
            "--no-model",
            "--json",
        ];
        args.extend_from_slice(extra);
        e.json(&args)
    };
    let ids = |v: &Value| -> Vec<String> {
        v["hits"]
            .as_array()
            .unwrap()
            .iter()
            .map(|h| h["id"].as_str().unwrap().to_owned())
            .collect()
    };
    // Default archive stays scoped to unassociated records.
    assert_eq!(ids(&lookup(&[])), vec![loose.clone()]);
    // Widened: every project, each hit labeled with its own project.
    let all = lookup(&["--all-projects"]);
    let mut found = ids(&all);
    found.sort();
    let mut expected = vec![alpha.clone(), beta.clone(), loose.clone()];
    expected.sort();
    assert_eq!(found, expected);
    let label = |id: &str| {
        all["hits"]
            .as_array()
            .unwrap()
            .iter()
            .find(|h| h["id"] == id)
            .unwrap()["project"]
            .clone()
    };
    assert_eq!(label(&alpha), "alpha");
    assert_eq!(label(&beta), "beta");
    assert_eq!(label(&loose), Value::Null);
    // --project keeps validating and ranks its records first.
    let ranked = lookup(&["--all-projects", "--project", "beta"]);
    assert_eq!(ids(&ranked).len(), 3);
    assert_eq!(ids(&ranked)[0], beta);
    let failed = |args: &[&str]| {
        let out = e.run(args);
        assert_ne!(out.code, 0);
        serde_json::from_str::<Value>(&out.stdout).unwrap()["outcome"].clone()
    };
    assert_eq!(
        failed(&[
            "memory",
            "lookup",
            "--mode",
            "archive",
            "--query",
            "amber",
            "--all-projects",
            "--project",
            "nope",
            "--json",
        ]),
        "error"
    );
    // --mission still restricts.
    assert_eq!(
        ids(&lookup(&["--all-projects", "--mission", &alpha])),
        vec![alpha.clone()]
    );
    // Recall guidance scope is not widened.
    let recall = failed(&[
        "memory",
        "lookup",
        "--mode",
        "recall",
        "--query",
        "amber",
        "--all-projects",
        "--json",
    ]);
    assert_eq!(recall, "error");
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
