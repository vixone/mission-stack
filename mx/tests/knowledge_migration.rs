mod common;
use common::Env;

#[test]
fn knowledge_upgrade_is_explicit() {
    let e = Env::new();
    let id = e.epic("Keep");
    e.ok(&["list"]);
    assert_eq!(
        e.scalar("select value from meta where key='schema_version'"),
        "1"
    );
    let first = e.json(&["knowledge", "init", "--json"]);
    assert_eq!(first["schema_version"], 2);
    assert!(std::path::Path::new(first["backup"].as_str().unwrap()).is_file());
    let again = e.json(&["knowledge", "init", "--json"]);
    assert!(again["backup"].is_null());
    assert_eq!(
        e.scalar("select value from meta where key='schema_version'"),
        "2"
    );
    e.ok(&["show", &id]);
}

#[test]
fn concurrent_init_makes_one_backup() {
    let e = Env::new();
    let (a, b) = std::thread::scope(|s| {
        let init = || e.json(&["knowledge", "init", "--json"]);
        let first = s.spawn(init);
        let second = s.spawn(init);
        (first.join().unwrap(), second.join().unwrap())
    });
    assert_ne!(a["backup"].is_null(), b["backup"].is_null());
}

#[test]
fn failed_backup_or_ddl_leaves_v1_unchanged() {
    let e = Env::new();
    e.ok(&["list"]);
    std::fs::write(e.backup_dir(), "not a directory").unwrap();
    let init = || e.run(&["knowledge", "init", "--json"]);
    assert!(init().stderr.contains("recovery backup directory"));
    assert_eq!(
        e.scalar("select value from meta where key='schema_version'"),
        "1"
    );
    std::fs::remove_file(e.backup_dir()).unwrap();

    // Force a failure at the last DDL step, after the other tables were created.
    e.exec("create table knowledge_work (collision int)");
    let failed = init();
    assert_ne!(failed.code, 0);
    assert!(failed.stderr.contains("recovery backup:"));
    assert_eq!(
        e.count("select count(*) from sqlite_schema where name like 'knowledge_%'"),
        1
    );
    assert_eq!(
        e.scalar("select value from meta where key='schema_version'"),
        "1"
    );
    e.exec("drop table knowledge_work");
    e.ok(&["knowledge", "init"]);
    assert_eq!(std::fs::read_dir(e.backup_dir()).unwrap().count(), 2);
}

#[test]
fn recovery_backup_restores_all_legacy_rows_including_wal() {
    use rusqlite::Connection;

    let e = Env::new();
    let epic = e.epic("Keep");
    let hold_wal = Connection::open(&e.db).unwrap();
    hold_wal.execute_batch("select * from issues").unwrap();
    let child = e.child(&epic, "In WAL");
    e.ok(&["comment", &child, "Evidence"]);
    e.ok(&["remember", "Evidence", "--key", "test-evidence"]);
    assert!(e.db.with_extension("db-wal").metadata().unwrap().len() > 0);
    let legacy = e.ok(&["export", "--json"]);
    let backup = e.json(&["knowledge", "init", "--json"]);
    let path = backup["backup"].as_str().unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            std::fs::metadata(path).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }
    let restored = Env::new();
    std::fs::copy(path, &restored.db).unwrap();
    assert_eq!(restored.ok(&["export", "--json"]), legacy);
    assert_eq!(e.ok(&["export", "--json"]), legacy);
    assert_eq!(
        restored.scalar("select value from meta where key='schema_version'"),
        "1"
    );
    assert_eq!(restored.scalar("pragma integrity_check"), "ok");
    hold_wal
        .execute(
            "attach database ?1 as restored",
            [restored.db.to_str().unwrap()],
        )
        .unwrap();
    for table in ["issues", "comments", "deps", "labels", "memories", "events"] {
        for (left, right) in [("main", "restored"), ("restored", "main")] {
            let sql = format!("select count(*) from (select * from {left}.{table} except select * from {right}.{table})");
            assert_eq!(
                hold_wal
                    .query_row(&sql, [], |r| r.get::<_, i64>(0))
                    .unwrap(),
                0,
                "{table}"
            );
        }
    }
    if let Some(old_mx) = std::env::var_os("MX_TEST_V1_BIN") {
        let old = std::process::Command::new(old_mx)
            .args(["show", &child, "--json"])
            .env("HOME", restored.db.parent().unwrap())
            .env("MX_DB", &restored.db)
            .env("MX_BACKUP_DIR", restored.backup_dir())
            .output()
            .unwrap();
        assert!(
            old.status.success(),
            "{}",
            String::from_utf8_lossy(&old.stderr)
        );
        assert!(String::from_utf8_lossy(&old.stdout).contains("In WAL"));
    }
}
