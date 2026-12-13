//! Versioned knowledge and evidence validation. All writer checks run in the
//! transaction that appends the revision and its audit event.

use std::collections::BTreeSet;

use anyhow::{ensure, Context, Result};
use chrono::{DateTime, TimeDelta, Utc};
use rusqlite::{Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::{
    events::{Actor, Event},
    projects::check_key,
    secrets,
    store::now_rfc3339,
};

pub(crate) fn hash(text: &str) -> String {
    format!("{:x}", Sha256::digest(text.as_bytes()))
}

pub(crate) fn check_hash(value: &str) -> Result<()> {
    ensure!(
        value.len() == 64
            && value
                .bytes()
                .all(|c| matches!(c, b'0'..=b'9' | b'a'..=b'f')),
        "invalid SHA-256 source hash"
    );
    Ok(())
}

#[derive(Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(crate) struct SourceRef {
    pub id: String,
    pub hash: String,
}

#[derive(Debug)]
pub(crate) struct Source {
    pub text: String,
    pub issue: Option<String>,
    evidence: Evidence,
}

#[derive(Debug, PartialEq, Eq)]
enum Evidence {
    Archive,
    Finding,
    Decision,
}

pub(crate) fn read_source(conn: &Connection, id: &str) -> Result<Option<Source>> {
    let Some((kind, key)) = id.split_once(':') else {
        return Ok(None);
    };
    if key.is_empty() {
        return Ok(None);
    }
    let result = match kind {
        "lesson" => conn.query_row("select text from memories where key=?1", [key], |r| {
            Ok(Source { text: r.get(0)?, issue: None, evidence: Evidence::Archive })
        }).optional()?,
        "issue" => conn.query_row(
            "select description, case when status='closed' then
                case when issue_type='decision' or title like '[decision] %' or exists (select 1 from labels where issue_id=i.id and label='decision') then 'decision'
                     when issue_type='finding' or title like '[finding] %' or exists (select 1 from labels where issue_id=i.id and label='finding') then 'finding' end
             end from issues i where id=?1", [key], |r| {
                let typed: Option<String> = r.get(1)?;
                let evidence = match typed.as_deref() {
                    Some("decision") => Evidence::Decision,
                    Some("finding") => Evidence::Finding,
                    _ => Evidence::Archive,
                };
                Ok(Source { text: r.get(0)?, issue: Some(key.to_owned()), evidence })
            },
        ).optional()?,
        "comment" => {
            let Ok(number) = key.parse::<i64>() else { return Ok(None) };
            if number <= 0 || number.to_string() != key { return Ok(None); }
            conn.query_row("select text, issue_id from comments where id=?1", [number], |r| {
                Ok(Source { text: r.get(0)?, issue: Some(r.get(1)?), evidence: Evidence::Archive })
            }).optional()?
        }
        _ => None,
    };
    Ok(result)
}

fn evidence(conn: &Connection, reference: &SourceRef) -> Result<Source> {
    check_key(&reference.id)?;
    check_hash(&reference.hash)?;
    let source =
        read_source(conn, &reference.id)?.context("knowledge evidence source not found")?;
    ensure!(
        hash(&source.text) == reference.hash,
        "knowledge evidence has changed"
    );
    Ok(source)
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Relationship {
    #[serde(rename = "type")]
    kind: RelationshipType,
    target: String,
}

macro_rules! enum_strings {
    ($name:ident { $($variant:ident),+ $(,)? }) => {
        #[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq, PartialOrd, Ord)]
        #[serde(rename_all = "snake_case")]
        enum $name { $($variant),+ }
    };
}

enum_strings!(Kind {
    Lesson,
    Decision,
    Fact,
    Preference
});
enum_strings!(Scope {
    Project,
    Transferable,
    Personal
});
enum_strings!(Authority {
    Verified,
    User,
    Inferred,
    Agreed
});
enum_strings!(Status {
    Established,
    Proposed,
    Retired,
    Superseded
});
enum_strings!(RelationshipType {
    Supersedes,
    Contradicts,
    DerivedFrom,
    AppliesTo,
    DependsOn
});

impl RelationshipType {
    fn as_str(self) -> &'static str {
        match self {
            Self::Supersedes => "supersedes",
            Self::Contradicts => "contradicts",
            Self::DerivedFrom => "derived_from",
            Self::AppliesTo => "applies_to",
            Self::DependsOn => "depends_on",
        }
    }
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Apply {
    id: String,
    expected_revision: i64,
    idempotency_key: String,
    kind: Kind,
    claim: String,
    rationale: String,
    applies_when: String,
    scope: Scope,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    project: Option<String>,
    authority: Authority,
    status: Status,
    sources: Vec<SourceRef>,
    verified_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    expires_at: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    relationships: Vec<Relationship>,
}

struct Stored {
    revision: i64,
    record: Value,
}

fn read_revision(conn: &Connection, id: &str, revision: Option<i64>) -> Result<Option<Stored>> {
    let row: Option<(i64, String)> = conn.query_row(
        "select revision, record from knowledge_revisions where id=?1 and (?2 is null or revision=?2)
         order by revision desc limit 1", (id, revision), |r| Ok((r.get(0)?, r.get(1)?)),
    ).optional()?;
    row.map(|(revision, record)| {
        Ok(Stored {
            revision,
            record: serde_json::from_str(&record)?,
        })
    })
    .transpose()
}

fn compatible_scope(request: &Apply, target: &Value) -> bool {
    match target["scope"].as_str() {
        Some("transferable") => true,
        Some("project") => {
            request.scope == Scope::Project
                && target["project"].as_str() == request.project.as_deref()
        }
        Some("personal") => request.scope == Scope::Personal,
        _ => false,
    }
}

fn validate_relationships(conn: &Connection, request: &Apply) -> Result<Vec<i64>> {
    let mut seen = BTreeSet::new();
    request.relationships.iter().map(|edge| {
        check_key(&edge.target)?;
        ensure!(edge.target != request.id && seen.insert((edge.kind, &edge.target)), "self or duplicate relationship");
        let target = read_revision(conn, &edge.target, None)?.context("relationship target not found")?;
        ensure!(compatible_scope(request, &target.record), "relationship crosses knowledge scopes");
        if edge.kind == RelationshipType::Supersedes {
            ensure!(target.record["scope"] == serde_json::to_value(request.scope)? && target.record["kind"] == serde_json::to_value(request.kind)?,
                "supersession must preserve scope and kind");
            ensure!(target.record["authority"] != "user" || request.authority == Authority::User,
                "only explicit user authority can supersede a user directive");
            let cycle = conn.query_row(
                "with recursive walk(id) as (select ?1 union
                 select r.target from knowledge_relationships r join walk w on r.id=w.id where r.type='supersedes')
                 select exists(select 1 from walk where id=?2)", (&edge.target, &request.id), |r| r.get::<_, bool>(0),
            )?;
            ensure!(!cycle, "cyclic supersession");
        }
        Ok(target.revision)
    }).collect()
}

fn validate_lifecycle(
    conn: &Connection,
    request: &Apply,
    current: Option<&Stored>,
    approve: bool,
) -> Result<()> {
    if let Some(current) = current {
        let record = &current.record;
        ensure!(
            record["kind"] == serde_json::to_value(request.kind)?
                && record["scope"] == serde_json::to_value(request.scope)?
                && record["project"].as_str() == request.project.as_deref(),
            "cannot change knowledge kind or scope"
        );
        ensure!(
            record["status"] != "retired" && record["status"] != "superseded",
            "terminal knowledge cannot be revised"
        );
        ensure!(
            record["status"] != "established" || request.status != Status::Proposed,
            "established knowledge cannot return to proposed"
        );
        ensure!(
            record["authority"] != "user" || request.authority == Authority::User,
            "cannot change user authority"
        );
    }
    if matches!(request.status, Status::Retired | Status::Superseded) {
        let current = current.context("terminal status requires a prior revision")?;
        ensure!(
            approve,
            "terminal lifecycle changes require --approve-lifecycle"
        );
        ensure!(
            current.record["status"] == "established",
            "terminal status requires established knowledge"
        );
        if request.status == Status::Superseded {
            validate_replacement(conn, &request.id, current.revision)?;
        }
    }
    Ok(())
}

fn validate_replacement(conn: &Connection, id: &str, revision: i64) -> Result<()> {
    #[derive(Deserialize)]
    struct Replacement {
        scope: Scope,
        project: Option<String>,
        authority: Authority,
        sources: Vec<SourceRef>,
        expires_at: Option<String>,
    }

    let mut stmt = conn.prepare(
        "select k.record from knowledge_relationships r join knowledge_revisions k using(id, revision)
         where r.target=?1 and r.target_revision=?2 and r.type='supersedes'
           and json_extract(k.record,'$.status')='established'
           and k.revision=(select max(revision) from knowledge_revisions where id=k.id)
           and not exists(select 1 from knowledge_feedback f
                          where f.id=k.id and f.revision=k.revision and f.kind='contradicted')
         order by k.id",
    )?;
    let mut rows = stmt.query((id, revision))?;
    let now = Utc::now();
    let mut last_rejection = None;
    while let Some(row) = rows.next()? {
        let raw: String = row.get(0)?;
        let replacement: Replacement = serde_json::from_str(&raw)?;
        let expires = replacement
            .expires_at
            .as_deref()
            .map(DateTime::parse_from_rfc3339)
            .transpose()?;
        if expires.is_some_and(|expires| expires <= now) {
            continue;
        }
        // Established user authority was already attested when this revision was written.
        match validate_source_bindings(
            conn,
            replacement.scope,
            replacement.project.as_deref(),
            replacement.authority,
            &replacement.sources,
            true,
        ) {
            Ok(()) => return Ok(()),
            Err(err) => last_rejection = Some(err),
        }
    }
    let message = "superseded knowledge needs a usable established replacement";
    Err(last_rejection.map_or_else(|| anyhow::anyhow!(message), |err| err.context(message)))
}

fn validate_dates(request: &Apply) -> Result<Option<String>> {
    let verified = DateTime::parse_from_rfc3339(&request.verified_at)
        .map_err(|_| anyhow::anyhow!("invalid verified_at"))?;
    let expiry = request
        .expires_at
        .as_deref()
        .map(DateTime::parse_from_rfc3339)
        .transpose()
        .map_err(|_| anyhow::anyhow!("invalid expires_at"))?;
    ensure!(
        verified <= Utc::now() + TimeDelta::minutes(5),
        "verification time is in the future"
    );
    ensure!(
        expiry.is_none_or(|expires| expires > verified),
        "expiry must follow verification"
    );
    ensure!(
        request.kind != Kind::Preference || expiry.is_none(),
        "preferences do not expire"
    );
    if request.kind == Kind::Fact && request.status == Status::Established {
        let bound = verified
            .checked_add_signed(TimeDelta::days(90))
            .context("invalid verification time")?;
        let expires = expiry.unwrap_or(bound);
        ensure!(
            expires <= bound && expires > Utc::now(),
            "established facts require fresh evidence within 90 days"
        );
        return Ok(Some(expires.to_rfc3339()));
    }
    ensure!(
        request.status != Status::Established || expiry.is_none_or(|expires| expires > Utc::now()),
        "cannot establish expired knowledge"
    );
    Ok(request.expires_at.clone())
}

fn validate_source_bindings(
    conn: &Connection,
    scope: Scope,
    project: Option<&str>,
    authority: Authority,
    sources: &[SourceRef],
    established: bool,
) -> Result<()> {
    ensure!(
        (1..=64).contains(&sources.len()),
        "knowledge needs 1 to 64 sources"
    );
    let mut seen = BTreeSet::new();
    let mut verifying = false;
    let mut scoped = false;
    for reference in sources {
        ensure!(seen.insert(&reference.id), "duplicate evidence source");
        let source = evidence(conn, reference)?;
        if let Some(issue) = &source.issue {
            let projects = crate::projects::mission_projects(conn, issue)?;
            ensure!(projects.len() <= 1, "evidence has ambiguous project scope");
            if let Some(source_project) = projects.first() {
                ensure!(
                    scope == Scope::Project && project == Some(source_project.as_str()),
                    "evidence belongs to another scope"
                );
                scoped = true;
            }
        }
        verifying |= !source.text.trim().is_empty()
            && match authority {
                Authority::Verified => source.evidence == Evidence::Finding,
                Authority::Agreed => source.evidence == Evidence::Decision,
                Authority::User => true,
                Authority::Inferred => false,
            };
    }
    ensure!(
        scope != Scope::Project || scoped,
        "project knowledge requires evidence tied to the project"
    );
    ensure!(
        !established || verifying,
        "established knowledge requires evidence that supports its authority"
    );
    ensure!(
        scope != Scope::Transferable || !established || authority == Authority::Verified,
        "established transferable guidance requires verified evidence"
    );
    Ok(())
}

pub(crate) fn apply(
    conn: &Connection,
    request: Apply,
    attest_user: bool,
    approve: bool,
) -> Result<Value> {
    check_key(&request.id)?;
    check_key(&request.idempotency_key)?;
    let actor = Actor::resolve();
    secrets::check(&[
        ("claim", &request.claim),
        ("rationale", &request.rationale),
        ("applies_when", &request.applies_when),
        ("actor", &actor.name),
    ])?;
    for text in [&request.claim, &request.rationale, &request.applies_when] {
        ensure!(
            !text.trim().is_empty() && text.len() <= 64 * 1024,
            "invalid knowledge text length"
        );
    }
    if let Some(project) = &request.project {
        check_key(project)?;
        ensure!(
            conn.query_row(
                "select exists(select 1 from knowledge_projects where id=?1)",
                [project],
                |r| r.get::<_, bool>(0)
            )?,
            "unknown project"
        );
    }
    ensure!(
        request.project.is_some() == (request.scope == Scope::Project),
        "only project scope takes a project"
    );
    ensure!(request.expected_revision >= 0, "negative expected revision");
    let request_hash = hash(&serde_json::to_string(&request)?);
    let replay: Option<(String, String, i64)> = conn
        .query_row(
            "select request_hash,id,revision from knowledge_requests where idempotency_key=?1",
            [&request.idempotency_key],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?;
    if let Some((previous, id, revision)) = replay {
        ensure!(
            previous == request_hash,
            "idempotency key reused with a different request"
        );
        return Ok(read_revision(conn, &id, Some(revision))?
            .context("missing replay revision")?
            .record);
    }
    let current = read_revision(conn, &request.id, None)?;
    ensure!(
        current.as_ref().map_or(0, |row| row.revision) == request.expected_revision,
        "stale expected revision"
    );
    validate_lifecycle(conn, &request, current.as_ref(), approve)?;
    ensure!(
        request.authority != Authority::User || attest_user,
        "user authority requires --attest-user"
    );
    validate_source_bindings(
        conn,
        request.scope,
        request.project.as_deref(),
        request.authority,
        &request.sources,
        request.status == Status::Established,
    )?;
    ensure!(
        request.authority != Authority::Inferred || request.status == Status::Proposed,
        "inferred authority can only propose knowledge"
    );
    let expires = validate_dates(&request)?;
    ensure!(
        request.relationships.len() <= 64,
        "too many knowledge relationships"
    );
    let targets = validate_relationships(conn, &request)?;
    let revision = request
        .expected_revision
        .checked_add(1)
        .context("revision overflow")?;
    let mut record = serde_json::to_value(&request)?;
    let object = record.as_object_mut().expect("Apply is an object");
    object.remove("expected_revision");
    object.remove("idempotency_key");
    object.insert("contract_version".into(), json!("knowledge-v1"));
    object.insert("revision".into(), json!(revision));
    object.insert(
        "freshness".into(),
        json!(if expires.is_some() {
            "expires"
        } else {
            "until_changed"
        }),
    );
    if let Some(expires) = expires {
        object.insert("expires_at".into(), json!(expires));
    }
    conn.execute(
        "insert into knowledge_revisions values (?1,?2,?3)",
        (&request.id, revision, record.to_string()),
    )?;
    conn.execute(
        "insert into knowledge_requests values (?1,?2,?3,?4)",
        (
            &request.idempotency_key,
            request_hash,
            &request.id,
            revision,
        ),
    )?;
    for reference in &request.sources {
        conn.execute(
            "insert into knowledge_sources values (?1,?2,?3,?4)",
            (&request.id, revision, &reference.id, &reference.hash),
        )?;
    }
    for (edge, target_revision) in request.relationships.iter().zip(targets) {
        conn.execute(
            "insert into knowledge_relationships values (?1,?2,?3,?4,?5)",
            (
                &request.id,
                revision,
                edge.kind.as_str(),
                &edge.target,
                target_revision,
            ),
        )?;
    }
    Event::memory(&request.id, "knowledge_revised")
        .field("revision")
        .new(Some(&revision.to_string()))
        .log(conn, &actor, &now_rfc3339())?;
    Ok(record)
}

pub(crate) fn get(conn: &Connection, id: &str, revision: Option<i64>) -> Result<Value> {
    check_key(id)?;
    let stored = read_revision(conn, id, revision)?.context("knowledge revision not found")?;
    Ok(stored.record)
}

enum_strings!(FeedbackKind {
    Applied,
    Confirmed,
    Contradicted
});

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Feedback {
    event_id: String,
    id: String,
    revision: i64,
    kind: FeedbackKind,
    source: SourceRef,
}

pub(crate) fn feedback(conn: &Connection, request: Feedback) -> Result<Value> {
    check_key(&request.event_id)?;
    check_key(&request.id)?;
    let actor = Actor::resolve();
    secrets::check(&[("actor", &actor.name)])?;
    let kind = match request.kind {
        FeedbackKind::Applied => "applied",
        FeedbackKind::Confirmed => "confirmed",
        FeedbackKind::Contradicted => "contradicted",
    };
    let replay: Option<(String, i64, String, String, String)> = conn
        .query_row(
            "select id,revision,kind,source,hash from knowledge_feedback where event_id=?1",
            [&request.event_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
        )
        .optional()?;
    if let Some((id, revision, previous_kind, source, hash)) = replay {
        ensure!(
            id == request.id
                && revision == request.revision
                && previous_kind == kind
                && source == request.source.id
                && hash == request.source.hash,
            "feedback event ID reused with different content"
        );
        return Ok(serde_json::to_value(request)?);
    }
    let record = get(conn, &request.id, Some(request.revision))?;
    let source = evidence(conn, &request.source)?;
    if let Some(issue) = &source.issue {
        let projects = crate::projects::mission_projects(conn, issue)?;
        ensure!(
            projects.is_empty()
                || (projects.len() == 1 && record["project"].as_str() == Some(&projects[0])),
            "feedback evidence belongs to another scope"
        );
    }
    if request.kind != FeedbackKind::Applied {
        ensure!(
            matches!(source.evidence, Evidence::Finding | Evidence::Decision)
                && !source.text.trim().is_empty(),
            "confirmation and contradiction require a closed finding or decision"
        );
        ensure!(!conn.query_row(
            "select exists(select 1 from knowledge_sources where id=?1 and revision=?2 and source=?3)",
            (&request.id, request.revision, &request.source.id), |r| r.get::<_, bool>(0),
        )?, "confirmation and contradiction require independent evidence");
    }
    conn.execute(
        "insert into knowledge_feedback values (?1,?2,?3,?4,?5,?6)",
        (
            &request.event_id,
            &request.id,
            request.revision,
            kind,
            &request.source.id,
            &request.source.hash,
        ),
    )?;
    Event::memory(&request.id, "knowledge_feedback")
        .field(kind)
        .new(Some(&request.event_id))
        .log(conn, &actor, &now_rfc3339())?;
    Ok(serde_json::to_value(request)?)
}
