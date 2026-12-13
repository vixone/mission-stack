//! Derived state only. A writer prepares a private replacement while readers
//! use the published snapshot. No path here is shared with the Go index or its sidecars.
use super::{domains::Registry, lessons, lookup, semantic, Connection, Context, Result, Value};
use crate::{knowledge_export, store::Store};
use anyhow::ensure;
use rusqlite::OpenFlags;
use sha2::{Digest, Sha256};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, Write};
use std::path::{Path, PathBuf};

const SCHEMA: &str = "
    PRAGMA application_id=1297633841;
    CREATE TABLE registry(snapshot BLOB NOT NULL) STRICT;
    CREATE TABLE seal(generation TEXT NOT NULL, checked_at TEXT NOT NULL, postings TEXT NOT NULL) STRICT;
    CREATE TABLE item(seq INTEGER PRIMARY KEY, section TEXT NOT NULL, payload TEXT NOT NULL,
        project TEXT, key TEXT, body TEXT NOT NULL) STRICT;
    CREATE VIRTUAL TABLE search USING fts5(body, content='item', content_rowid='seq',
        tokenize='porter unicode61');
    CREATE TRIGGER remove_item AFTER DELETE ON item BEGIN
        INSERT INTO search(search,rowid,body) VALUES('delete',old.seq,old.body);
    END;
    CREATE TRIGGER add_item AFTER INSERT ON item BEGIN
        INSERT INTO search(rowid,body) VALUES(new.seq,new.body);
    END;";

pub(super) fn directory(store: &Store) -> Result<PathBuf> {
    Ok(directory_for(&store.path().canonicalize()?))
}

fn directory_for(path: &Path) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(".memory-rust-v1");
    name.into()
}

fn check_directory(dir: &Path) -> Result<()> {
    let meta = dir.symlink_metadata()?;
    ensure!(meta.is_dir(), "invalid memory index directory");
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let parent = dir.parent().context("missing index parent")?.metadata()?;
        let uid = rustix::process::geteuid().as_raw();
        ensure!(
            parent.uid() == uid && parent.mode() & 0o022 == 0,
            "memory index requires an owned, non-shared store directory"
        );
        ensure!(
            meta.uid() == uid && meta.mode() & 0o077 == 0,
            "memory index directory is not private"
        );
    }
    Ok(())
}

fn private_file(path: &Path) -> Result<()> {
    let meta = path.symlink_metadata()?;
    ensure!(meta.is_file(), "not a regular index file");
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        ensure!(
            meta.uid() == rustix::process::geteuid().as_raw()
                && meta.nlink() == 1
                && meta.mode() & 0o077 == 0,
            "unsafe memory index file"
        );
    }
    Ok(())
}

fn no_sidecars(path: &Path) -> Result<()> {
    for suffix in ["-wal", "-shm", "-journal"] {
        let mut name = path.as_os_str().to_owned();
        name.push(suffix);
        ensure!(
            matches!(fs::symlink_metadata(name), Err(e) if e.kind()==std::io::ErrorKind::NotFound),
            "unexpected index sidecar"
        );
    }
    Ok(())
}

pub(super) fn open(dir: &Path) -> Result<Connection> {
    check_directory(dir)?;
    let path = dir.join("index.db");
    private_file(&path)?;
    no_sidecars(&path)?;
    let db = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )?;
    ensure!(
        db.query_row("PRAGMA application_id", [], |r| r.get::<_, i64>(0))? == 1297633841,
        "not a Rust memory index"
    );
    Ok(db)
}

pub(super) fn seal(db: &Connection) -> Result<(String, String, String)> {
    Ok(
        db.query_row("SELECT generation,checked_at,postings FROM seal", [], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?))
        })?,
    )
}

// FTS5 external-content counts reflect item, not the actual posting lists.
// Hash the shadow tables so a missing posting cannot silently suppress a hit.
fn postings(db: &Connection) -> Result<String> {
    let mut hash = Sha256::new();
    for sql in [
        "SELECT snapshot FROM registry",
        "SELECT id,block FROM search_data ORDER BY id",
        "SELECT segid,term,pgno FROM search_idx ORDER BY segid,term",
        "SELECT id,sz FROM search_docsize ORDER BY id",
        "SELECT k,v FROM search_config ORDER BY k",
    ] {
        hash.update(sql);
        let mut stmt = db.prepare(sql)?;
        let columns = stmt.column_count();
        let mut rows = stmt.query([])?;
        while let Some(row) = rows.next()? {
            for i in 0..columns {
                let v = row.get_ref(i)?;
                if let rusqlite::types::ValueRef::Integer(n) = v {
                    hash.update([0]);
                    hash.update(n.to_be_bytes());
                } else {
                    let bytes = v.as_bytes()?;
                    hash.update([1]);
                    hash.update((bytes.len() as u64).to_be_bytes());
                    hash.update(bytes);
                }
            }
        }
    }
    Ok(format!("{:x}", hash.finalize()))
}

fn check_row(row: &rusqlite::Row<'_>, count: i64, section: &str, value: &Value) -> Result<()> {
    let (project, key, body) = lookup::fields(section, value)?;
    ensure!(
        row.get::<_, i64>(0)? == count
            && project == row.get_ref(3)?.as_str_or_null()?
            && key.as_deref() == row.get_ref(4)?.as_str_or_null()?
            && body == row.get_ref(5)?.as_str()?,
        "invalid memory projection"
    );
    Ok(())
}

const ROWS: &str = "SELECT seq,section,payload,project,key,body FROM item ORDER BY seq";

fn stored_registry(db: &Connection) -> Result<Vec<u8>> {
    Ok(db.query_row("SELECT snapshot FROM registry", [], |row| row.get(0))?)
}

fn verify_domains(db: &Connection) -> Result<()> {
    let current = Registry::load()?;
    let raw = stored_registry(db)?;
    if current.snapshot()? != raw {
        let old = Registry::parse(&raw)?;
        let mut stmt = db.prepare("SELECT payload FROM item WHERE section='records'")?;
        let mut rows = stmt.query([])?;
        while let Some(row) = rows.next()? {
            let v = serde_json::from_str(row.get_ref(0)?.as_str()?)?;
            ensure!(
                lookup::source_domain(&current, &v) == lookup::source_domain(&old, &v),
                "memory domain classifications changed"
            );
        }
    }
    Ok(())
}

// Verify cached rows against the actual source values while streaming them.
// This avoids parsing every cached JSON payload and hashing it a second time.
pub(super) fn verify_snapshot(src: &Connection, db: &Connection) -> Result<()> {
    let (generation, _, digest) = seal(db)?;
    verify_domains(db)?;
    let mut stmt = db.prepare(ROWS)?;
    let mut rows = stmt.query([])?;
    let mut count = 0;
    let observed = knowledge_export::stream(src, |section, value, raw| {
        let row = rows.next()?.context("incomplete memory projection")?;
        ensure!(
            row.get_ref(1)?.as_str()? == section && row.get_ref(2)?.as_str()?.as_bytes() == raw,
            "stale memory projection"
        );
        count += 1;
        check_row(row, count, section, value)
    })?;
    ensure!(
        observed == generation && rows.next()?.is_none(),
        "memory index is out of date"
    );
    ensure!(
        db.query_row("PRAGMA integrity_check(1)", [], |r| r.get::<_, String>(0))? == "ok",
        "damaged memory index"
    );
    ensure!(postings(db)? == digest, "invalid memory postings");
    Ok(())
}

pub(super) fn verify(db: &Connection, expected: &str) -> Result<()> {
    verify_domains(db)?;
    verify_content(db, expected)
}

// Domain changes invalidate reads, not reusable embeddings. Reconciliation
// replaces the registry before verifying the new candidate.
fn verify_content(db: &Connection, expected: &str) -> Result<()> {
    let (generation, _, digest) = seal(db)?;
    ensure!(generation == expected, "memory index is out of date");
    ensure!(
        db.query_row("PRAGMA integrity_check(1)", [], |r| r.get::<_, String>(0))? == "ok",
        "damaged memory index"
    );
    let mut hash = knowledge_export::generation();
    let mut stmt = db.prepare(ROWS)?;
    let mut rows = stmt.query([])?;
    let mut count = 0i64;
    while let Some(row) = rows.next()? {
        count += 1;
        let section = row.get_ref(1)?.as_str()?;
        let payload = row.get_ref(2)?.as_str()?;
        hash.update(section);
        hash.update((payload.len() as u64).to_be_bytes());
        hash.update(payload);
        let value: Value = serde_json::from_str(payload)?;
        check_row(row, count, section, &value)?;
    }
    ensure!(
        format!("{:x}", hash.finalize()) == expected,
        "invalid memory generation"
    );
    ensure!(postings(db)? == digest, "invalid memory postings");
    Ok(())
}

// Only stale status --verify needs the per-key diff. Go counts each entry
// (including a change of latest revision), evidence reference and pinned
// relationship once, regardless of its position in the canonical export.
pub(super) fn pending(src: &Connection, db: &Connection) -> Result<i64> {
    let old = Registry::parse(&stored_registry(db)?)?;
    let current = Registry::load()?;
    db.execute_batch(
        "CREATE TEMP TABLE items(side INTEGER,k TEXT,p TEXT,d TEXT,
        PRIMARY KEY(side,k)) WITHOUT ROWID",
    )?;
    let mut add = db.prepare("INSERT INTO items VALUES(?,?,?,?)")?;
    let mut cached = db.prepare("SELECT key,payload FROM item WHERE key IS NOT NULL")?;
    let mut rows = cached.query([])?;
    while let Some(row) = rows.next()? {
        let key = row.get_ref(0)?.as_str()?;
        let p = row.get_ref(1)?.as_str()?;
        let v = serde_json::from_str(p)?;
        let d = if key.starts_with("knowledge:") {
            ""
        } else {
            lookup::source_domain(&old, &v)
        };
        add.execute((0, key, p, d))?;
    }
    knowledge_export::stream(src, |section, value, raw| {
        if let (_, Some(key), _) = lookup::fields(section, value)? {
            let d = if section == "records" {
                lookup::source_domain(&current, value)
            } else {
                ""
            };
            add.execute((1, key, std::str::from_utf8(raw)?, d))?;
        }
        Ok(())
    })?;
    // A deleted source can also change the domain inherited by a revision.
    let n = db.query_row(
        "
        WITH checks(side,k,kind,id,target,v) AS (
            SELECT i.side,i.k,'entry','','',json_array(i.p,
                CASE WHEN i.k LIKE 'knowledge:%' THEN
                    (i.p->>'revision')=max(i.p->>'revision') OVER
                    (PARTITION BY i.side,i.k LIKE 'knowledge:%',i.p->>'id')
                    ELSE 0 END,
                coalesce(nullif(i.d,''),nullif(i.p->>'domain',''),
                    (SELECT s.d FROM json_each(i.p,'$.sources') ref
                     JOIN items s ON s.side=i.side AND s.k=ref.value->>'id'
                     WHERE s.d!='' ORDER BY ref.key LIMIT 1),''))
                FROM items i
            UNION ALL
            SELECT side,k,'ref',j.value->>'id','',j.value->>'hash'
                FROM items,json_each(p,'$.sources') j
            UNION ALL
            SELECT side,k,'edge',j.value->>'type',j.value->>'target',j.value->>'target_revision'
                FROM items,json_each(p,'$.relationships') j
        )
        SELECT count(*) FROM (SELECT 1 FROM checks GROUP BY k,kind,id,target
            HAVING count(DISTINCT side) != 2 OR min(v) IS NOT max(v))",
        [],
        |row| row.get::<_, i64>(0),
    )?;
    Ok(n.max(1))
}

fn project(src: &Connection, db: &Connection, fresh: bool) -> Result<String> {
    if fresh {
        db.execute_batch(SCHEMA)?;
        db.execute_batch(lookup::INDEXES)?;
        db.execute_batch(semantic::SCHEMA)?;
    }
    db.execute("DELETE FROM registry", [])?;
    db.execute(
        "INSERT INTO registry VALUES(?)",
        [Registry::load()?.snapshot()?],
    )?;
    let mut unchanged = db.prepare("SELECT 1 FROM item WHERE seq=? AND section=? AND payload=?")?;
    let mut remove = db.prepare("DELETE FROM item WHERE seq=? OR key=?")?;
    let mut insert = db.prepare("INSERT INTO item VALUES(?,?,?,?,?,?)")?;
    let mut count = 0i64;
    let generation = knowledge_export::stream(src, |section, value, raw| {
        count += 1;
        let payload = std::str::from_utf8(raw)?;
        if !fresh && unchanged.exists((count, section, payload))? {
            return Ok(());
        }
        let (project, key, body) = lookup::fields(section, value)?;
        if !fresh {
            remove.execute((count, &key))?;
        }
        insert.execute((count, section, payload, project, key, body))?;
        Ok(())
    })?;
    db.execute("DELETE FROM item WHERE seq>?", [count])?;
    Ok(generation)
}

pub(super) fn fallback(src: &Connection) -> Result<Connection> {
    // SQLite's temporary database can spill to disk, and is deleted on close.
    let mut db = Connection::open("")?;
    let tx = db.transaction()?;
    project(src, &tx, true)?;
    tx.commit()?;
    Ok(db)
}

fn private_options() -> OpenOptions {
    let mut options = OpenOptions::new();
    options.read(true).write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options
}

struct Candidate(PathBuf);

// Only recover a stage identified by the previous exclusive writer.
// Never glob the directory: even a matching filename could be unrelated.
const MARKER: &[u8] = b"mx-stage-v1:";
fn stage_path(dir: &Path, nonce: u64) -> PathBuf {
    dir.join(format!("candidate-{nonce:016x}.db"))
}

impl Candidate {
    fn create(dir: &Path, lock: &mut File) -> Result<(Self, File)> {
        let nonce = rand::random::<u64>();
        let path = stage_path(dir, nonce);
        no_sidecars(&path)?;
        ensure!(!path.try_exists()?, "stage path already exists");
        lock.rewind()?;
        lock.write_all(MARKER)?;
        lock.write_all(&nonce.to_be_bytes())?;
        lock.sync_all()?;
        let file = private_options().open(&path)?;
        Ok((Self(path), file))
    }

    fn publish(self, target: &Path, lock: &File) -> Result<()> {
        let dir = target.parent().context("missing target parent")?;
        check_directory(dir)?;
        no_sidecars(&self.0)?;
        no_sidecars(target)?;
        let published = fs::rename(&self.0, target);
        #[cfg(windows)]
        if let Err(err) = &published {
            // SQLite readers need not grant FILE_SHARE_DELETE. Never unlink first.
            if matches!(err.raw_os_error(), Some(5 | 32)) {
                return published.context(
                    "index replacement denied; check permissions or retry after readers close",
                );
            }
        }
        published?;
        #[cfg(unix)]
        File::open(dir)
            .and_then(|d| d.sync_all())
            .context("index published but directory sync failed; durability uncertain")?;
        lock.set_len(0)
            .context("index published but staging marker cleanup failed")?;
        Ok(())
    }
}

fn recover_stage(dir: &Path, lock: &mut File) -> Result<()> {
    let mut marker = Vec::new();
    lock.take((MARKER.len() + 9) as u64)
        .read_to_end(&mut marker)?;
    if marker.is_empty() {
        return Ok(());
    }
    if marker.len() == MARKER.len() + 8 && marker.starts_with(MARKER) {
        let nonce = u64::from_be_bytes(marker[MARKER.len()..].try_into()?);
        let path = stage_path(dir, nonce);
        for suffix in ["-journal", "-wal", "-shm", ""] {
            let mut name = path.as_os_str().to_owned();
            name.push(suffix);
            match fs::symlink_metadata(&name) {
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                result => {
                    result?;
                }
            }
            private_file(Path::new(&name))?;
            fs::remove_file(name)?;
        }
    } else {
        ensure!(
            marker.len() < MARKER.len() + 8
                && (MARKER.starts_with(&marker) || marker.starts_with(MARKER)),
            "unrecognized memory writer marker"
        );
    }
    lock.set_len(0)?;
    Ok(())
}

impl Drop for Candidate {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

// Verify against a new connection, not just data_version on a potentially
// unlinked inode. An independent writer can still commit after this snapshot;
// lookup always compares its own current generation before serving.
pub(super) fn confirm(store: &Store, generation: &str) -> Result<()> {
    let current = Store::open_read_only(store.path())?;
    let read = current.conn().unchecked_transaction()?;
    crate::cmd_knowledge::require_v2(&read)?;
    lookup::validate_source(&read)?;
    ensure!(
        knowledge_export::stream(&read, |_, _, _| Ok(()))? == generation,
        "mx changed during index verification; retry"
    );
    Ok(())
}

fn writer(dir: &Path) -> Result<File> {
    #[cfg(unix)]
    let created = {
        use std::os::unix::fs::DirBuilderExt;
        fs::DirBuilder::new().mode(0o700).create(dir)
    };
    #[cfg(not(unix))]
    let created = fs::create_dir(dir);
    if let Err(e) = created {
        if e.kind() != std::io::ErrorKind::AlreadyExists {
            return Err(e.into());
        }
    }
    check_directory(dir)?;
    let lock_path = dir.join("writer");
    let mut lock = match private_options().open(&lock_path) {
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
            private_file(&lock_path)?;
            OpenOptions::new().read(true).write(true).open(&lock_path)?
        }
        other => other?,
    };
    lock.try_lock().context("memory writer already active")?;
    recover_stage(dir, &mut lock)?;
    Ok(lock)
}

pub(super) fn publish(store: &Store, dir: &Path, rebuild: bool, no_model: bool) -> Result<Value> {
    crate::cmd_knowledge::require_v2(store.conn())?;
    let mut lock = writer(dir)?;
    let target = dir.join("index.db");
    no_sidecars(&target)?;
    let exists = match fs::symlink_metadata(&target) {
        Ok(_) => {
            // Never replace an unrelated file, even if its mode is private.
            open(dir).context("cannot identify the existing Rust memory index")?;
            true
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => false,
        Err(e) => return Err(e.into()),
    };
    let (candidate, mut file) = Candidate::create(dir, &mut lock)?;
    let mut fresh = true;
    if exists && !rebuild {
        if let Ok(old) = open(dir) {
            if seal(&old).and_then(|s| verify_content(&old, &s.0)).is_ok() {
                std::io::copy(&mut File::open(&target)?, &mut file)?;
                fresh = false;
            }
        }
    }
    let src = store.conn();
    let version = || src.query_row("PRAGMA data_version", [], |r| r.get::<_, i64>(0));
    let before = version()?;
    let read = src.unchecked_transaction()?;
    crate::cmd_knowledge::require_v2(&read)?;
    lookup::validate_source(&read)?;
    let mut db = Connection::open_with_flags(
        &candidate.0,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )?;
    let tx = db.transaction()?;
    let generation = project(&read, &tx, fresh)?;
    read.commit()?;
    let vectors = semantic::reconcile(&tx, no_model)?;
    let lesson_vectors = lessons::reconcile(&tx, no_model)?;
    tx.execute(
        "INSERT INTO search(search,rank) VALUES('integrity-check',1)",
        [],
    )?;
    tx.execute("DELETE FROM seal", [])?;
    tx.commit()?;
    // FTS5 can flush its totals (search_data row 1) at commit, even after
    // integrity-check. Seal the committed bytes while the stage is private.
    let checked = crate::store::now_rfc3339();
    db.execute(
        "INSERT INTO seal VALUES(?,?,?)",
        (&generation, &checked, postings(&db)?),
    )?;
    verify(&db, &generation)?;
    db.close().map_err(|(_, e)| e)?;
    file.sync_all()?;
    drop(file);
    confirm(store, &generation)?;
    ensure!(
        version()? == before && directory(store)? == dir,
        "mx changed during index build; retry"
    );
    candidate.publish(&target, &lock)?;
    let mut report = super::status(&generation, &generation, &checked, true, vectors);
    report["lesson_vectors"] = lesson_vectors;
    Ok(report)
}
