//! Explicit project associations. Checkout discovery belongs to the caller;
//! only normalized remote identities and explicit local root hashes are stored.

use anyhow::{ensure, Result};
use rusqlite::{Connection, OptionalExtension};

use crate::{
    events::{Actor, Event},
    secrets,
    store::now_rfc3339,
};

pub(crate) fn check_key(key: &str) -> Result<()> {
    secrets::check(&[("knowledge identifier", key)])?;
    ensure!(
        !key.is_empty()
            && key.len() <= 200
            && key
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"._:-".contains(&c)),
        "invalid knowledge identifier"
    );
    Ok(())
}

fn normalize_repo(raw: &str) -> Option<String> {
    if let Some(hash) = raw.strip_prefix("local:") {
        return (matches!(hash.len(), 40 | 64) && hash.bytes().all(|c| c.is_ascii_hexdigit()))
            .then(|| raw.to_ascii_lowercase());
    }
    let (host, path) = if let Some((scheme, rest)) = raw.split_once("://") {
        let default_port = match scheme {
            "https" => "443",
            "http" => "80",
            "ssh" => "22",
            "git" => "9418",
            _ => return None,
        };
        let (authority, path) = rest.split_once('/')?;
        let host = authority.rsplit('@').next()?;
        let host = match host.split_once(':') {
            Some((host, port)) if port == default_port => host,
            Some(_) => return None,
            None => host,
        };
        (host, path)
    } else if let Some((host, path)) = raw.split_once(':') {
        (host.rsplit('@').next()?, path)
    } else {
        raw.split_once('/')?
    };
    let path = path.strip_suffix('/').unwrap_or(path);
    let (owner, repo) = path.split_once('/')?;
    let repo = repo.strip_suffix(".git").unwrap_or(repo);
    let valid = |component: &str| {
        !matches!(component, "" | "." | "..")
            && component.len() <= 200
            && component
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c))
    };
    if !valid(host) || !valid(owner) || !valid(repo) {
        return None;
    }
    Some(format!("{}/{owner}/{repo}", host.to_ascii_lowercase()))
}

pub(crate) fn associate(
    conn: &Connection,
    project: &str,
    repo: Option<&str>,
    mission: Option<&str>,
) -> Result<()> {
    check_key(project)?;
    ensure!(
        repo.is_some() || mission.is_some(),
        "give --repo or --mission"
    );
    let repo = repo
        .map(|raw| {
            normalize_repo(raw).ok_or_else(|| anyhow::anyhow!("invalid repository identity"))
        })
        .transpose()?;
    if let Some(repo) = repo.as_deref() {
        secrets::check(&[("repository identity", repo)])?;
    }
    if let Some(mission) = mission {
        check_key(mission)?;
        ensure!(
            conn.query_row(
                "select exists(select 1 from issues where id=?1)",
                [mission],
                |r| r.get::<_, bool>(0)
            )?,
            "mission not found"
        );
    }
    let actor = Actor::resolve();
    secrets::check(&[("actor", &actor.name)])?;
    let now = now_rfc3339();
    conn.execute(
        "insert into knowledge_projects values (?1) on conflict do nothing",
        [project],
    )?;
    if let Some(repo) = repo.as_deref() {
        if conn.execute(
            "insert into knowledge_repos values (?1, ?2) on conflict do nothing",
            (repo, project),
        )? != 0
        {
            Event::memory(project, "knowledge_associated")
                .field("repo")
                .new(Some(repo))
                .log(conn, &actor, &now)?;
        } else {
            ensure!(
                resolve_repo(conn, repo)?.as_deref() == Some(project),
                "repository is already associated with another project"
            );
        }
    }
    if let Some(mission) = mission {
        if conn.execute(
            "insert into knowledge_missions values (?1, ?2) on conflict do nothing",
            (mission, project),
        )? != 0
        {
            Event::issue(mission, "knowledge_associated")
                .field("project")
                .new(Some(project))
                .log(conn, &actor, &now)?;
        } else {
            let existing: String = conn.query_row(
                "select project from knowledge_missions where mission_id=?1",
                [mission],
                |r| r.get(0),
            )?;
            ensure!(
                existing == project,
                "mission is already associated with another project"
            );
        }
    }
    Ok(())
}

pub(crate) fn resolve_repo(conn: &Connection, repo: &str) -> Result<Option<String>> {
    let Some(repo) = normalize_repo(repo) else {
        return Ok(None);
    };
    Ok(conn
        .query_row(
            "select project from knowledge_repos where repo=?1",
            [repo],
            |r| r.get(0),
        )
        .optional()?)
}

pub(crate) fn mission_projects(conn: &Connection, mission: &str) -> Result<Vec<String>> {
    // UNION terminates even if an imported parent chain has a cycle.
    let mut stmt = conn.prepare(
        "with recursive ancestry(id, parent_id) as (
            select id, parent_id from issues where id=?1
            union select i.id, i.parent_id from issues i join ancestry a on a.parent_id=i.id
         ) select distinct k.project from ancestry a join knowledge_missions k on k.mission_id=a.id",
    )?;
    let projects = stmt
        .query_map([mission], |r| r.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    Ok(projects)
}

pub(crate) fn resolve_mission(conn: &Connection, mission: &str) -> Result<Option<String>> {
    // Any disagreement in the ancestry is ambiguous.
    let mut projects = mission_projects(conn, mission)?;
    Ok(if projects.len() == 1 {
        projects.pop()
    } else {
        None
    })
}
