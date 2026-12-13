//! Durable leases keyed by source bytes and maintenance policy. A failed or
//! interrupted attempt remains pending until expiry; completion is terminal.

use anyhow::{ensure, Result};
use chrono::Utc;
use rusqlite::{Connection, OptionalExtension};
use serde::Deserialize;

use crate::{
    knowledge::{check_hash, hash, read_source},
    projects::check_key,
};

const DEFAULT_TTL: u64 = 60;
const MAX_TTL: u64 = 3600;

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum Op {
    Claim,
    Complete,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Work {
    op: Op,
    id: String,
    revision: String,
    policy: String,
    owner: String,
    ttl: Option<u64>,
    outcome: Option<String>,
}

pub(crate) fn work(conn: &Connection, request: Work) -> Result<bool> {
    for key in [&request.id, &request.policy, &request.owner] {
        check_key(key)?;
    }
    check_hash(&request.revision)?;
    let now = Utc::now().timestamp_millis();
    let key = (
        &request.id,
        &request.revision,
        &request.policy,
        &request.owner,
    );

    match request.op {
        Op::Claim => {
            ensure!(request.outcome.is_none(), "claim does not take an outcome");
            let ttl = request.ttl.unwrap_or(DEFAULT_TTL);
            ensure!(
                (1..=MAX_TTL).contains(&ttl),
                "lease TTL must be between 1 and {MAX_TTL} seconds"
            );
            if !current(conn, &request)? {
                return Ok(false);
            }
            // Atomically take a new or expired lease, accumulating attempts.
            let changed = conn.execute(
                "insert into knowledge_work(id,revision,policy,owner,expires,attempts) values(?1,?2,?3,?4,?5,1)
                 on conflict(id,revision,policy) do update set owner=excluded.owner, expires=excluded.expires,
                   attempts=knowledge_work.attempts+1
                 where knowledge_work.outcome is null and knowledge_work.expires<=?6",
                (&request.id, &request.revision, &request.policy, &request.owner, now + ttl as i64 * 1000, now),
            )?;
            Ok(changed == 1)
        }
        Op::Complete => {
            ensure!(request.ttl.is_none(), "complete does not take a TTL");
            let outcome = request
                .outcome
                .as_deref()
                .ok_or_else(|| anyhow::anyhow!("complete requires an outcome"))?;
            check_key(outcome)?;
            // A retry after losing the response succeeds only for the same
            // owner and outcome, even if the source has since been edited.
            let existing: Option<Option<String>> = conn.query_row(
                "select outcome from knowledge_work where id=?1 and revision=?2 and policy=?3 and owner=?4",
                key, |r| r.get(0),
            ).optional()?;
            match existing {
                Some(Some(previous)) => return Ok(previous == outcome),
                None => return Ok(false),
                Some(None) => {}
            }
            if !current(conn, &request)? {
                return Ok(false);
            }
            Ok(conn.execute(
                "update knowledge_work set outcome=?6 where id=?1 and revision=?2 and policy=?3 and owner=?4
                 and expires>?5 and outcome is null",
                (&request.id, &request.revision, &request.policy, &request.owner, now, outcome),
            )? == 1)
        }
    }
}

fn current(conn: &Connection, request: &Work) -> Result<bool> {
    Ok(read_source(conn, &request.id)?.is_some_and(|s| hash(&s.text) == request.revision))
}
