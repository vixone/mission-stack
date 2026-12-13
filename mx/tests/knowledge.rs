mod common;
use common::Env;

#[test]
fn unsupported_establishment() {
    let e = Env::new();
    e.ok(&["knowledge", "init"]);
    let bad = r#"{"id":"k","claim":"guess","authority":"inferred","status":"established","scope":"personal"}"#;
    assert_ne!(e.run_stdin(&["knowledge", "apply", "--json"], bad).code, 0);
    assert_eq!(e.count("select count(*) from knowledge_revisions"), 0);
}

use chrono::{TimeDelta, Utc};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

fn evidence(e: &Env, title: &str, description: &str, closed: bool) -> Value {
    let id = e.ok(&["create", title, "--description", description, "--silent"]);
    if closed {
        e.ok(&["close", &id]);
    }
    json!({"id": format!("issue:{id}"), "hash": format!("{:x}", Sha256::digest(description))})
}

fn proposal(source: Value) -> Value {
    json!({"id":"entry", "expected_revision":0, "idempotency_key":"request-1", "kind":"fact",
        "claim":"A reproducible measurement", "rationale":"The recorded observation", "applies_when":"In this environment",
        "scope":"personal", "authority":"inferred", "status":"proposed", "sources":[source], "verified_at":Utc::now().to_rfc3339()})
}

fn apply(e: &Env, request: &Value, flags: &[&str]) -> common::Out {
    let mut args = vec!["knowledge", "apply", "--json"];
    args.extend(flags);
    e.run_stdin(&args, &request.to_string())
}

fn written(e: &Env, request: &Value, flags: &[&str]) -> Value {
    let out = apply(e, request, flags);
    assert_eq!(out.code, 0, "{}", out.stderr);
    serde_json::from_str(&out.stdout).unwrap()
}

#[test]
fn facts_require_current_qualified_evidence_and_expire() {
    let e = Env::new();
    let src = evidence(&e, "[finding] Checked timing", "Recorded measurement", true);
    let plain = evidence(&e, "Ordinary issue", "Looks correct", true);
    let open = evidence(&e, "[finding] Unconfirmed", "Still checking", false);
    e.ok(&["knowledge", "init"]);
    let mut req = proposal(src.clone());
    req["status"] = json!("established");
    assert_ne!(apply(&e, &req, &[]).code, 0);
    req["authority"] = json!("verified");
    for wrong_source in [plain, open] {
        req["sources"] = json!([wrong_source]);
        assert_ne!(apply(&e, &req, &[]).code, 0);
    }
    req["sources"] = json!([src.clone()]);
    req["expires_at"] = json!((Utc::now() + TimeDelta::days(91)).to_rfc3339());
    assert_ne!(apply(&e, &req, &[]).code, 0);
    req.as_object_mut().unwrap().remove("expires_at");
    req["verified_at"] = json!((Utc::now() - TimeDelta::days(91)).to_rfc3339());
    assert_ne!(apply(&e, &req, &[]).code, 0);
    req["verified_at"] = json!(Utc::now().to_rfc3339());
    let first = written(&e, &req, &[]);
    assert_eq!(first["revision"], 1);
    assert_eq!(first["freshness"], "expires");
    assert!(first["expires_at"].is_string());
    assert_eq!(written(&e, &req, &[]), first);
    req["claim"] = json!("Changed claim");
    assert!(apply(&e, &req, &[])
        .stderr
        .contains("idempotency key reused"));
    req["idempotency_key"] = json!("request-2");
    assert!(apply(&e, &req, &[])
        .stderr
        .contains("stale expected revision"));
    req["expected_revision"] = json!(1);
    let id = src["id"].as_str().unwrap().strip_prefix("issue:").unwrap();
    e.ok(&["update", id, "--description", "Corrected measurement"]);
    assert!(apply(&e, &req, &[]).stderr.contains("evidence has changed"));
    assert_eq!(
        e.json(&[
            "knowledge",
            "get",
            "--id",
            "entry",
            "--revision",
            "1",
            "--json"
        ]),
        first
    );
    assert_eq!(
        e.count("select count(*) from events where kind='knowledge_revised'"),
        1
    );
}

#[test]
fn user_preferences_have_no_expiry_and_require_explicit_lifecycle_approval() {
    let e = Env::new();
    let src = evidence(&e, "User directive", "Prefer a local checkout", true);
    e.ok(&["knowledge", "init"]);
    let mut req = proposal(src);
    req["authority"] = json!("user");
    req["status"] = json!("established");
    req["kind"] = json!("preference");
    req["claim"] = json!("Prefer a local checkout");
    assert_ne!(apply(&e, &req, &[]).code, 0);
    req["expires_at"] = json!((Utc::now() + TimeDelta::days(60)).to_rfc3339());
    assert_ne!(apply(&e, &req, &["--attest-user"]).code, 0);
    req.as_object_mut().unwrap().remove("expires_at");
    let first = written(&e, &req, &["--attest-user"]);
    assert_eq!(first["freshness"], "until_changed");
    req["expected_revision"] = json!(1);
    req["idempotency_key"] = json!("request-2");
    req["status"] = json!("retired");
    assert_ne!(apply(&e, &req, &["--attest-user"]).code, 0);
    assert_eq!(
        written(&e, &req, &["--attest-user", "--approve-lifecycle"])["revision"],
        2
    );
    assert_eq!(
        e.json(&[
            "knowledge",
            "get",
            "--id",
            "entry",
            "--revision",
            "1",
            "--json"
        ]),
        first
    );
}

#[test]
fn relationships_are_typed_scoped_and_acyclic() {
    let e = Env::new();
    let src = evidence(&e, "[decision] Chosen", "Recorded agreement", true);
    e.ok(&["knowledge", "init"]);
    let mut req = proposal(src);
    req["authority"] = json!("agreed");
    req["status"] = json!("established");
    req["kind"] = json!("decision");
    written(&e, &req, &[]);
    req["id"] = json!("replacement");
    req["idempotency_key"] = json!("request-2");
    req["relationships"] = json!([{"type":"contradicts","target":"missing"}]);
    assert_ne!(apply(&e, &req, &[]).code, 0);
    req["relationships"] = json!([{"type":"supersedes","target":"entry"}]);
    assert_eq!(
        written(&e, &req, &[])["relationships"][0]["target"],
        "entry"
    );
    req["id"] = json!("entry");
    req["idempotency_key"] = json!("request-3");
    req["expected_revision"] = json!(1);
    req["relationships"] = json!([{"type":"supersedes","target":"replacement"}]);
    assert!(apply(&e, &req, &[]).stderr.contains("cyclic supersession"));
    req["relationships"] = json!([{"type":"contradicts","target":"replacement"}]);
    assert_eq!(written(&e, &req, &[])["revision"], 2);
    assert_eq!(e.count("select count(*) from knowledge_relationships"), 2);
}

#[test]
fn supersession_requires_a_current_usable_replacement() {
    let e = Env::new();
    let old = evidence(&e, "[finding] Original", "Original evidence", true);
    let new = evidence(&e, "[finding] Replacement", "Replacement evidence", true);
    let contrary = evidence(&e, "[finding] Contradiction", "Contrary evidence", true);
    e.ok(&["knowledge", "init"]);
    let mut req = proposal(old);
    req["authority"] = json!("verified");
    req["status"] = json!("established");
    let first = written(&e, &req, &[]);

    let mut replacement = req.clone();
    replacement["id"] = json!("replacement");
    replacement["idempotency_key"] = json!("replacement-1");
    replacement["sources"] = json!([new]);
    replacement["relationships"] = json!([{"type":"supersedes","target":"entry"}]);
    written(&e, &replacement, &[]);

    req["status"] = json!("superseded");
    req["expected_revision"] = json!(1);
    req["idempotency_key"] = json!("request-2");
    let reject = || {
        let out = apply(&e, &req, &["--approve-lifecycle"]);
        assert_ne!(out.code, 0);
        assert!(out.stderr.contains("replacement"), "{}", out.stderr);
        assert_eq!(
            e.json(&["knowledge", "get", "--id", "entry", "--json"]),
            first
        );
    };
    let id = new["id"].as_str().unwrap().strip_prefix("issue:").unwrap();
    e.ok(&["update", id, "--description", "Corrected evidence"]);
    reject();
    e.ok(&["update", id, "--description", "Replacement evidence"]);

    // Simulate the passage of time without sleeping or changing the system clock.
    let expired = Utc::now() - TimeDelta::days(1);
    let verified = expired - TimeDelta::days(1);
    e.exec(&format!("update knowledge_revisions set record=json_set(record, '$.expires_at', '{}', '$.verified_at', '{}') where id='replacement'", expired.to_rfc3339(), verified.to_rfc3339()));
    reject();

    replacement["expected_revision"] = json!(1);
    replacement["idempotency_key"] = json!("replacement-2");
    written(&e, &replacement, &[]);
    let feedback = json!({"id":"replacement", "revision":2, "event_id":"counter-1", "kind":"contradicted", "source":contrary});
    e.ok_stdin(&["knowledge", "feedback", "--json"], &feedback.to_string());
    reject();

    replacement["expected_revision"] = json!(2);
    replacement["idempotency_key"] = json!("replacement-3");
    written(&e, &replacement, &[]);
    assert_eq!(
        written(&e, &req, &["--approve-lifecycle"])["status"],
        "superseded"
    );
}

#[test]
fn project_evidence_cannot_be_relabelled_and_errors_do_not_echo_payloads() {
    let e = Env::new();
    let src = evidence(&e, "Task", "Archive is not guidance", false);
    let issue = src["id"].as_str().unwrap().strip_prefix("issue:").unwrap();
    e.ok(&["knowledge", "init"]);
    e.ok(&[
        "knowledge",
        "associate",
        "--project",
        "p",
        "--mission",
        issue,
    ]);
    let mut req = proposal(src);
    assert_ne!(apply(&e, &req, &[]).code, 0);
    req["scope"] = json!("project");
    req["project"] = json!("p");
    req["claim"] = json!("AKIAABCDEFGHIJKLMNOP");
    let refused = apply(&e, &req, &[]);
    assert_eq!(refused.code, 3);
    assert!(!refused.stderr.contains("AKIAABCDEFGHIJKLMNOP"));
    req["claim"] = json!("Safe content");
    req["kind"] = json!("never-echo-invalid-kind");
    assert!(!apply(&e, &req, &[])
        .stderr
        .contains("never-echo-invalid-kind"));
    req["kind"] = json!("fact");
    assert_eq!(written(&e, &req, &[])["status"], "proposed");
}
