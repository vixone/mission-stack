//! Lookup over a verified snapshot.
use super::{
    domains::Registry, json, relevance::Query, semantic, Connection, Context, Result, SearchRow,
    Value,
};
use clap::Args;
use regex::Regex;
use rusqlite::OptionalExtension;
use serde::Deserialize;
use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

mod guidance;

const DEFAULT_MODE: &str = "recall";

#[derive(Args, Clone, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Request {
    /// Query text or exact record ID.
    #[arg(long, default_value = "")]
    pub query: String,
    /// Brief, recall, or archive.
    #[arg(long, default_value = DEFAULT_MODE)]
    pub mode: String,
    /// Associated knowledge project.
    #[arg(long, default_value = "")]
    pub project: String,
    /// Associated mission.
    #[arg(long, default_value = "")]
    pub mission: String,
    /// Domain filter.
    #[arg(long, default_value = "")]
    pub domain: String,
    /// Record kind filter.
    #[arg(long, default_value = "")]
    pub kind: String,
    /// Show relevance decisions.
    #[arg(long)]
    pub diagnostic: bool,
    /// Skip optional semantic lookup.
    #[arg(long)]
    pub no_model: bool,
    /// Archive only: drop the project filter. --project then ranks its own
    /// records first and --mission still restricts to that mission.
    #[arg(long)]
    pub all_projects: bool,
}

impl Default for Request {
    fn default() -> Self {
        Self {
            query: String::new(),
            mode: DEFAULT_MODE.to_owned(),
            project: String::new(),
            mission: String::new(),
            domain: String::new(),
            kind: String::new(),
            diagnostic: false,
            no_model: false,
            all_projects: false,
        }
    }
}

fn text<'a>(v: &'a Value, field: &str) -> &'a str {
    v[field].as_str().unwrap_or_default()
}

fn refs(v: &Value) -> &[Value] {
    v["sources"].as_array().map_or(&[], Vec::as_slice)
}

fn record_key(id: &str, revision: i64) -> String {
    format!("knowledge:{id}:{revision}")
}

// The export walks JSON edges, not the reverse direction. Reject orphan
// pins and associations before projecting them away.
pub fn validate_source(db: &Connection) -> Result<()> {
    let mut invalid = db.prepare(
        "SELECT 1 FROM knowledge_revisions
         WHERE id='' OR revision<1 OR record->>'id' IS NOT id
            OR json_type(record, '$.revision') IS NOT 'integer'
            OR record->>'revision' IS NOT revision",
    )?;
    anyhow::ensure!(!invalid.exists([])?, "mx revision identity mismatch");
    for table in [
        "knowledge_missions",
        "knowledge_repos",
        "knowledge_relationships",
        "knowledge_feedback",
    ] {
        let mut stmt = db.prepare(&format!("PRAGMA foreign_key_check({table})"))?;
        anyhow::ensure!(!stmt.exists([])?, "invalid reference in {table}");
    }
    let mut unmatched = db.prepare(
        "SELECT 1 FROM knowledge_relationships e JOIN knowledge_revisions r
         ON r.id=e.id AND r.revision=e.revision
         WHERE NOT EXISTS (SELECT 1 FROM json_each(r.record,'$.relationships') j
              WHERE j.value->>'type'=e.type AND j.value->>'target'=e.target)",
    )?;
    anyhow::ensure!(!unmatched.exists([])?, "unmatched relationship pin");
    Ok(())
}

pub fn fields<'a>(section: &str, v: &'a Value) -> Result<SearchRow<'a>> {
    if !matches!(section, "records" | "knowledge") {
        return Ok((None, None, String::new()));
    }
    let project = Some(text(v, "project"));
    let id = v["id"].as_str().context("missing ID")?;
    if section == "knowledge" {
        // Do not turn malformed scopes or dates into missing optional fields.
        for name in [
            "project",
            "scope",
            "authority",
            "status",
            "claim",
            "kind",
            "domain",
            "rationale",
            "applies_when",
            "verified_at",
            "expires_at",
        ] {
            anyhow::ensure!(
                v[name].is_null() || v[name].is_string(),
                "invalid {name} in {id}"
            );
        }
        let revision = v["revision"].as_i64().context("missing revision")?;
        let body = [
            id,
            text(v, "claim"),
            text(v, "rationale"),
            text(v, "applies_when"),
        ]
        .join("\n");
        return Ok((project, Some(record_key(id, revision)), body));
    }
    let (_, bare) = id.split_once(':').context("missing source type")?;
    // JSON key order affects adjacency in Go's searchable text. The export
    // uses a different order for issues. Never rewrite the sealed payload.
    let metadata = if id.starts_with("issue:") {
        let mut ordered = json!({});
        for field in [
            "parent",
            "status",
            "priority",
            "design",
            "acceptance_criteria",
            "notes",
            "close_reason",
            "assignee",
            "owner",
            "created_by",
            "created_at",
            "updated_at",
            "started_at",
            "closed_at",
            "labels",
            "links",
        ] {
            ordered[field] = v["metadata"][field].clone();
        }
        ordered.to_string()
    } else {
        v["metadata"].to_string()
    };
    let body = [bare, text(v, "title"), text(v, "text"), &metadata].join("\n");
    Ok((project, Some(id.to_owned()), body))
}

// Cover key lookup and latest-revision checks on the derived snapshot.
pub(super) const INDEXES: &str = "
    CREATE UNIQUE INDEX by_key ON item(key);
    CREATE INDEX by_id ON item(section, payload->>'id', payload->>'revision');";
const VIEW: &str = "
    CREATE TEMP VIEW IF NOT EXISTS entries AS
        SELECT *, section='knowledge' AND NOT EXISTS (
            SELECT 1 FROM item newer WHERE newer.section='knowledge'
            AND newer.payload->>'id'=i.payload->>'id'
            AND newer.payload->>'revision'>i.payload->>'revision'
        ) AS latest FROM item i WHERE key IS NOT NULL;";

fn get(db: &Connection, key: &str) -> Result<Option<Value>> {
    let raw: Option<String> = db
        .prepare_cached("SELECT payload FROM item WHERE key=?")?
        .query_row([key], |r| r.get(0))
        .optional()?;
    Ok(raw.map(|s| serde_json::from_str(&s)).transpose()?)
}

pub(super) fn source_domain<'a>(registry: &'a Registry, v: &Value) -> &'a str {
    let id = text(v, "id");
    if id.starts_with("comment:") {
        registry.classify(text(&v["metadata"], "issue_id"))
    } else {
        registry.classify(id.split_once(':').map_or(id, |(_, bare)| bare))
    }
}

fn domain<'a>(
    db: &Connection,
    registry: &'a Registry,
    v: &'a Value,
    knowledge: bool,
) -> Result<&'a str> {
    if !knowledge {
        return Ok(source_domain(registry, v));
    }
    if !text(v, "domain").is_empty() {
        return Ok(text(v, "domain"));
    }
    for source in refs(v) {
        if let Some(row) = get(db, text(source, "id"))? {
            return Ok(source_domain(registry, &row));
        }
    }
    Ok("")
}

fn source_in_mission(db: &Connection, source: &Value, mission: &str) -> Result<bool> {
    let id = text(source, "id");
    if id.split_once(':').is_some_and(|(_, bare)| bare == mission) {
        return Ok(true);
    }
    let parent = if id.starts_with("comment:") {
        "issue_id"
    } else {
        "parent"
    };
    let mut next = text(&source["metadata"], parent).to_owned();
    let mut seen = HashSet::new();
    while !next.is_empty() && seen.insert(next.clone()) {
        if next == mission {
            return Ok(true);
        }
        let Some(row) = get(db, &format!("issue:{next}"))? else {
            break;
        };
        next = text(&row["metadata"], "parent").to_owned();
    }
    Ok(false)
}

fn in_mission(db: &Connection, row: &Value, knowledge: bool, mission: &str) -> Result<bool> {
    if !knowledge {
        return source_in_mission(db, row, mission);
    }
    if text(row, "id") == mission {
        return Ok(true);
    }
    for source in refs(row) {
        let key = text(source, "id");
        if key.starts_with("knowledge:") {
            continue;
        }
        if let Some(v) = get(db, key)? {
            if source_in_mission(db, &v, mission)? {
                return Ok(true);
            }
        }
    }
    Ok(false)
}

static MISSION: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^mission-[a-zA-Z0-9-]+(\.[0-9]+)*$").unwrap());

fn archive_issues(q: &str) -> HashSet<&str> {
    q.split_whitespace()
        .map(|token| token.trim_matches(|c: char| c.is_ascii_punctuation()))
        .map(|token| token.strip_prefix("issue:").unwrap_or(token))
        .filter(|token| MISSION.is_match(token))
        .collect()
}

fn exact(db: &Connection, q: &str) -> Result<Option<(&'static str, String)>> {
    if MISSION.is_match(q) {
        return Ok(Some(("key=?1", format!("issue:{q}"))));
    }
    if ["lesson:", "comment:", "issue:"]
        .iter()
        .any(|prefix| q.starts_with(prefix))
    {
        return Ok(Some(("key=?1", q.to_owned())));
    }
    if let Some(id) = q.strip_prefix("knowledge:") {
        if get(db, q)?.is_some() {
            return Ok(Some(("key=?1", q.to_owned())));
        }
        return Ok(Some((
            "section='knowledge' AND payload->>'id'=?1",
            id.to_owned(),
        )));
    }
    let predicate = "(section='knowledge' AND payload->>'id'=?1) OR key='lesson:'||?1";
    let exists: bool = db.query_row(
        &format!("SELECT EXISTS(SELECT 1 FROM item WHERE {predicate})"),
        [q],
        |r| r.get(0),
    )?;
    Ok(exists.then(|| (predicate, q.to_owned())))
}

struct Ranked {
    named_issue: bool,
    score: f64,
    key: String,
    revision: i64,
    source: String,
    payload: Value,
}

impl Ranked {
    fn id(&self) -> &str {
        entry_id(&self.key, &self.payload)
    }
}

fn entry_id<'a>(key: &'a str, v: &'a Value) -> &'a str {
    if key.starts_with("knowledge:") {
        text(v, "id")
    } else {
        key.split_once(':').unwrap().1
    }
}

#[derive(Default)]
struct Ranking {
    best: Vec<Ranked>,
    diagnostics: Vec<Value>,
    semantic: Option<String>,
}

/// Per-field cap for hit text. Issue notes can grow to megabytes through
/// appended notes; a hit is a pointer to its source, not a copy of it.
const HIT_TEXT_LIMIT: usize = 2_000;

fn bounded(value: &Value, source: &str) -> Value {
    let Some(s) = value.as_str().filter(|s| s.len() > HIT_TEXT_LIMIT) else {
        return value.clone();
    };
    let mut end = HIT_TEXT_LIMIT;
    while !s.is_char_boundary(end) {
        end -= 1;
    }
    json!(format!(
        "{}... [{} bytes truncated; full text in {source}]",
        &s[..end],
        s.len() - end
    ))
}

fn hit(v: &Value, id: &str, revision: i64, source: &str, archive: bool) -> Value {
    let knowledge = revision > 0;
    let field = |name: &str| bounded(&json!(text(v, name)), source);
    let mut hit = json!({"id":id,"revision":revision,"kind":v["kind"],"source":source,
        "claim":field(if knowledge {"claim"} else {"text"}),
        "rationale":field("rationale"),"applies_when":field("applies_when")});
    if !text(v, "project").is_empty() {
        hit["project"] = v["project"].clone();
    }
    if !knowledge && !text(v, "title").is_empty() {
        hit["title"] = field("title");
    }
    if archive {
        hit["historical"] = json!(true);
        let mut metadata = if knowledge { v } else { &v["metadata"] }.clone();
        if let Some(fields) = metadata.as_object_mut() {
            for value in fields.values_mut() {
                *value = bounded(value, source);
            }
        }
        hit["metadata"] = metadata;
    }
    hit
}

fn error(message: &str) -> Value {
    json!({"contract_version":"memory-v2","outcome":"error","hits":[],"error":message})
}

fn prepare_scope(db: &Connection, req: &mut Request) -> Result<Option<String>> {
    db.execute_batch(VIEW)?;
    if !matches!(req.mode.as_str(), "recall" | "archive" | "brief") {
        return Ok(Some(format!("unknown memory-v2 mode {:?}", req.mode)));
    }
    if req.all_projects && req.mode != "archive" {
        return Ok(Some("all_projects requires archive mode".to_owned()));
    }
    if !req.project.is_empty()
        && !db.query_row(
            "SELECT EXISTS(SELECT 1 FROM item WHERE section='projects' AND payload->>'id'=?)",
            [&req.project],
            |r| r.get::<_, bool>(0),
        )?
    {
        return Ok(Some(format!("unknown project {:?}", req.project)));
    }
    if !req.mission.is_empty() {
        if let Some(v) = get(db, &format!("issue:{}", req.mission))? {
            if v["ambiguous"] == true {
                return Ok(Some(
                    "mission has ambiguous project associations".to_owned(),
                ));
            }
            let project = text(&v, "project");
            if req.project.is_empty() {
                req.project = project.to_owned();
            } else if !project.is_empty() && project != req.project {
                return Ok(Some(
                    "mission is associated with a different project".to_owned(),
                ));
            }
        }
    }
    Ok(None)
}

pub fn lookup(db: &Connection, mut req: Request) -> Result<Value> {
    if let Some(message) = prepare_scope(db, &mut req)? {
        return Ok(error(&message));
    }
    let registry = Registry::load()?;
    let limit = if req.mode == "brief" { 3 } else { 8 };
    let ranking = rank(db, &req, &registry, limit)?;
    let mut response = json!({"contract_version":"memory-v2","outcome":"empty","hits":[]});
    if let Some(state) = ranking.semantic {
        response["semantic"] = json!(state);
    }
    if !ranking.best.is_empty() {
        response["outcome"] = json!("ok");
        response["hits"] = Value::Array(
            ranking
                .best
                .into_iter()
                .map(|row| {
                    hit(
                        &row.payload,
                        row.id(),
                        row.revision,
                        &row.source,
                        req.mode == "archive",
                    )
                })
                .collect(),
        );
    }
    if !ranking.diagnostics.is_empty() {
        response["diagnostics"] = Value::Array(ranking.diagnostics);
    }
    Ok(response)
}

fn rank(db: &Connection, req: &Request, registry: &Registry, limit: usize) -> Result<Ranking> {
    let mut ranking = Ranking::default();
    let q = req.query.trim();
    if q.is_empty() {
        return Ok(ranking);
    }
    let archive = req.mode == "archive";
    let brief = req.mode == "brief";
    let mut query = Query::new(q);
    let named = if archive {
        archive_issues(q)
    } else {
        HashSet::new()
    };
    // A leading issue:ID followed by prose is not a literal key.
    let direct = if !named.is_empty() && q.starts_with("issue:") && q.contains(char::is_whitespace)
    {
        None
    } else {
        exact(db, q)?
    };
    // Every issue body starts with its ID. Keep it discoverable even when
    // the reference falls past the text query's 48-term limit.
    if !named.is_empty() && direct.is_none() && !query.expression.contains("\"mission\"") {
        query.expression.push_str(" OR \"mission\"");
    }
    let is_exact = direct.is_some();
    let guidance = if archive {
        None
    } else {
        Some(guidance::Guidance::new(db, &req.project)?)
    };
    let mut scores = if !is_exact && req.mode == DEFAULT_MODE && !req.no_model {
        // Semantic lookup is optional. Like Go's invalid cache state, a
        // helper error leaves keyword results available.
        let gate = guidance.as_ref().context("missing recall guidance")?;
        let (state, scores) = semantic::scores(db, q, &req.project, |key, v| {
            let filtered = (!req.kind.is_empty() && req.kind != text(v, "kind"))
                || (!req.domain.is_empty() && req.domain != domain(db, registry, v, true)?);
            Ok(gate.check(key, v, true, filtered)?.is_ok())
        })
        .unwrap_or_else(|_| ("invalid".to_owned(), HashMap::new()));
        if req.diagnostic && !state.is_empty() {
            ranking.semantic = Some(state);
        }
        scores
    } else {
        HashMap::new()
    };
    if !is_exact && query.expression.is_empty() && scores.is_empty() {
        return Ok(ranking);
    }
    let best = &mut ranking.best;
    let diagnostics = &mut ranking.diagnostics;
    let mut consider = |row: &rusqlite::Row<'_>, cosine: f64, semantic_only: bool| -> Result<()> {
        let key = row.get_ref(0)?.as_str()?;
        let v: Value = serde_json::from_str(row.get_ref(1)?.as_str()?)?;
        let knowledge = key.starts_with("knowledge:");
        let id = entry_id(key, &v);
        let project = text(&v, "project");
        let filtered = (!req.kind.is_empty() && req.kind != text(&v, "kind"))
            || (!req.domain.is_empty() && req.domain != domain(db, registry, &v, knowledge)?);
        if filtered && !is_exact {
            return Ok(());
        }
        let admission = if let Some(gate) = &guidance {
            gate.check(key, &v, row.get(3)?, filtered)?
        } else if filtered {
            Err("structured filter")
        } else if !req.all_projects && (v["ambiguous"] == true || project != req.project) {
            Err("wrong or ambiguous project")
        } else if !req.mission.is_empty() && !in_mission(db, &v, knowledge, &req.mission)? {
            Err("wrong mission")
        } else {
            Ok(key.to_owned())
        };
        let source = match admission {
            Ok(source) => source,
            Err(reason) => {
                // Go discovers semantic candidates only among eligible rows.
                if req.diagnostic
                    && !semantic_only
                    && v["ambiguous"] != true
                    && (req.all_projects || project.is_empty() || project == req.project)
                {
                    diagnostics.push(json!({"id":id,"reason":reason}));
                }
                return Ok(());
            }
        };
        let f = query.features(row.get_ref(2)?.as_str()?);
        let named_issue = key.starts_with("issue:") && named.contains(id);
        let admitted = is_exact || named_issue || f.admit(brief, cosine);
        if req.diagnostic {
            let reason = if admitted {
                "admitted"
            } else {
                "insufficient relevance"
            };
            let mut diagnostic = json!({"id":id,"reason":reason});
            if f.matched != 0 {
                diagnostic["terms"] = json!(f.matched);
                diagnostic["coverage"] = json!(f.coverage);
            }
            if cosine != 0.0 {
                diagnostic["cosine"] = json!(cosine);
            }
            diagnostics.push(diagnostic);
        }
        if !admitted {
            return Ok(());
        }
        let revision = v["revision"].as_i64().unwrap_or(0);
        let boost = if !project.is_empty() && project == req.project {
            0.08
        } else {
            0.0
        };
        let score = if is_exact {
            1.0
        } else if archive {
            // Whole-record coverage favors epics with years of notes. FTS5
            // weights rare terms and normalizes for document length.
            -row.get::<_, f64>(4)? * (1.0 + boost)
        } else {
            f.score(cosine) + boost
        };
        best.push(Ranked {
            named_issue,
            score,
            // Compare the namespace + ID + separator before comparing revision.
            // Comparing raw keys across IDs but numeric revisions within an ID
            // creates a cycle for repeat:1, repeat:2 and repeat:1:1.
            key: if knowledge {
                format!("knowledge:{id}:")
            } else {
                key.to_owned()
            },
            revision,
            source,
            payload: v,
        });
        best.sort_by(|a, b| {
            if a.named_issue != b.named_issue {
                return b.named_issue.cmp(&a.named_issue);
            }
            if !is_exact && a.score != b.score {
                return b.score.total_cmp(&a.score);
            }
            a.key.cmp(&b.key).then_with(|| b.revision.cmp(&a.revision))
        });
        best.truncate(limit);
        Ok(())
    };

    if let Some((predicate, param)) = direct {
        let mut stmt = db.prepare(&format!(
            "SELECT key,payload,body,latest FROM entries WHERE {predicate} ORDER BY key"
        ))?;
        let mut rows = stmt.query([param])?;
        while let Some(row) = rows.next()? {
            consider(row, 0.0, false)?;
        }
    } else if !query.expression.is_empty() {
        let scope = if archive {
            "(project=?2 OR ?3)"
        } else {
            "latest AND project IN ('',?2)"
        };
        let mut stmt = db.prepare(&format!(
            "SELECT key,payload,e.body,latest,bm25(search) FROM search JOIN entries e ON e.seq=search.rowid
             WHERE search MATCH ?1 AND {scope} ORDER BY bm25(search),key"
        ))?;
        let mut rows = if archive {
            stmt.query(rusqlite::params![
                &query.expression,
                &req.project,
                req.all_projects
            ])?
        } else {
            stmt.query([&query.expression, &req.project])?
        };
        while let Some(row) = rows.next()? {
            let key = row.get_ref(0)?.as_str()?;
            consider(row, scores.remove(key).unwrap_or_default(), false)?;
        }
    }
    if !scores.is_empty() {
        let mut remaining: Vec<_> = scores.into_iter().collect();
        remaining.sort_unstable_by(|a, b| a.0.cmp(&b.0));
        let mut stmt = db.prepare("SELECT key,payload,body,latest FROM entries WHERE key=?")?;
        for (key, cosine) in remaining {
            let mut rows = stmt.query([key])?;
            if let Some(row) = rows.next()? {
                consider(row, cosine, true)?;
            }
        }
    }
    diagnostics.sort_by(|a, b| text(a, "id").cmp(text(b, "id")));
    Ok(ranking)
}
