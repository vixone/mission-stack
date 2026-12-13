//! Deterministic read-only snapshot. A cursor binds its offset to the full
//! logical generation, including metadata changes that leave raw hashes intact.

use anyhow::{ensure, Context, Result};
use rusqlite::Connection;
use serde::Serialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::knowledge::{check_hash, hash};

const MAX_PAGE: usize = 1000;

#[derive(Default, Serialize)]
struct Page {
    records: Vec<Value>,
    knowledge: Vec<Value>,
    feedback: Vec<Value>,
    projects: Vec<Value>,
    repositories: Vec<Value>,
    missions: Vec<Value>,
}

type Visitor<'a> = dyn FnMut(&'static str, &Value, &[u8]) -> Result<()> + 'a;

struct Snapshot<'a> {
    visit: Option<&'a mut Visitor<'a>>,
    hasher: Sha256,
    page: Page,
    offset: usize,
    limit: usize,
    count: usize,
}

impl Snapshot<'_> {
    fn add(
        &mut self,
        section: &'static str,
        field: fn(&mut Page) -> &mut Vec<Value>,
        value: Value,
    ) -> Result<()> {
        let raw = serde_json::to_vec(&value)?;
        self.hasher.update(section);
        self.hasher.update((raw.len() as u64).to_be_bytes());
        self.hasher.update(&raw);
        if let Some(visit) = &mut self.visit {
            visit(section, &value, &raw)?;
        }
        if self.count >= self.offset && self.count - self.offset < self.limit {
            field(&mut self.page).push(value);
        }
        self.count += 1;
        Ok(())
    }

    fn source(
        &mut self,
        id: String,
        kind: &str,
        text: String,
        title: Option<String>,
        (project, ambiguous): (Option<String>, bool),
        metadata: Value,
    ) -> Result<()> {
        let mut row = json!({"id": id, "kind": kind, "hash": hash(&text), "text": text, "metadata": metadata});
        if let Some(title) = title {
            row["title"] = json!(title);
        }
        if ambiguous {
            row["ambiguous"] = json!(true);
        } else if let Some(project) = project {
            row["project"] = json!(project);
        }
        self.add("records", |page| &mut page.records, row)
    }
}

pub(crate) fn export(
    conn: &Connection,
    limit: Option<usize>,
    cursor: Option<&str>,
) -> Result<Value> {
    let (expected, offset) = match cursor {
        Some(value) => {
            let (generation, raw_offset) =
                value.split_once(':').context("invalid export cursor")?;
            check_hash(generation)?;
            let offset = raw_offset
                .parse::<usize>()
                .ok()
                .filter(|n| *n > 0)
                .context("invalid export cursor")?;
            (Some(generation), offset)
        }
        None => (None, 0),
    };
    if let Some(limit) = limit {
        ensure!(
            (1..=MAX_PAGE).contains(&limit),
            "export limit must be between 1 and {MAX_PAGE}"
        );
    }
    let mut snapshot = Snapshot {
        visit: None,
        hasher: generation(),
        page: Page::default(),
        offset,
        count: 0,
        limit: limit.unwrap_or(if cursor.is_some() {
            MAX_PAGE
        } else {
            usize::MAX
        }),
    };
    walk(conn, &mut snapshot)?;
    let generation = format!("{:x}", snapshot.hasher.finalize());
    ensure!(
        expected.is_none_or(|old| old == generation),
        "export generation changed; restart without a cursor"
    );
    ensure!(
        offset == 0 || offset < snapshot.count,
        "export cursor is past the end"
    );
    let next = snapshot.count.min(offset.saturating_add(snapshot.limit));
    let mut page = serde_json::to_value(snapshot.page)?;
    page["generation"] = json!(generation);
    page["complete"] = json!(next == snapshot.count);
    page["cursor"] = json!((next < snapshot.count).then(|| format!("{generation}:{next}")));
    page["offset"] = json!(offset);
    page["total"] = json!(snapshot.count);
    Ok(page)
}

pub(crate) fn generation() -> Sha256 {
    Sha256::new_with_prefix(b"mx-knowledge-export-v1\0")
}

/// Same bytes, ordering and generation as a complete export, without retaining a page.
/// The caller holds a read transaction for the duration of the projection.
pub(crate) fn stream(
    conn: &Connection,
    mut visit: impl FnMut(&'static str, &Value, &[u8]) -> Result<()>,
) -> Result<String> {
    let mut snapshot = Snapshot {
        visit: Some(&mut visit),
        hasher: generation(),
        page: Page::default(),
        offset: 0,
        limit: 0,
        count: 0,
    };
    // Only archive lookup accepts a pre-knowledge store. Never
    // treat a partial migration as an archive with no project associations.
    if crate::store::schema_version(conn)? == Some(1) {
        ensure!(!conn.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name GLOB 'knowledge_*'")?.exists([])?,
            "incomplete knowledge migration");
        export_sources(conn, &mut snapshot, "WITH projects(issue_id, project, ambiguous) AS (SELECT NULL,NULL,0 WHERE 0)")?;
    } else {
        walk(conn, &mut snapshot)?;
    }
    Ok(format!("{:x}", snapshot.hasher.finalize()))
}

fn walk(conn: &Connection, snapshot: &mut Snapshot<'_>) -> Result<()> {
    export_sources(conn, snapshot, SCOPES)?;
    export_knowledge(conn, snapshot)?;
    for (section, field, sql) in SECTIONS {
        let mut stmt = conn.prepare(sql)?;
        let mut rows = stmt.query([])?;
        while let Some(row) = rows.next()? {
            let raw: String = row.get(0)?;
            snapshot.add(section, *field, serde_json::from_str(&raw)?)?;
        }
    }
    Ok(())
}

fn export_sources(conn: &Connection, snapshot: &mut Snapshot<'_>, scopes: &str) -> Result<()> {
    let mut lessons = conn.prepare(
        "select key,text,json_object('created_at',created_at,'updated_at',updated_at) from memories order by key",
    )?;
    let mut rows = lessons.query([])?;
    while let Some(row) = rows.next()? {
        let key: String = row.get(0)?;
        let metadata: String = row.get(2)?;
        snapshot.source(
            format!("lesson:{key}"),
            "lesson",
            row.get(1)?,
            None,
            (None, false),
            serde_json::from_str(&metadata)?,
        )?;
    }

    let mut issues = conn.prepare(&format!("{scopes}
        select i.id,i.description,i.title,i.issue_type,p.project,coalesce(p.ambiguous,0),
          json_object('parent',i.parent_id,'design',i.design,'acceptance_criteria',i.acceptance_criteria,
            'notes',i.notes,'status',i.status,'priority',i.priority,'assignee',i.assignee,'owner',i.owner,
            'created_by',i.created_by,'created_at',i.created_at,'updated_at',i.updated_at,
            'started_at',i.started_at,'closed_at',i.closed_at,'close_reason',i.close_reason,
            'labels',json((select json_group_array(label) from
              (select label from labels where issue_id=i.id order by label))),
            'links',json((select json_group_array(json_object('type',type,'target',depends_on)) from
              (select type,depends_on from deps where issue_id=i.id order by type,depends_on))))
        from issues i left join projects p on p.issue_id=i.id order by i.id"))?;
    let mut rows = issues.query([])?;
    while let Some(row) = rows.next()? {
        let id: String = row.get(0)?;
        let kind: String = row.get(3)?;
        let metadata: String = row.get(6)?;
        snapshot.source(
            format!("issue:{id}"),
            &kind,
            row.get(1)?,
            Some(row.get(2)?),
            (row.get(4)?, row.get(5)?),
            serde_json::from_str(&metadata)?,
        )?;
    }

    let mut comments = conn.prepare(&format!(
        "{scopes}
        select c.id,c.text,p.project,coalesce(p.ambiguous,0),
          json_object('issue_id',c.issue_id,'author',c.author,'created_at',c.created_at)
        from comments c left join projects p on p.issue_id=c.issue_id order by c.id"
    ))?;
    let mut rows = comments.query([])?;
    while let Some(row) = rows.next()? {
        let id: i64 = row.get(0)?;
        let metadata: String = row.get(4)?;
        snapshot.source(
            format!("comment:{id}"),
            "comment",
            row.get(1)?,
            None,
            (row.get(2)?, row.get(3)?),
            serde_json::from_str(&metadata)?,
        )?;
    }
    Ok(())
}

fn export_knowledge(conn: &Connection, snapshot: &mut Snapshot<'_>) -> Result<()> {
    let mut revisions =
        conn.prepare("select id,revision,record from knowledge_revisions order by id,revision")?;
    let mut pins = conn.prepare(
        "select target_revision from knowledge_relationships
         where id=?1 and revision=?2 and type=?3 and target=?4",
    )?;
    let mut rows = revisions.query([])?;
    while let Some(row) = rows.next()? {
        let id: String = row.get(0)?;
        let revision: i64 = row.get(1)?;
        let raw: String = row.get(2)?;
        let mut record: Value = serde_json::from_str(&raw)?;
        if let Some(edges) = record.get_mut("relationships") {
            for edge in edges
                .as_array_mut()
                .context("invalid knowledge relationships")?
            {
                let kind = edge["type"].as_str().context("missing relationship type")?;
                let target = edge["target"]
                    .as_str()
                    .context("missing relationship target")?;
                let pinned: i64 = pins
                    .query_row((&id, revision, kind, target), |r| r.get(0))
                    .context("missing relationship target revision")?;
                edge["target_revision"] = json!(pinned);
            }
        }
        snapshot.add("knowledge", |page| &mut page.knowledge, record)?;
    }
    Ok(())
}

const SCOPES: &str = "with recursive scope(issue_id, project) as (
    select i.id,k.project from knowledge_missions k join issues i on i.id=k.mission_id
    union select i.id,s.project from issues i join scope s on s.issue_id=i.parent_id
), projects as (
    select issue_id,case when count(*)=1 then min(project) end as project,
      count(*)>1 as ambiguous from scope group by issue_id
)";

type Section = (&'static str, fn(&mut Page) -> &mut Vec<Value>, &'static str);
const SECTIONS: &[Section] = &[
    ("feedback", |page| &mut page.feedback,
        "select json_object('event_id',event_id,'id',id,'revision',revision,'kind',kind,
                            'source',json_object('id',source,'hash',hash)) from knowledge_feedback order by event_id"),
    ("projects", |page| &mut page.projects, "select json_object('id',id) from knowledge_projects order by id"),
    ("repositories", |page| &mut page.repositories,
        "select json_object('repo',repo,'project',project) from knowledge_repos order by repo"),
    ("missions", |page| &mut page.missions,
        "select json_object('mission_id',mission_id,'project',project) from knowledge_missions order by mission_id"),
];
