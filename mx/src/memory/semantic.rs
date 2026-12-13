//! Optional semantic discovery over the derived memory index.
use anyhow::Result;
use rusqlite::Connection;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap};

pub(super) const SCHEMA: &str = "
    CREATE TABLE IF NOT EXISTS guidance_vectors (
        key TEXT NOT NULL, model TEXT NOT NULL, content_hash TEXT NOT NULL,
        vector_hash TEXT NOT NULL, vector BLOB NOT NULL, PRIMARY KEY(key, model)
    ) STRICT;";

// Identity of the pinned native BGE bundle and its embedding recipe. Bump if
// the pins, tokenizer, pooling, or normalization change in the worker.
pub(super) const MODEL: &str = "fast-bge-base-en-v1.5-native-v1:db8675926955e6bfe3e65758358ed6a314e20de0cf421a9e4d19b01cfc39e4b9";
const DIMS: usize = 768;
pub(super) const BATCH: usize = 8;

struct Entry {
    hash: String,
    #[cfg(feature = "semantic")]
    body: String,
}

type Entries = BTreeMap<String, Entry>;
type Vectors = HashMap<String, Vec<f32>>;

fn hash(raw: &[u8]) -> String {
    format!("{:x}", Sha256::digest(raw))
}

fn entries(db: &Connection, project: Option<&str>) -> Result<Entries> {
    // The latest revision is chosen across all statuses and scopes. A newer
    // draft, retired, or contradicted revision must not revive an older one.
    let mut stmt = db.prepare(
        "SELECT i.key, i.payload, i.body FROM item i
        WHERE i.section='knowledge' AND i.key IS NOT NULL
          AND i.payload->>'status'='established'
          AND (?1 IS NULL OR (
            (i.project=?1 AND i.project<>'' AND i.payload->>'scope'='project') OR
            (i.project='' AND (i.payload->>'scope'='personal' OR
             (i.payload->>'scope'='transferable' AND i.payload->>'authority'='verified')))))
          AND NOT EXISTS (SELECT 1 FROM item newer WHERE newer.section='knowledge'
            AND newer.payload->>'id'=i.payload->>'id'
            AND newer.payload->>'revision'>i.payload->>'revision')
          AND NOT EXISTS (SELECT 1 FROM item f WHERE f.section='feedback'
            AND f.payload->>'id'=i.payload->>'id'
            AND f.payload->>'revision'=i.payload->>'revision'
            AND f.payload->>'kind'='contradicted')",
    )?;
    let mut rows = stmt.query([project])?;
    let mut out = BTreeMap::new();
    while let Some(row) = rows.next()? {
        let payload = row.get_ref(1)?.as_str()?;
        let body = row.get_ref(2)?.as_str()?;
        let mut digest = Sha256::new_with_prefix((payload.len() as u64).to_be_bytes());
        digest.update(payload);
        digest.update(body);
        out.insert(
            row.get(0)?,
            Entry {
                hash: format!("{:x}", digest.finalize()),
                #[cfg(feature = "semantic")]
                body: body.chars().take(4000).collect(),
            },
        );
    }
    Ok(out)
}

fn norm_sq(vector: &[f32]) -> f64 {
    vector.iter().map(|&x| f64::from(x).powi(2)).sum()
}

fn valid(vector: &[f32]) -> bool {
    if vector.len() != DIMS {
        return false;
    }
    let norm = norm_sq(vector);
    norm.is_finite() && norm > 0.0
}

pub(super) fn decode(raw: &[u8], digest: &str) -> Option<Vec<f32>> {
    if raw.len() != DIMS * 4 || hash(raw) != digest {
        return None;
    }
    let vector: Vec<_> = raw
        .as_chunks::<4>()
        .0
        .iter()
        .copied()
        .map(f32::from_le_bytes)
        .collect();
    valid(&vector).then_some(vector)
}

fn cached(db: &Connection, entries: &Entries, prune: bool) -> Result<Vectors> {
    let mut vectors = HashMap::new();
    let mut obsolete = Vec::new();
    {
        let mut stmt =
            db.prepare("SELECT key,model,content_hash,vector_hash,vector FROM guidance_vectors")?;
        let mut rows = stmt.query([])?;
        while let Some(row) = rows.next()? {
            let key = row.get_ref(0)?.as_str()?;
            let model = row.get_ref(1)?.as_str()?;
            if model == MODEL {
                if let Some(entry) = entries.get(key) {
                    if row.get_ref(2)?.as_str()? == entry.hash {
                        if let Some(vector) =
                            decode(row.get_ref(4)?.as_blob()?, row.get_ref(3)?.as_str()?)
                        {
                            vectors.insert(key.to_owned(), vector);
                            continue;
                        }
                    }
                }
            }
            if prune {
                obsolete.push((key.to_owned(), model.to_owned()));
            }
        }
    }
    if prune {
        let mut delete = db.prepare("DELETE FROM guidance_vectors WHERE key=? AND model=?")?;
        for (key, model) in obsolete {
            delete.execute((key, model))?;
        }
    }
    Ok(vectors)
}

pub(super) fn vector_status(total: usize, present: usize) -> Value {
    let pending = total - present;
    let state = match (present, pending) {
        (0, _) => "unavailable",
        (_, 0) => "ready",
        _ => "partial",
    };
    json!({"state": state, "present": present, "pending": pending})
}

pub(super) fn status(db: &Connection) -> Result<Option<Value>> {
    let entries = entries(db, None)?;
    let vectors = match cached(db, &entries, false) {
        Ok(vectors) => vector_status(entries.len(), vectors.len()),
        Err(_) => json!({"state": "invalid", "present": 0, "pending": entries.len()}),
    };
    Ok(Some(vectors))
}

/// The caller owns the transaction. Prune even when model work is disabled.
pub(super) fn reconcile(db: &Connection, no_model: bool) -> Result<Option<Value>> {
    // An older verified index may not have a vector table yet.
    db.execute_batch(SCHEMA)?;
    let entries = entries(db, None)?;
    let present = cached(db, &entries, true)?;
    #[cfg(feature = "semantic")]
    let indexed = if no_model || present.len() == entries.len() {
        0
    } else {
        index_batch(db, &entries, &present)?
    };
    #[cfg(not(feature = "semantic"))]
    let indexed = {
        let _ = no_model;
        0
    };
    Ok(Some(vector_status(entries.len(), present.len() + indexed)))
}

#[cfg(feature = "semantic")]
fn index_batch(db: &Connection, entries: &Entries, present: &Vectors) -> Result<usize> {
    let Some(cache) = worker::cache() else {
        return Ok(0);
    };
    let batch: Vec<_> = entries
        .iter()
        .filter(|(key, _)| !present.contains_key(*key))
        .take(BATCH)
        .collect();
    let texts: Vec<_> = batch.iter().map(|(_, entry)| entry.body.as_str()).collect();
    let vectors = worker::embed(&cache, false, &texts)
        .map_err(|state| anyhow::anyhow!("Candle worker: {state}"))?;
    let mut insert = db.prepare(
        "INSERT INTO guidance_vectors (key,model,content_hash,vector_hash,vector) VALUES (?,?,?,?,?)",
    )?;
    for ((key, entry), vector) in batch.iter().zip(vectors) {
        let raw: Vec<_> = vector.into_iter().flat_map(f32::to_le_bytes).collect();
        insert.execute((key, MODEL, &entry.hash, hash(&raw), &raw))?;
    }
    Ok(batch.len())
}

/// Discovery only. Lookup must still apply its guidance and relevance gates.
#[cfg(feature = "semantic")]
pub(super) fn scores(
    db: &Connection,
    query: &str,
    project: &str,
    eligible: impl Fn(&str, &Value) -> Result<bool>,
) -> Result<(String, HashMap<String, f64>)> {
    let has_vectors: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM guidance_vectors WHERE model=?)",
        [MODEL],
        |row| row.get(0),
    )?;
    if !has_vectors {
        return Ok(("unavailable".into(), HashMap::new()));
    }
    let Some(cache) = worker::cache() else {
        return Ok(("unavailable".into(), HashMap::new()));
    };
    let entries = entries(db, Some(project))?;
    let mut vectors = match cached(db, &entries, false) {
        Ok(vectors) => vectors,
        Err(_) => return Ok(("invalid".into(), HashMap::new())),
    };
    // Match Go: do not run inference or report ready for suppressed guidance.
    let mut select = db.prepare("SELECT payload FROM item WHERE key=?")?;
    for key in entries
        .keys()
        .filter(|key| vectors.contains_key(*key))
        .cloned()
        .collect::<Vec<_>>()
    {
        let payload: String = select.query_row([&key], |r| r.get(0))?;
        if !eligible(&key, &serde_json::from_str(&payload)?)? {
            vectors.remove(&key);
        }
    }
    if vectors.is_empty() {
        return Ok(("unavailable".into(), HashMap::new()));
    }
    let vector = match worker::embed(&cache, true, &[query]) {
        Ok(mut batch) => batch.remove(0),
        Err(state) => return Ok((state.into(), HashMap::new())),
    };
    let norm = norm_sq(&vector);
    let scores = vectors
        .into_iter()
        .filter_map(|(key, candidate)| {
            let dot: f64 = vector
                .iter()
                .zip(&candidate)
                .map(|(&x, &y)| f64::from(x) * f64::from(y))
                .sum();
            let score = (dot / (norm * norm_sq(&candidate)).sqrt()).clamp(-1.0, 1.0);
            (score >= 0.65).then_some((key, score))
        })
        .collect();
    Ok(("ready".into(), scores))
}

#[cfg(not(feature = "semantic"))]
pub(super) fn scores(
    _db: &Connection,
    _query: &str,
    _project: &str,
    _eligible: impl Fn(&str, &Value) -> Result<bool>,
) -> Result<(String, HashMap<String, f64>)> {
    Ok((String::new(), HashMap::new()))
}

pub(super) fn available() -> bool {
    #[cfg(feature = "semantic")]
    {
        worker::cache().is_some()
    }
    #[cfg(not(feature = "semantic"))]
    {
        false
    }
}

/// Duplicate checks use passages, not the query prefix used by recall.
pub(super) fn passages(texts: &[&str]) -> Result<Vec<Vec<f32>>> {
    #[cfg(feature = "semantic")]
    {
        let path = worker::cache()
            .ok_or_else(|| anyhow::anyhow!("set MEMORY_MODEL_DIR to the local Candle assets"))?;
        worker::passages(&path, texts).map_err(|state| anyhow::anyhow!("Candle worker: {state}"))
    }
    #[cfg(not(feature = "semantic"))]
    {
        let _ = texts;
        anyhow::bail!("duplicate checks require mx built with --features semantic")
    }
}

#[cfg(feature = "semantic")]
mod worker {
    use super::{valid, Value};
    use serde_json::json;
    use std::io::{Read, Write};
    use std::path::{Path, PathBuf};
    use std::process::{Child, Command, Stdio};
    use std::thread;
    use std::time::{Duration, Instant};

    const LIMIT: usize = 1 << 20;
    const TIMEOUT: Duration = Duration::from_secs(4);

    pub(super) fn cache() -> Option<PathBuf> {
        let path = PathBuf::from(std::env::var_os("MEMORY_MODEL_DIR")?);
        if path.as_os_str().is_empty() || path.to_str().is_none() {
            return None;
        }
        let root = path.join("fast-bge-base-en-v1.5");
        // Preflight only. The worker must check the pinned hashes before using
        // these files. No implicit cache path or download is allowed.
        ["model.safetensors", "config.json", "tokenizer.json"]
            .iter()
            .all(|name| {
                root.join(name)
                    .metadata()
                    .is_ok_and(|m| m.is_file() && m.len() > 0)
            })
            .then_some(path)
    }

    type Reply<T> = std::result::Result<T, &'static str>;

    // A lesson can be much larger than a guidance passage. Preserve the
    // worker ceiling, including JSON escaping, and never drop a row.
    pub(super) fn passages(cache: &Path, texts: &[&str]) -> Reply<Vec<Vec<f32>>> {
        match embed(cache, false, texts) {
            Err("oversize") if texts.len() > 1 => {
                let (left, right) = texts.split_at(texts.len() / 2);
                let mut vectors = passages(cache, left)?;
                vectors.extend(passages(cache, right)?);
                Ok(vectors)
            }
            Err("oversize") if texts.len() == 1 => {
                let prefix = passage_prefix(texts[0]);
                embed(cache, false, &[&prefix])
            }
            result => result,
        }
    }

    // BERT splits whitespace and keeps at most 512 tokens. Count only
    // complete words guaranteed to contribute at least one token. If even
    // this input won't fit, fail rather than guess a byte cutoff.
    fn passage_prefix(input: &str) -> String {
        let mut prefix = String::new();
        let mut words = 0;
        for word in input
            .split([' ', '\n', '\r', '\t'])
            .filter(|s| !s.is_empty())
        {
            if !prefix.is_empty() {
                prefix.push(' ');
            }
            prefix.push_str(word);
            if word.bytes().any(|b| b.is_ascii_alphanumeric()) {
                words += 1;
                if words == 512 {
                    break;
                }
            }
        }
        prefix
    }

    #[test]
    fn large_passages_keep_whole_words() {
        let prefix = "日本語   violet\t".repeat(512);
        assert_eq!(
            passage_prefix(&(prefix + "ignored")),
            "日本語 violet ".repeat(512).trim_end()
        );
    }

    pub(super) fn embed(cache: &Path, query: bool, texts: &[&str]) -> Reply<Vec<Vec<f32>>> {
        let deadline = Instant::now() + TIMEOUT;
        if texts.iter().map(|text| text.len()).sum::<usize>() > LIMIT {
            return Err("oversize");
        }
        let request: Value = json!({"Cache": cache, "Query": query, "Texts": texts});
        let input = serde_json::to_vec(&request).map_err(|_| "unavailable")?;
        if input.len() > LIMIT {
            return Err("oversize");
        }
        let mut child = Command::new(std::env::current_exe().map_err(|_| "unavailable")?)
            .arg("v2-embed-worker")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|_| "unavailable")?;
        let result = exchange(&mut child, deadline, input);
        if result.is_err() {
            let _ = child.kill();
            let _ = child.wait();
        }
        let output = result?;
        let vectors: Vec<Vec<f32>> = serde_json::from_slice(&output).map_err(|_| "invalid")?;
        if vectors.len() != texts.len() || !vectors.iter().all(|v| valid(v)) {
            return Err("invalid");
        }
        Ok(vectors)
    }

    fn exchange(child: &mut Child, deadline: Instant, input: Vec<u8>) -> Reply<Vec<u8>> {
        let mut stdin = child.stdin.take().ok_or("unavailable")?;
        let stdout = child.stdout.take().ok_or("unavailable")?;
        // Read and write concurrently. Only join finished threads so a pipe
        // cannot hold the caller past the deadline.
        let write = thread::Builder::new()
            .spawn(move || stdin.write_all(&input))
            .map_err(|_| "unavailable")?;
        let mut read = Some(
            thread::Builder::new()
                .spawn(move || {
                    let mut output = Vec::new();
                    stdout.take(LIMIT as u64 + 1).read_to_end(&mut output)?;
                    Ok::<_, std::io::Error>(output)
                })
                .map_err(|_| "unavailable")?,
        );
        let mut output = None;
        loop {
            let now = Instant::now();
            if now >= deadline {
                return Err("timeout");
            }
            if read.as_ref().is_some_and(|handle| handle.is_finished()) {
                let bytes = read
                    .take()
                    .unwrap()
                    .join()
                    .map_err(|_| "unavailable")?
                    .map_err(|_| "unavailable")?;
                if bytes.len() > LIMIT {
                    return Err("invalid");
                }
                output = Some(bytes);
            }
            if let Some(status) = child.try_wait().map_err(|_| "unavailable")? {
                if !status.success() {
                    return Err("unavailable");
                }
                if write.is_finished() {
                    if let Some(bytes) = output.take() {
                        write
                            .join()
                            .map_err(|_| "unavailable")?
                            .map_err(|_| "unavailable")?;
                        return Ok(bytes);
                    }
                }
            }
            thread::sleep(Duration::from_millis(10).min(deadline - now));
        }
    }
}
