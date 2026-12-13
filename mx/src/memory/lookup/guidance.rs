//! Evaluate current evidence, then apply pinned conflicts independently of discovery.
use super::{get, record_key, refs, text, Connection, Context, Result, Value};
use chrono::{DateTime, Duration, Utc};
use rusqlite::OptionalExtension;
use std::collections::{HashMap, HashSet};
use std::time::SystemTime;

// Storage errors abort the run. An ineligible row instead carries a diagnostic.
type Admission = std::result::Result<String, &'static str>;

pub(super) struct Guidance<'a> {
    db: &'a Connection,
    now: DateTime<Utc>,
    project: &'a str,
    conflicts: HashMap<String, &'static str>,
}

fn authority(v: &Value) -> u8 {
    match text(v, "authority") {
        "user" => 3,
        "agreed" | "verified" => 2,
        _ => 0,
    }
}

fn supports(key: &str, source: &Value, authority: &str) -> bool {
    if text(source, "text").trim().is_empty() {
        return false;
    }
    if authority == "user" {
        return true;
    }
    if !key.starts_with("issue:") || source["metadata"]["status"] != "closed" {
        return false;
    }
    let title = text(source, "title").to_ascii_lowercase();
    let marked = |kind: &str| {
        source["kind"] == kind
            || title.starts_with(&format!("[{kind}] "))
            || source["metadata"]["labels"]
                .as_array()
                .is_some_and(|labels| labels.iter().any(|label| label == kind))
    };
    if marked("decision") {
        authority == "agreed"
    } else {
        authority == "verified" && marked("finding")
    }
}

fn evidence(db: &Connection, v: &Value) -> Result<Admission> {
    let sources = refs(v);
    if !(1..=64).contains(&sources.len()) {
        return Ok(Err("invalid evidence count"));
    }
    let mut seen = HashSet::new();
    let mut supporting = None;
    let mut scoped = false;
    for reference in sources {
        let key = text(reference, "id");
        if !seen.insert(key) {
            return Ok(Err("duplicate evidence source"));
        }
        let Some(source) = get(db, key)? else {
            return Ok(Err("evidence missing or changed"));
        };
        if key.starts_with("knowledge:") || source["hash"] != reference["hash"] {
            return Ok(Err("evidence missing or changed"));
        }
        let project = text(&source, "project");
        if source["ambiguous"] == true
            || (!project.is_empty() && (v["scope"] != "project" || v["project"] != project))
        {
            return Ok(Err("evidence belongs to another scope"));
        }
        scoped |= !project.is_empty() && v["project"] == project;
        if supporting.is_none() && supports(key, &source, text(v, "authority")) {
            supporting = Some(key.to_owned());
        }
    }
    Ok(supporting
        .filter(|_| v["scope"] != "project" || scoped)
        .ok_or("insufficient current evidence"))
}

fn timestamp(s: &str) -> Option<DateTime<Utc>> {
    // chrono also accepts spaces, lowercase t/z and leap seconds. Go does not.
    if !s.contains('T') || s.ends_with('z') || s.contains(":60") {
        return None;
    }
    DateTime::parse_from_rfc3339(&s.replace(',', "."))
        .ok()
        .map(|t| t.to_utc())
}

fn freshness(v: &Value, now: DateTime<Utc>) -> Option<&'static str> {
    let Some(verified) =
        timestamp(text(v, "verified_at")).filter(|t| *t <= now + Duration::minutes(5))
    else {
        return Some("invalid verification time");
    };
    let expiry = text(v, "expires_at");
    let fact = v["kind"] == "fact";
    if expiry.is_empty() {
        return fact.then_some("fact needs a verification deadline");
    }
    let valid = timestamp(expiry)
        .is_some_and(|t| t > now && t > verified && (!fact || t - verified <= Duration::days(90)));
    (!valid).then_some("expired or invalid guidance")
}

impl<'a> Guidance<'a> {
    pub(super) fn new(db: &'a Connection, project: &'a str) -> Result<Self> {
        let mut gate = Self {
            db,
            now: SystemTime::now().into(),
            project,
            conflicts: HashMap::new(),
        };
        gate.resolve()?;
        Ok(gate)
    }

    fn scoped(&self, v: &Value) -> bool {
        let project = text(v, "project");
        match text(v, "scope") {
            "project" => !project.is_empty() && project == self.project,
            "transferable" => project.is_empty() && v["authority"] == "verified",
            "personal" => project.is_empty(),
            _ => false,
        }
    }

    pub(super) fn check(
        &self,
        key: &str,
        v: &Value,
        latest: bool,
        filtered: bool,
    ) -> Result<Admission> {
        if let Some(reason) = self.conflicts.get(key) {
            return Ok(Err(reason));
        }
        if filtered {
            return Ok(Err("structured filter"));
        }
        self.base(v, latest)
    }

    fn base(&self, v: &Value, latest: bool) -> Result<Admission> {
        if !latest || v["status"] != "established" || authority(v) == 0 {
            return Ok(Err("not established current guidance"));
        }
        let blocked: bool = self
            .db
            .prepare_cached(
                "SELECT EXISTS(SELECT 1 FROM item WHERE section='feedback'
            AND payload->>'id'=? AND payload->>'revision'=? AND payload->>'kind'='contradicted')",
            )?
            .query_row((text(v, "id"), v["revision"].as_i64()), |r| r.get(0))?;
        if blocked {
            return Ok(Err("revision has contradiction feedback"));
        }
        if !self.scoped(v) {
            return Ok(Err("wrong project or scope"));
        }
        if !matches!(
            text(v, "kind"),
            "lesson" | "decision" | "preference" | "fact"
        ) {
            return Ok(Err("unknown guidance kind"));
        }
        if v["relationships"].as_array().is_some_and(|edges| {
            edges
                .iter()
                .any(|e| e["target_revision"].as_i64().unwrap_or(0) <= 0)
        }) {
            return Ok(Err("missing relationship target revision"));
        }
        if ["claim", "rationale", "applies_when"]
            .iter()
            .any(|field| text(v, field).trim().is_empty())
        {
            return Ok(Err("missing guidance fields"));
        }
        if let Some(reason) = freshness(v, self.now) {
            return Ok(Err(reason));
        }
        evidence(self.db, v)
    }

    fn resolve(&mut self) -> Result<()> {
        // Do not feed previous conflict decisions back into base eligibility.
        let mut stmt = self.db.prepare(
            "SELECT key,payload FROM entries WHERE latest AND
            payload->>'status'='established' AND json_array_length(payload,'$.relationships')>0",
        )?;
        let mut rows = stmt.query([])?;
        while let Some(row) = rows.next()? {
            let key = row.get_ref(0)?.as_str()?;
            let v: Value = serde_json::from_str(row.get_ref(1)?.as_str()?)?;
            if !self.scoped(&v) {
                continue;
            }
            for edge in v["relationships"]
                .as_array()
                .context("missing relationships")?
            {
                let pin = edge["target_revision"].as_i64().context("missing pin")?;
                let target = record_key(text(edge, "target"), pin);
                let raw: Option<String> = self
                    .db
                    .prepare_cached("SELECT payload FROM entries WHERE key=? AND latest")?
                    .query_row([&target], |r| r.get(0))
                    .optional()?;
                let Some(raw) = raw else { continue };
                let other: Value = serde_json::from_str(&raw)?;
                if !self.scoped(&other) {
                    continue;
                }
                let (a, b) = (authority(&v), authority(&other));
                match text(edge, "type") {
                    "supersedes" => {
                        if a >= b {
                            self.conflicts
                                .insert(target, "superseded by current guidance");
                        } else {
                            self.conflicts
                                .insert(key.to_owned(), "conflicts with higher authority");
                        }
                    }
                    "contradicts"
                        if self.base(&v, true)?.is_ok() && self.base(&other, true)?.is_ok() =>
                    {
                        // A supersession decision takes precedence regardless
                        // of traversal order. Both rules still exclude the row.
                        if a >= b {
                            self.conflicts
                                .entry(target)
                                .or_insert("contradicted by current guidance");
                        }
                        if a <= b {
                            self.conflicts
                                .entry(key.to_owned())
                                .or_insert("contradicted by current guidance");
                        }
                    }
                    _ => {}
                }
            }
        }
        Ok(())
    }
}
