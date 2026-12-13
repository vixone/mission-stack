//! Daily snapshot: the first committed write of each UTC day runs
//! `VACUUM INTO <backup_dir>/mx-YYYYMMDD.db` and keeps the newest 14.
//! A failed backup warns on stderr and never fails the write.

use std::fs;
use std::path::Path;

use anyhow::{Context, Result};
use rusqlite::OptionalExtension;

use crate::store::Store;

pub const KEEP: usize = 14;

pub fn after_write(store: &Store) {
    if let Err(e) = snapshot_if_due(store) {
        eprintln!("Warning: daily backup failed: {e:#}");
    }
}

fn is_snapshot(name: &str) -> bool {
    name.len() == "mx-YYYYMMDD.db".len()
        && name.starts_with("mx-")
        && name.ends_with(".db")
        && name[3..11].bytes().all(|b| b.is_ascii_digit())
}

fn snapshot_if_due(store: &Store) -> Result<()> {
    let conn = store.conn();
    let today = chrono::Utc::now().format("%Y%m%d").to_string();
    let last: Option<String> = conn
        .query_row("select value from meta where key='last_backup_date'", [], |r| r.get(0))
        .optional()?;
    if last.as_deref() == Some(today.as_str()) {
        return Ok(());
    }
    let dir = store.backup_dir();
    snapshot(store, &dir, &today)?;
    conn.execute(
        "insert into meta(key, value) values ('last_backup_date', ?1)
         on conflict(key) do update set value=excluded.value",
        [&today],
    )?;
    prune(&dir, KEEP)
}

/// `VACUUM INTO` the dated file. Replace an existing snapshot atomically if
/// this store needs a new one (for example after an import on the same day).
pub fn snapshot(store: &Store, dir: &Path, day: &str) -> Result<()> {
    fs::create_dir_all(dir).with_context(|| format!("create {}", dir.display()))?;
    let target = dir.join(format!("mx-{day}.db"));
    let path = if target.exists() {
        dir.join(format!(".mx-{day}-{}-{}.tmp", std::process::id(), rand::random::<u64>()))
    } else {
        target.clone()
    };
    let path_str = path.to_str().context("backup path is not UTF-8")?;
    let result = (|| {
        store
            .conn()
            .execute("vacuum into ?1", [path_str])
            .with_context(|| format!("vacuum into {}", path.display()))?;
        if path != target {
            fs::rename(&path, &target).with_context(|| format!("replace {}", target.display()))?;
        }
        Ok(())
    })();
    if result.is_err() && path != target {
        let _ = fs::remove_file(&path);
    }
    result
}

/// Keep the `keep` newest mx-YYYYMMDD.db files; leave anything else alone.
pub fn prune(dir: &Path, keep: usize) -> Result<()> {
    let mut snaps: Vec<String> = fs::read_dir(dir)?
        .filter_map(|e| e.ok())
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .filter(|n| is_snapshot(n))
        .collect();
    snaps.sort_unstable_by(|a, b| b.cmp(a));
    for old in snaps.into_iter().skip(keep) {
        fs::remove_file(dir.join(&old)).with_context(|| format!("remove {old}"))?;
    }
    Ok(())
}

/// Unlike daily snapshots this is a prerequisite, unique, verified and private.
/// The caller holds the source writer lock through backup and schema commit.
pub(crate) fn before_knowledge_upgrade(source: &Path, dir: &Path) -> Result<std::path::PathBuf> {
    use rusqlite::{Connection, OpenFlags};
    #[cfg(unix)]
    use std::os::unix::fs::OpenOptionsExt;

    fs::create_dir_all(dir).context("create recovery backup directory")?;
    let target = dir.join(format!("mx-before-v2-{:032x}.db", rand::random::<u128>()));
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    options.mode(0o600);
    let reserved = options
        .open(&target)
        .context("reserve recovery backup file")?;
    let result = (|| {
        let path = target.to_str().context("backup path is not UTF-8")?;
        let source = Connection::open_with_flags(source, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        source.busy_timeout(std::time::Duration::from_secs(5))?;
        source.execute("vacuum into ?1", [path])?;
        let copy = Connection::open_with_flags(&target, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        anyhow::ensure!(
            crate::store::schema_version(&copy)? == Some(1),
            "backup is not a v1 store"
        );
        let mut stmt = copy.prepare("pragma integrity_check")?;
        let checks = stmt
            .query_map([], |r| r.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        anyhow::ensure!(checks == ["ok"], "backup failed integrity check");
        // Windows FlushFileBuffers needs the write access held by the reservation.
        reserved.sync_all()?;
        #[cfg(unix)]
        {
            // Sync the file's entry first, then each directory's entry in its parent.
            // A failed attempt can leave directories behind, so existence alone
            // does not prove that the path is durable on retry.
            for ancestor in fs::canonicalize(dir)?.ancestors() {
                sync_recovery_directory(ancestor)?;
            }
        }
        Ok(())
    })();
    drop(reserved);
    if result.is_err() {
        let _ = fs::remove_file(&target);
    }
    result.with_context(|| format!("create verified recovery backup {}", target.display()))?;
    Ok(target)
}

#[cfg(unix)]
fn sync_recovery_directory(dir: &Path) -> Result<()> {
    #[cfg(test)]
    FAIL_DIRECTORY_SYNC.with(|failure| -> Result<()> {
        anyhow::ensure!(
            failure.borrow().as_deref() != Some(dir),
            "injected directory sync failure"
        );
        Ok(())
    })?;
    fs::File::open(dir)
        .and_then(|file| file.sync_all())
        .with_context(|| format!("sync recovery backup directory {}", dir.display()))
}

#[cfg(all(test, unix))]
thread_local! {
    static FAIL_DIRECTORY_SYNC: std::cell::RefCell<Option<std::path::PathBuf>> = const { std::cell::RefCell::new(None) };
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn parent_sync_failure_leaves_store_at_v1() {
        const CHILD: &str = "MX_TEST_PARENT_SYNC_CHILD";
        if std::env::var_os(CHILD).is_none() {
            // Isolate MX_BACKUP_DIR from the process environment and other tests.
            let temp = tempfile::tempdir().unwrap();
            let out = std::process::Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "backup::tests::parent_sync_failure_leaves_store_at_v1",
                ])
                .env(CHILD, "1")
                .env("TMPDIR", temp.path())
                .env(
                    "MX_BACKUP_DIR",
                    temp.path().canonicalize().unwrap().join("one/two/backup"),
                )
                .output()
                .unwrap();
            assert!(
                out.status.success(),
                "{}\n{}",
                String::from_utf8_lossy(&out.stdout),
                String::from_utf8_lossy(&out.stderr)
            );
            assert!(String::from_utf8_lossy(&out.stdout).contains("1 passed"));
            return;
        }

        let temp = tempfile::tempdir().unwrap();
        let mut store = Store::open(&temp.path().join("fixture.db")).unwrap();
        let backup_dir = store.backup_dir();
        let scratch = temp.path().canonicalize().unwrap();
        assert_eq!(backup_dir, scratch.parent().unwrap().join("one/two/backup"));
        assert!(!backup_dir.exists());
        FAIL_DIRECTORY_SYNC.with(|failure| {
            *failure.borrow_mut() = Some(backup_dir.parent().unwrap().to_owned());
        });
        let err = store.init_knowledge().unwrap_err();
        assert!(format!("{err:#}").contains("injected directory sync failure"));
        assert_eq!(crate::store::schema_version(store.conn()).unwrap(), Some(1));
        assert_eq!(fs::read_dir(&backup_dir).unwrap().count(), 0);

        FAIL_DIRECTORY_SYNC.with(|failure| *failure.borrow_mut() = None);
        assert!(store.init_knowledge().unwrap().unwrap().is_file());
        assert_eq!(crate::store::schema_version(store.conn()).unwrap(), Some(2));
    }
}
