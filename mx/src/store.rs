//! SQLite store. mx is the only writer; Pi extensions read
//! the same file. WAL lets readers run while a write is in flight.

use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::{bail, Context, Result};
use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior};

/// Schema version this binary writes and understands.
pub const SCHEMA_VERSION: i64 = 2;
const BASE_SCHEMA_VERSION: i64 = 1;

const SCHEMA_SQL: &str = include_str!("schema.sql");

pub struct Store {
    conn: Connection,
    path: PathBuf,
}

/// Match Pi's HOME override, including when a Windows shell also sets USERPROFILE.
pub(crate) fn profile_dir() -> Option<PathBuf> {
    let home = std::env::var_os("HOME").filter(|p| !p.is_empty());
    #[cfg(windows)]
    let home = home.or_else(|| std::env::var_os("USERPROFILE").filter(|p| !p.is_empty()));
    home.map(PathBuf::from)
}

/// `MX_DB` if set and non-empty, else `~/.missions/mx.db`.
pub fn default_path() -> Result<PathBuf> {
    if let Some(p) = std::env::var_os("MX_DB").filter(|p| !p.is_empty()) {
        return Ok(PathBuf::from(p));
    }
    let home = profile_dir().context("no home directory; set MX_DB explicitly")?;
    Ok(home.join(".missions").join("mx.db"))
}

impl Store {
    /// Open (and on first use create) the store at `path`.
    pub fn open(path: &Path) -> Result<Self> {
        if let Some(dir) = path.parent().filter(|d| !d.as_os_str().is_empty()) {
            std::fs::create_dir_all(dir)
                .with_context(|| format!("create {}", dir.display()))?;
        }
        let conn = Connection::open(path).with_context(|| format!("open {}", path.display()))?;
        conn.busy_timeout(Duration::from_millis(5000))?;
        // Do not change the journal mode of an existing or unsupported store.
        if schema_version(&conn)?.is_none() {
            let mode = enable_wal(&conn).context("enable WAL for new store")?;
            if !mode.eq_ignore_ascii_case("wal") {
                bail!("{}: could not enable WAL (journal_mode={mode})", path.display());
            }
        }
        conn.pragma_update(None, "foreign_keys", "ON")?;

        let mut store = Store { conn, path: path.to_path_buf() };
        store.ensure_base_schema().with_context(|| format!("{}", path.display()))?;
        Ok(store)
    }

    /// Open the store at [`default_path`].
    pub fn open_default() -> Result<Self> {
        Self::open(&default_path()?)
    }

    pub fn open_read_only_default() -> Result<Self> {
        Self::open_read_only(&default_path()?)
    }

    pub fn open_read_only(path: &Path) -> Result<Self> {
        let conn = Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
            .with_context(|| format!("open {} read-only", path.display()))?;
        conn.busy_timeout(Duration::from_secs(5))?;
        check_version(schema_version(&conn)?.context("store has no schema version")?)?;
        Ok(Self { conn, path: path.to_path_buf() })
    }

    pub fn conn(&self) -> &Connection {
        &self.conn
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// `MX_BACKUP_DIR`, else `backup/` next to the db file.
    pub fn backup_dir(&self) -> PathBuf {
        if let Some(p) = std::env::var_os("MX_BACKUP_DIR").filter(|p| !p.is_empty()) {
            return PathBuf::from(p);
        }
        self.path
            .parent()
            .unwrap_or_else(|| Path::new("."))
            .join("backup")
    }

    /// Run `f` inside `BEGIN IMMEDIATE`. Commits on Ok, rolls back on Err.
    /// The first committed write of each UTC day also takes a snapshot.
    pub fn write<T>(&mut self, f: impl FnOnce(&Transaction) -> Result<T>) -> Result<T> {
        let out = self.write_no_backup(f)?;
        crate::backup::after_write(self);
        Ok(out)
    }

    /// [`Store::write`] without the daily snapshot (schema setup, import).
    pub fn write_no_backup<T>(&mut self, f: impl FnOnce(&Transaction) -> Result<T>) -> Result<T> {
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let out = f(&tx)?;
        tx.commit()?;
        Ok(out)
    }

    /// Upgrade under a reserved writer lock. The backup uses another connection
    /// so it copies committed pages, including WAL, while no writer can change them.
    pub fn init_knowledge(&mut self) -> Result<Option<PathBuf>> {
        let dir = self.backup_dir();
        let path = self.path.clone();
        let tx = self.conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let version = schema_version(&tx)?.context("store has no schema version")?;
        check_version(version)?;
        if version == SCHEMA_VERSION {
            return Ok(None);
        }
        let backup = crate::backup::before_knowledge_upgrade(&path, &dir)?;
        (|| -> Result<()> {
            tx.execute_batch(include_str!("knowledge.sql"))?;
            tx.execute("update meta set value='2' where key='schema_version'", [])?;
            tx.commit()?;
            Ok(())
        })().with_context(|| format!("knowledge upgrade failed; recovery backup: {}", backup.display()))?;
        Ok(Some(backup))
    }

    fn ensure_base_schema(&mut self) -> Result<()> {
        if let Some(v) = schema_version(&self.conn)? {
            return check_version(v);
        }
        self.write_no_backup(|tx| {
            // Re-check under the write lock: another mx may have won the race.
            if let Some(v) = schema_version(tx)? {
                return check_version(v);
            }
            tx.execute_batch(SCHEMA_SQL).context("apply schema v1")?;
            tx.execute(
                "insert into meta(key, value) values ('schema_version', ?1), ('created_at', ?2)",
                (BASE_SCHEMA_VERSION.to_string(), now_rfc3339()),
            )?;
            Ok(())
        })
    }
}

fn enable_wal(conn: &Connection) -> rusqlite::Result<String> {
    // SQLite can return BUSY immediately when two first opens change the
    // journal mode at the same time, even with a busy handler installed.
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    loop {
        let result = conn.query_row("pragma journal_mode = WAL", [], |row| row.get(0));
        match &result {
            Err(err) if err.sqlite_error_code() == Some(rusqlite::ErrorCode::DatabaseBusy)
                && std::time::Instant::now() < deadline =>
            {
                std::thread::sleep(Duration::from_millis(10));
            }
            _ => return result,
        }
    }
}

pub(crate) fn schema_version(conn: &Connection) -> Result<Option<i64>> {
    let (has_meta, has_schema): (bool, bool) = conn.query_row(
        "select exists(select 1 from sqlite_master where type='table' and name='meta'),
                exists(select 1 from sqlite_master)",
        [],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    if !has_meta {
        if has_schema {
            bail!("store has no schema version");
        }
        return Ok(None);
    }
    let raw: Option<String> = conn
        .query_row("select value from meta where key='schema_version'", [], |r| r.get(0))
        .optional()?;
    let raw = raw.context("meta table has no schema_version row")?;
    let v = raw
        .parse::<i64>()
        .context("schema_version is not an integer")?;
    if v.to_string() != raw {
        bail!("schema_version is not a canonical integer");
    }
    Ok(Some(v))
}

fn check_version(v: i64) -> Result<()> {
    if v > SCHEMA_VERSION {
        bail!("store has schema_version {v}, this mx supports up to {SCHEMA_VERSION}; upgrade mx");
    }
    if !matches!(v, BASE_SCHEMA_VERSION | SCHEMA_VERSION) {
        bail!("unsupported schema_version {v}");
    }
    Ok(())
}

/// Current time as RFC3339 UTC with second precision, e.g. 2026-10-30T12:03:00Z.
pub fn now_rfc3339() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
}
