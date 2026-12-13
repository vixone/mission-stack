mod common;

use mx::store::Store;
use tempfile::TempDir;

fn tmp_db() -> (TempDir, std::path::PathBuf) {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("mx.db");
    (dir, path)
}

#[test]
fn empty_home_never_creates_a_store_in_the_working_directory() {
    let dir = tempfile::tempdir().unwrap();
    let profile = dir.path().join("User 翠");
    std::fs::create_dir(&profile).unwrap();
    let result = std::process::Command::new(env!("CARGO_BIN_EXE_mx"))
        .current_dir(dir.path())
        .env_remove("MX_DB")
        .env_remove("MX_BACKUP_DIR")
        .env("HOME", "")
        .env("USERPROFILE", &profile)
        .args(["create", "local only", "--silent"])
        .output()
        .unwrap();
    assert!(!dir.path().join(".missions").exists());
    assert_eq!(result.status.success(), cfg!(windows), "{result:?}");
    assert_eq!(profile.join(".missions/mx.db").is_file(), cfg!(windows));
}

#[test]
fn open_creates_schema_v1() {
    let (_dir, path) = tmp_db();
    let store = Store::open(&path).unwrap();
    assert!(path.exists());

    let conn = store.conn();
    let version: String = conn
        .query_row("select value from meta where key='schema_version'", [], |r| r.get(0))
        .unwrap();
    assert_eq!(version, "1");

    let mode: String = conn.query_row("pragma journal_mode", [], |r| r.get(0)).unwrap();
    assert_eq!(mode, "wal");

    let fk: i64 = conn.query_row("pragma foreign_keys", [], |r| r.get(0)).unwrap();
    assert_eq!(fk, 1);
}

#[test]
fn open_is_idempotent() {
    let (_dir, path) = tmp_db();
    drop(Store::open(&path).unwrap());
    let store = Store::open(&path).unwrap();
    let n: i64 = store
        .conn()
        .query_row("select count(*) from meta where key='schema_version'", [], |r| r.get(0))
        .unwrap();
    assert_eq!(n, 1);
}

#[test]
fn open_rejects_newer_schema() {
    let (_dir, path) = tmp_db();
    {
        let store = Store::open(&path).unwrap();
        store
            .conn()
            .execute("update meta set value='3' where key='schema_version'", [])
            .unwrap();
    }
    let err = Store::open(&path).err().expect("newer schema must be rejected");
    assert!(
        format!("{err:#}").contains("schema_version 3"),
        "unexpected error: {err:#}"
    );
}

#[test]
fn write_commits_and_rolls_back() {
    let (_dir, path) = tmp_db();
    let mut store = Store::open(&path).unwrap();
    store
        .write(|tx| {
            tx.execute("insert into meta(key, value) values('k1', 'v1')", [])?;
            Ok(())
        })
        .unwrap();
    let failed: anyhow::Result<()> = store.write(|tx| {
        tx.execute("insert into meta(key, value) values('k2', 'v2')", [])?;
        anyhow::bail!("boom")
    });
    assert!(failed.is_err());

    let keys: Vec<String> = {
        let conn = store.conn();
        let mut stmt = conn
            .prepare("select key from meta where key in ('k1','k2') order by key")
            .unwrap();
        stmt.query_map([], |r| r.get(0)).unwrap().map(|r| r.unwrap()).collect()
    };
    assert_eq!(keys, vec!["k1".to_string()]);
}

#[test]
fn rejects_unsupported_older_schema() {
    let (_dir, path) = tmp_db();
    Store::open(&path)
        .unwrap()
        .conn()
        .execute("update meta set value='0' where key='schema_version'", [])
        .unwrap();
    assert!(Store::open(&path).is_err());
}

#[test]
fn rust_reader_opens_real_v1_and_v2_without_changing_legacy_data() {
    let (_dir, path) = tmp_db();
    let store = Store::open(&path).unwrap();
    let conn = store.conn();
    conn.execute(
        "insert into issues(id,title,created_at,updated_at) values ('i','Issue','','')",
        [],
    )
    .unwrap();
    conn.execute("insert into memories values ('m','Lesson','','')", [])
        .unwrap();
    drop(store);
    for version in [1, 2] {
        let store = Store::open_read_only(&path).unwrap();
        let (actual, title, text): (String, String, String) = store.conn().query_row(
            "select (select value from meta where key='schema_version'), (select title from issues), (select text from memories)", [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        ).unwrap();
        assert_eq!(
            (actual, title.as_str(), text.as_str()),
            (version.to_string(), "Issue", "Lesson")
        );
        assert!(store.conn().execute("delete from issues", []).is_err());
        if version == 1 {
            // Apply the production DDL to the legacy fixture, without touching
            // the new read-only connection's settings or permissions.
            let conn = rusqlite::Connection::open(&path).unwrap();
            conn.execute_batch(include_str!("../src/knowledge.sql")).unwrap();
            conn.execute("update meta set value='2' where key='schema_version'", []).unwrap();
        }
    }
}

#[test]
fn read_only_cli_rejects_missing_malformed_and_future_versions_without_writing() {
    let e = common::Env::new();
    let args = ["knowledge", "resolve", "--repo", "git.example/a/b", "--json"];
    assert_ne!(e.run(&args).code, 0);
    assert!(!e.db.exists());
    e.epic("legacy row");
    e.ok(&["knowledge", "init"]);
    for value in ["3", "oops", "02"] {
        e.exec(&format!("update meta set value='{value}' where key='schema_version'"));
        assert_ne!(e.run(&args).code, 0, "accepted {value}");
        assert_eq!(e.scalar("select value from meta where key='schema_version'"), value);
    }
    e.exec("delete from meta where key='schema_version'");
    assert_ne!(e.run(&args).code, 0);
    assert_eq!(e.count("select count(*) from meta where key='schema_version'"), 0);
    e.exec("drop table meta");
    assert_ne!(e.run(&args).code, 0);
    assert_eq!(e.count("select count(*) from sqlite_schema where name='meta'"), 0);
    assert_eq!(e.count("select count(*) from issues"), 1);
}
