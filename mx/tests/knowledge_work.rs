mod common;
use common::Env;
use serde_json::{json, Value};

#[test]
fn checkpoint_prevents_reprocessing() {
    let e = Env::new();
    e.ok(&["remember", "abc", "--key", "example"]);
    e.ok(&["knowledge", "init"]);
    let mut request = json!({"op":"claim", "id":"lesson:example", "revision":"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad", "owner":"first", "policy":"v1"});
    let work = |r: &Value| {
        serde_json::from_str::<Value>(&e.ok_stdin(&["knowledge", "work", "--json"], &r.to_string()))
            .unwrap()["claimed"]
            .as_bool()
            .unwrap()
    };
    assert!(work(&request));
    assert!(!work(&request));
    request["op"] = json!("complete");
    request["outcome"] = json!("no-op");
    assert!(work(&request));
    request["op"] = json!("claim");
    request.as_object_mut().unwrap().remove("outcome");
    assert!(!work(&request));
}

use sha2::{Digest, Sha256};

const COMMAND: &[&str] = &["knowledge", "work", "--json"];

fn lease(text: &str, owner: &str, policy: &str) -> Value {
    json!({"op":"claim", "id":"lesson:example", "revision":format!("{:x}", Sha256::digest(text.as_bytes())),
        "owner":owner, "policy":policy, "ttl":60})
}

fn complete(mut lease: Value, outcome: &str) -> Value {
    lease["op"] = json!("complete");
    lease["outcome"] = json!(outcome);
    lease.as_object_mut().unwrap().remove("ttl");
    lease
}

fn run(e: &Env, request: &Value) -> bool {
    serde_json::from_str::<Value>(&e.ok_stdin(COMMAND, &request.to_string())).unwrap()["claimed"]
        .as_bool()
        .unwrap()
}

#[test]
fn simultaneous_claims_expired_owner_and_durable_retry() {
    let e = Env::new();
    e.ok(&["remember", "abc", "--key", "example"]);
    e.ok(&["knowledge", "init"]);
    let a = lease("abc", "a", "v1");
    let b = lease("abc", "b", "v1");
    let (a_won, b_won) = std::thread::scope(|s| {
        let first = s.spawn(|| run(&e, &a));
        let second = s.spawn(|| run(&e, &b));
        (first.join().unwrap(), second.join().unwrap())
    });
    assert_ne!(a_won, b_won);
    let (winner, loser) = if a_won { (a, b) } else { (b, a) };
    assert!(
        !run(&e, &complete(loser.clone(), "proposed")),
        "cannot complete another owner's lease"
    );
    e.exec("update knowledge_work set expires=0");
    assert!(
        !run(&e, &complete(winner.clone(), "proposed")),
        "expired claim may not complete"
    );
    assert!(run(&e, &loser));
    assert!(!run(&e, &complete(winner, "proposed")));
    assert_eq!(e.count("select attempts from knowledge_work"), 2);
    let done = complete(loser.clone(), "no-op:not-reusable");
    assert!(run(&e, &done));
    assert!(run(&e, &done), "response lost after committing");
    assert!(!run(&e, &complete(loser.clone(), "proposed")));
    assert!(!run(&e, &loser), "completed work remains complete");
    assert_eq!(
        e.scalar("select outcome from knowledge_work"),
        "no-op:not-reusable"
    );
    assert!(
        run(&e, &lease("abc", "b", "v2")),
        "a new policy may reconsider the same source"
    );
    assert_eq!(e.count("select count(*) from knowledge_work"), 2);
}

#[test]
fn validates_requests_and_rechecks_sources_after_claim() {
    let e = Env::new();
    e.ok(&["remember", "abc", "--key", "example"]);
    e.ok(&["knowledge", "init"]);
    assert!(!run(&e, &lease("different source", "a", "v1")));
    let claim = lease("abc", "a", "v1");
    let mut invalid = claim.clone();
    invalid["ttl"] = json!(3601);
    assert_ne!(e.run_stdin(COMMAND, &invalid.to_string()).code, 0);
    invalid["ttl"] = json!(0);
    assert_ne!(e.run_stdin(COMMAND, &invalid.to_string()).code, 0);
    invalid["ttl"] = json!(1);
    invalid["revision"] = json!("not-a-hash");
    assert_ne!(e.run_stdin(COMMAND, &invalid.to_string()).code, 0);
    assert_eq!(e.count("select count(*) from knowledge_work"), 0);
    assert!(run(&e, &claim));
    e.ok(&["remember", "changed", "--key", "example"]);
    assert!(
        !run(&e, &complete(claim.clone(), "proposed")),
        "old source bytes cannot be completed"
    );
    assert!(!run(&e, &claim));
    let fresh = lease("changed", "a", "v1");
    assert!(run(&e, &fresh));
    e.ok(&["forget", "example"]);
    assert!(!run(&e, &complete(fresh.clone(), "proposed")));
    assert!(!run(&e, &fresh));
    assert_eq!(
        e.count("select count(*) from knowledge_work where outcome is not null"),
        0
    );
}
