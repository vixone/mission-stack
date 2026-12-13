//! Native memory-v2 commands. Only maintenance writes, and only to a derived index.
use crate::{cmd_knowledge, knowledge_export, store::Store};
use anyhow::{bail, Context, Result};
use clap::Subcommand;
use rusqlite::Connection;
use serde_json::{json, Value};
use std::io::{self, Write};

mod domains;
mod duplicate;
mod index;
mod lessons;
mod lookup;
mod relevance;
mod semantic;

type SearchRow<'a> = (Option<&'a str>, Option<String>, String);

#[derive(Subcommand)]
pub enum Command {
    /// Search guidance or historical records.
    Lookup(lookup::Request),
    /// Compare a proposed lesson against all current lessons.
    CheckDuplicate {
        #[arg(long, allow_hyphen_values = true)]
        text: String,
        #[arg(long, allow_hyphen_values = true)]
        key: Option<String>,
    },
    /// Inspect the index, optionally checking it against the current store.
    Status {
        #[arg(long)]
        verify: bool,
    },
    /// Discard derived state and project a fresh keyword index.
    Rebuild,
    /// Refresh the index and embed at most one batch each of guidance and lessons.
    Reconcile {
        #[arg(long)]
        no_model: bool,
    },
}

fn status(source: &str, checked: &str, at: &str, verified: bool, vectors: Option<Value>) -> Value {
    let mut value = json!({"verified":verified,"pending":0,"source":source,"checked":checked});
    if !at.is_empty() {
        value["checked_at"] = json!(at);
    }
    if let Some(vectors) = vectors {
        value["vectors"] = vectors;
    }
    value
}

fn envelope(outcome: &str) -> Value {
    json!({"contract_version":"memory-v2","outcome":outcome,"hits":[]})
}

fn dispatch(command: Command, response: &mut Value) -> Result<()> {
    let store = Store::open_read_only_default()?;
    let dir = index::directory(&store)?;
    let src = store.conn();
    match command {
        Command::CheckDuplicate { text, key } => {
            let db = index::open(&dir).context("open memory index; run mx memory reconcile")?;
            *response = lessons::check(&store, &db, &text, key.as_deref())?;
        }
        Command::Lookup(request) => {
            let tx = src.unchecked_transaction()?;
            // Archive remains readable before knowledge initialization. The
            // source projection rejects partially initialized schemas.
            if request.mode == "archive" && crate::store::schema_version(&tx)? == Some(1) {
                *response = lookup::lookup(&index::fallback(&tx)?, request)?;
                return Ok(());
            }
            cmd_knowledge::require_v2(&tx)?;
            lookup::validate_source(&tx)?;
            let cached = index::open(&dir).and_then(|db| {
                index::verify_snapshot(&tx, &db)?;
                lookup::lookup(&db, request.clone())
            });
            *response = match cached {
                Ok(result) => result,
                Err(_) => {
                    let db = index::fallback(&tx)?;
                    let empty = request.query.trim().is_empty();
                    let mut request = request;
                    request.no_model = true;
                    let mut result = lookup::lookup(&db, request)?;
                    if !empty && result["outcome"] != "error" {
                        result["outcome"] = json!("degraded");
                        result["error"] = json!("derived index unavailable or out of date; used authoritative mx snapshot");
                    }
                    result
                }
            };
        }
        Command::Status { verify } => {
            let db = index::open(&dir)?;
            let (checked, at, _) = index::seal(&db)?;
            response["status"] = status("", &checked, &at, false, None);
            if verify {
                let tx = src.unchecked_transaction()?;
                cmd_knowledge::require_v2(&tx)?;
                lookup::validate_source(&tx)?;
                let generation = knowledge_export::stream(&tx, |_, _, _| Ok(()))?;
                response["status"]["source"] = json!(generation);
                if let Err(e) = index::verify(&db, &generation) {
                    response["status"]["pending"] = json!(index::pending(&tx, &db).unwrap_or(1));
                    response["outcome"] = json!("degraded");
                    return Err(e);
                }
                tx.commit()?;
                index::confirm(&store, &generation)?;
                response["status"] =
                    status(&generation, &checked, &at, true, semantic::status(&db)?);
                response["status"]["lesson_vectors"] = lessons::status(&db)?;
            }
        }
        Command::Rebuild => response["status"] = index::publish(&store, &dir, true, true)?,
        Command::Reconcile { no_model } => {
            response["status"] = index::publish(&store, &dir, false, no_model)?;
        }
    }
    Ok(())
}

pub fn run(command: Command, json_out: bool) -> Result<()> {
    let mut response = envelope("ok");
    if matches!(
        command,
        Command::Status { .. } | Command::Reconcile { .. } | Command::Rebuild
    ) {
        response["status"] = status("", "", "", false, None);
    }
    let failure = dispatch(command, &mut response).err();
    if let Some(err) = &failure {
        if response["outcome"] != "degraded" {
            response["outcome"] = json!("unavailable");
        }
        response["error"] = json!(err.to_string());
    }
    if !json_out && response.get("duplicate").is_some() {
        return duplicate::print(&response);
    }
    let mut out = io::stdout().lock();
    if json_out {
        writeln!(out, "{response}")?;
    } else {
        let text = |v: &Value| v.as_str().unwrap_or("").to_owned();
        writeln!(out, "memory-v2 {}", text(&response["outcome"]))?;
        if let Some(message) = response["error"].as_str() {
            writeln!(out, "{message}")?;
        }
        if let Some(s) = response.get("status") {
            writeln!(
                out,
                "verified={} pending={} source={} checked={} checked_at={}",
                s["verified"],
                s["pending"],
                text(&s["source"]),
                text(&s["checked"]),
                text(&s["checked_at"])
            )?;
            for kind in ["vectors", "lesson_vectors"] {
                if let Some(v) = s.get(kind) {
                    writeln!(
                        out,
                        "{kind}={} present={} pending={}",
                        text(&v["state"]),
                        v["present"],
                        v["pending"]
                    )?;
                }
            }
        }
        for h in response["hits"].as_array().context("missing hits")? {
            writeln!(
                out,
                "- {}: {}\n  Rationale: {}\n  Applies when: {}\n  Source: {}",
                text(&h["id"]),
                text(&h["claim"]),
                text(&h["rationale"]),
                text(&h["applies_when"]),
                text(&h["source"])
            )?;
        }
    }
    if let Some(err) = failure {
        return Err(err);
    }
    if response["outcome"] == "error" {
        bail!("{}", response["error"].as_str().unwrap_or("lookup failed"));
    }
    Ok(())
}
