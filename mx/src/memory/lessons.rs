//! Raw lessons use keyed passages, never the guidance projection. The index
//! already contains the archive text, so only store vectors and integrity data.
use super::{duplicate, semantic};
use crate::store::Store;
use anyhow::{ensure, Context, Result};
use rusqlite::Connection;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS lesson_vectors(
    key TEXT PRIMARY KEY, vector BLOB NOT NULL CHECK(length(vector)=3072),
    checksum TEXT NOT NULL, binding TEXT NOT NULL
) STRICT;";

fn binding(key: &str, text: &str, checksum: &str) -> String {
    let mut hash = Sha256::new();
    for field in [semantic::MODEL, key, text, checksum] {
        hash.update((field.len() as u64).to_be_bytes());
        hash.update(field);
    }
    format!("{:x}", hash.finalize())
}

fn decode(key: &str, text: &str, row: &rusqlite::Row<'_>) -> Result<Option<Vec<f32>>> {
    let checksum = row.get_ref("checksum")?.as_str()?;
    if binding(key, text, checksum) != row.get_ref("binding")?.as_str()? {
        return Ok(None);
    }
    Ok(semantic::decode(
        row.get_ref("vector")?.as_blob()?,
        checksum,
    ))
}

/// Walk in lockstep. Missing, extra, stale or corrupt rows anywhere (even
/// below the top five) invalidate the entire verdict.
pub(super) fn visit(
    src: &Connection,
    db: &Connection,
    mut score: impl FnMut(&str, &str, &[f32]),
) -> Result<()> {
    let mut source = src.prepare("SELECT key,text FROM memories ORDER BY key COLLATE BINARY")?;
    let mut cached = db.prepare(
        "SELECT key,vector,checksum,binding FROM lesson_vectors ORDER BY key COLLATE BINARY",
    )?;
    let mut memories = source.query([])?;
    let mut vectors = cached.query([])?;
    while let Some(row) = memories.next()? {
        let key = row.get_ref(0)?.as_str()?;
        let text = row.get_ref(1)?.as_str()?;
        let vector = vectors.next()?.context("incomplete lesson coverage")?;
        ensure!(key == vector.get_ref(0)?.as_str()?, "stale lesson coverage");
        let v = decode(key, text, vector)?.context("stale or damaged lesson vector")?;
        score(key, text, &v);
    }
    ensure!(vectors.next()?.is_none(), "obsolete lesson vectors");
    Ok(())
}

pub(super) fn check(
    store: &Store,
    db: &Connection,
    text: &str,
    key: Option<&str>,
) -> Result<Value> {
    ensure!(!text.trim().is_empty(), "empty lesson text");
    let src = store.conn().unchecked_transaction()?;
    crate::cmd_knowledge::require_v2(&src)?;
    visit(&src, db, |_, _, _| {}).context("invalid lesson coverage; run mx memory reconcile")?;
    let resolved = crate::cmd_memory::resolved_key(text, key);
    let explicit = key.is_some_and(|k| !k.trim().is_empty());
    let exact = !resolved.is_empty()
        && src
            .prepare("SELECT 1 FROM memories WHERE key=?")?
            .exists([&resolved])?;
    src.commit()?;
    // Unkeyed previews use the original passage, but detect collisions with
    // the default slug that mx remember would write.
    let input = if explicit {
        format!("{resolved}: {text}")
    } else {
        text.to_owned()
    };
    let vectors = semantic::passages(&[&input])?;
    let [query] = vectors.as_slice() else {
        anyhow::bail!("invalid passage count");
    };
    // Reopen after inference to catch source replacement. Ranking checks the
    // bindings again, and the version fence catches commits during that scan.
    let latest = Store::open_read_only(store.path())?;
    stable_read(latest.conn(), |read| {
        crate::cmd_knowledge::require_v2(read)?;
        duplicate::check(
            read,
            db,
            query,
            if explicit || exact { &resolved } else { "" },
        )
    })
    .context("lesson comparison failed; reconcile and retry")
}

fn stable_read<T>(src: &Connection, compare: impl FnOnce(&Connection) -> Result<T>) -> Result<T> {
    let version = || src.query_row("PRAGMA data_version", [], |row| row.get::<_, i64>(0));
    let before = version()?;
    let read = src.unchecked_transaction()?;
    let result = compare(&read)?;
    read.commit()?;
    ensure!(version()? == before, "mx changed during lesson comparison");
    Ok(result)
}

fn scan(db: &Connection, repair: bool, embed: bool) -> Result<Value> {
    // Use the canonical projection built by this transaction. Never hold a
    // source read lock while waiting for inference.
    // Strip the ASCII prefix as bytes: SQLite text substr stops at an embedded NUL.
    let mut stmt = db.prepare(
        "SELECT i.key,i.payload,v.key,v.vector,v.checksum,v.binding
         FROM item i LEFT JOIN lesson_vectors v
           ON v.key=CAST(substr(CAST(i.key AS BLOB),8) AS TEXT)
         WHERE i.section='records' AND i.key GLOB 'lesson:*' ORDER BY i.key",
    )?;
    let mut rows = stmt.query([])?;
    let (mut total, mut present) = (0, 0);
    let mut batch = Vec::new();
    let mut stale = Vec::new();
    while let Some(row) = rows.next()? {
        total += 1;
        let key = row
            .get_ref(0)?
            .as_str()?
            .strip_prefix("lesson:")
            .context("invalid lesson ID")?;
        let payload: Value = serde_json::from_str(row.get_ref(1)?.as_str()?)?;
        let text = payload["text"].as_str().context("missing lesson text")?;
        if row.get_ref(2)?.as_str_or_null()?.is_some() {
            if decode(key, text, row)?.is_some() {
                present += 1;
                continue;
            }
            stale.push(key.to_owned());
        }
        if embed && batch.len() < semantic::BATCH {
            batch.push((key.to_owned(), text.to_owned()));
        }
    }
    drop(rows);
    if repair {
        db.execute(
            "DELETE FROM lesson_vectors WHERE NOT EXISTS (
            SELECT 1 FROM item WHERE item.key='lesson:'||lesson_vectors.key AND section='records')",
            [],
        )?;
        let mut delete = db.prepare("DELETE FROM lesson_vectors WHERE key=?")?;
        for key in stale {
            delete.execute([key])?;
        }
    }
    let count: usize = db.query_row("SELECT count(*) FROM lesson_vectors", [], |r| r.get(0))?;
    if count != present {
        return Ok(json!({"state":"invalid","present":present,"pending":total-present}));
    }
    if !batch.is_empty() {
        let passages: Vec<_> = batch
            .iter()
            .map(|(key, text)| format!("{key}: {text}"))
            .collect();
        let texts: Vec<_> = passages.iter().map(String::as_str).collect();
        let vectors = semantic::passages(&texts)?;
        ensure!(batch.len() == vectors.len(), "incomplete embedding batch");
        let mut insert = db.prepare("INSERT INTO lesson_vectors VALUES(?,?,?,?)")?;
        for ((key, text), vector) in batch.into_iter().zip(vectors) {
            let raw: Vec<u8> = vector.into_iter().flat_map(f32::to_le_bytes).collect();
            let checksum = format!("{:x}", Sha256::digest(&raw));
            insert.execute((&key, raw, &checksum, binding(&key, &text, &checksum)))?;
            present += 1;
        }
    }
    Ok(semantic::vector_status(total, present))
}

pub(super) fn status(db: &Connection) -> Result<Value> {
    scan(db, false, false).or_else(|_| {
        let pending: usize = db.query_row(
            "SELECT count(*) FROM item WHERE section='records' AND key GLOB 'lesson:*'",
            [],
            |r| r.get(0),
        )?;
        Ok(json!({"state":"invalid","present":0,"pending":pending}))
    })
}

pub(super) fn reconcile(db: &Connection, no_model: bool) -> Result<Value> {
    db.execute_batch(SCHEMA)?;
    scan(db, true, !no_model && semantic::available())
}

#[cfg(test)]
#[test]
fn concurrent_commit_invalidates_comparison() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("store.db");
    let src = Connection::open(&path).unwrap();
    src.execute_batch("PRAGMA journal_mode=WAL; CREATE TABLE memories(key TEXT)")
        .unwrap();
    let writer = Connection::open(&path).unwrap();
    let result = stable_read(&src, |snapshot| {
        assert!(!snapshot.prepare("SELECT 1 FROM memories")?.exists([])?);
        writer.execute("INSERT INTO memories VALUES('new')", [])?;
        Ok("none")
    });
    assert!(result
        .unwrap_err()
        .to_string()
        .contains("changed during lesson comparison"));
}

#[test]
fn imported_nul_key_preserves_vector_coverage() {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch(SCHEMA).unwrap();
    db.execute_batch(
        "CREATE TABLE memories(key TEXT, text TEXT);
        CREATE TABLE item(section TEXT, key TEXT, payload TEXT);",
    )
    .unwrap();
    let key = "alpha\0beta";
    let raw = 1.0_f32.to_le_bytes().repeat(768);
    seed(&db, key, &raw);
    db.execute(
        "INSERT INTO item SELECT 'records','lesson:'||key,json_object('text',text) FROM memories",
        [],
    )
    .unwrap();
    let expected = json!({"present":1,"pending":0,"state":"ready"});
    assert_eq!(reconcile(&db, true).unwrap(), expected);
    assert_eq!(status(&db).unwrap(), expected);
    visit(&db, &db, |_, _, _| {}).unwrap();
}

#[cfg(test)]
pub(super) fn seed(db: &Connection, key: &str, raw: &[u8]) {
    let text = "stored lesson\nsecond line";
    let checksum = format!("{:x}", Sha256::digest(raw));
    db.execute("INSERT INTO memories VALUES(?,?)", (key, text))
        .unwrap();
    db.execute(
        "INSERT INTO lesson_vectors VALUES(?,?,?,?)",
        (key, raw, &checksum, binding(key, text, &checksum)),
    )
    .unwrap();
}
