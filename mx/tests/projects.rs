mod common;
use common::Env;

#[test]
fn equivalent_remotes_resolve_to_one_project() {
    let e = Env::new();
    e.ok(&["knowledge", "init"]);
    e.ok(&[
        "knowledge",
        "associate",
        "--project",
        "p",
        "--repo",
        "git@EXAMPLE.test:org/one.git",
    ]);
    e.ok(&[
        "knowledge",
        "associate",
        "--project",
        "p",
        "--repo",
        "example.test/org/two",
    ]);
    for repo in ["https://example.test/org/one.git", "example.test/org/two"] {
        assert_eq!(
            e.json(&["knowledge", "resolve", "--repo", repo, "--json"])["project"],
            "p"
        );
    }
    assert!(e.json(&[
        "knowledge",
        "resolve",
        "--repo",
        "other.test/org/one",
        "--json"
    ])["project"]
        .is_null());
}

#[test]
fn aliases_have_no_credentials_and_conflicts_do_not_reassign() {
    let e = Env::new();
    let m = e.epic("project");
    let child = e.child(&m, "descendant");
    let sibling = e.epic("unrelated");
    e.ok(&["knowledge", "init"]);
    let remote = "https://user:discard-me@example.test/org/one.git";
    let local = "local:0123456789abcdef0123456789abcdef01234567";
    for _ in 0..2 {
        e.ok(&[
            "knowledge",
            "associate",
            "--project",
            "p",
            "--repo",
            remote,
            "--mission",
            &m,
        ]);
    }
    e.ok(&["knowledge", "associate", "--project", "p", "--repo", local]);
    assert_eq!(
        e.rows("select repo from knowledge_repos order by repo"),
        ["example.test/org/one", local]
    );
    assert_eq!(
        e.count("select count(*) from events where kind='knowledge_associated'"),
        3
    );
    let blocked = e.run(&[
        "knowledge",
        "associate",
        "--project",
        "different",
        "--repo",
        remote,
        "--mission",
        &sibling,
    ]);
    assert_ne!(blocked.code, 0);
    assert!(!blocked.stderr.contains("discard-me"));
    for (id, project) in [(&m, Some("p")), (&child, Some("p")), (&sibling, None)] {
        assert_eq!(
            e.json(&["knowledge", "resolve", "--mission", id, "--json"])["project"].as_str(),
            project
        );
    }
    assert_eq!(
        e.json(&["knowledge", "resolve", "--repo", local, "--json"])["project"],
        "p"
    );
    for unknown in ["/clone/org/one", "", "git@other.test:org/one.git"] {
        assert!(
            e.json(&["knowledge", "resolve", "--repo", unknown, "--json"])["project"].is_null()
        );
    }
}

#[test]
fn conflicting_mission_ancestry_fails_closed() {
    let e = Env::new();
    let root = e.epic("root");
    let child = e.child(&root, "child");
    e.ok(&["knowledge", "init"]);
    for (project, id) in [("a", &root), ("b", &child)] {
        e.ok(&[
            "knowledge",
            "associate",
            "--project",
            project,
            "--mission",
            id,
        ]);
    }
    assert!(e.json(&["knowledge", "resolve", "--mission", &child, "--json"])["project"].is_null());
}
