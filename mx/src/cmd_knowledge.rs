use std::io::{self, Read};

use anyhow::{ensure, Result};
use clap::Subcommand;
use serde::de::DeserializeOwned;
use serde_json::json;

use crate::{
    knowledge, knowledge_export, knowledge_work, projects,
    store::{schema_version, Store, SCHEMA_VERSION},
};

#[derive(Subcommand)]
pub enum KnowledgeCommand {
    /// Back up a v1 store and explicitly upgrade it to v2.
    Init,
    /// Append one sourced revision from JSON on stdin.
    Apply {
        /// Attest that the named evidence records explicit user direction.
        #[arg(long)]
        attest_user: bool,
        /// Explicitly approve changing established knowledge to a terminal state.
        #[arg(long)]
        approve_lifecycle: bool,
    },
    /// Record one evidence-backed application, confirmation or contradiction on stdin.
    Feedback,
    /// Export a read-only snapshot of raw sources and versioned knowledge.
    Export {
        /// Maximum rows across all sections; omit on the first page for a full export.
        #[arg(long)]
        limit: Option<usize>,
        /// Resume after the last row of an earlier page in the same generation.
        #[arg(long)]
        cursor: Option<String>,
    },
    /// Claim or complete a checkpoint using JSON on stdin (use a unique lease owner per attempt).
    Work,
    /// Retrieve the latest or a specific immutable revision.
    Get {
        #[arg(long)]
        id: String,
        #[arg(long)]
        revision: Option<i64>,
    },
    /// Associate a repository and/or mission with a project.
    Associate {
        #[arg(long)]
        project: String,
        #[arg(long)]
        repo: Option<String>,
        #[arg(long)]
        mission: Option<String>,
    },
    /// Resolve a project from a repository or mission identity.
    Resolve {
        #[arg(long, required_unless_present = "mission", conflicts_with = "mission")]
        repo: Option<String>,
        #[arg(long)]
        mission: Option<String>,
    },
}

impl KnowledgeCommand {
    pub fn read_only(&self) -> bool {
        matches!(
            self,
            Self::Resolve { .. } | Self::Get { .. } | Self::Export { .. }
        )
    }
}

pub(crate) fn require_v2(conn: &rusqlite::Connection) -> Result<()> {
    ensure!(
        schema_version(conn)? == Some(SCHEMA_VERSION),
        "run mx knowledge init first"
    );
    Ok(())
}

fn read_request<T: DeserializeOwned>(json_out: bool) -> Result<T> {
    ensure!(json_out, "this command requires --json");
    const MAX_REQUEST_BYTES: u64 = 256 * 1024;
    let mut bytes = Vec::new();
    io::stdin()
        .lock()
        .take(MAX_REQUEST_BYTES + 1)
        .read_to_end(&mut bytes)?;
    ensure!(
        bytes.len() as u64 <= MAX_REQUEST_BYTES,
        "knowledge request is too large"
    );
    // serde's diagnostics can quote field values. Do not echo untrusted input.
    serde_json::from_slice(&bytes).map_err(|_| anyhow::anyhow!("invalid knowledge request JSON"))
}

pub fn run(store: &mut Store, command: KnowledgeCommand, json_out: bool) -> Result<()> {
    match command {
        KnowledgeCommand::Init => {
            let backup = store.init_knowledge()?;
            if json_out {
                println!("{}", json!({"schema_version": 2, "backup": backup}));
            } else if let Some(path) = backup {
                println!(
                    "Knowledge schema initialized. Recovery backup: {}",
                    path.display()
                );
            } else {
                println!("Knowledge schema already initialized.");
            }
            Ok(())
        }
        KnowledgeCommand::Apply {
            attest_user,
            approve_lifecycle,
        } => {
            let request = read_request(json_out)?;
            let record = store.write(|tx| {
                require_v2(tx)?;
                knowledge::apply(tx, request, attest_user, approve_lifecycle)
            })?;
            println!("{record}");
            Ok(())
        }
        KnowledgeCommand::Feedback => {
            let request = read_request(json_out)?;
            let feedback = store.write(|tx| {
                require_v2(tx)?;
                knowledge::feedback(tx, request)
            })?;
            println!("{feedback}");
            Ok(())
        }
        KnowledgeCommand::Export { limit, cursor } => {
            ensure!(json_out, "this command requires --json");
            let tx = store.conn().unchecked_transaction()?;
            require_v2(&tx)?;
            let snapshot = knowledge_export::export(&tx, limit, cursor.as_deref())?;
            tx.commit()?;
            println!("{snapshot}");
            Ok(())
        }
        KnowledgeCommand::Work => {
            let request = read_request(json_out)?;
            let claimed = store.write(|tx| {
                require_v2(tx)?;
                knowledge_work::work(tx, request)
            })?;
            println!("{}", json!({"claimed": claimed}));
            Ok(())
        }
        KnowledgeCommand::Get { id, revision } => {
            require_v2(store.conn())?;
            let record = knowledge::get(store.conn(), &id, revision)?;
            if json_out {
                println!("{record}");
            } else {
                println!("{}", record["claim"].as_str().unwrap_or_default());
            }
            Ok(())
        }
        KnowledgeCommand::Associate {
            project,
            repo,
            mission,
        } => {
            store.write(|tx| {
                require_v2(tx)?;
                projects::associate(tx, &project, repo.as_deref(), mission.as_deref())
            })?;
            if json_out {
                println!("{}", json!({"project": project}));
            } else {
                println!("{project}");
            }
            Ok(())
        }
        KnowledgeCommand::Resolve { repo, mission } => {
            let conn = store.conn();
            let (project, ambiguous) = if schema_version(conn)? != Some(SCHEMA_VERSION) {
                (None, false)
            } else if let Some(repo) = repo {
                (projects::resolve_repo(conn, &repo)?, false)
            } else if let Some(mission) = mission {
                let tx = conn.unchecked_transaction()?;
                let project = projects::resolve_mission(&tx, &mission)?;
                let ambiguous =
                    project.is_none() && projects::mission_projects(&tx, &mission)?.len() > 1;
                tx.commit()?;
                (project, ambiguous)
            } else {
                unreachable!("clap requires --repo or --mission")
            };
            if json_out {
                println!("{}", json!({"project": project, "ambiguous": ambiguous}));
            } else if let Some(project) = project {
                println!("{project}");
            }
            Ok(())
        }
    }
}
