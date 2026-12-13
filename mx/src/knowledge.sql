-- Applied by mx knowledge init under the same writer lock as its recovery backup.
CREATE TABLE knowledge_projects (
  id TEXT PRIMARY KEY
) STRICT;
CREATE TABLE knowledge_repos (
  repo TEXT PRIMARY KEY,
  project TEXT NOT NULL REFERENCES knowledge_projects(id)
) STRICT;
CREATE TABLE knowledge_missions (
  mission_id TEXT PRIMARY KEY,
  project TEXT NOT NULL REFERENCES knowledge_projects(id)
) STRICT;
CREATE TABLE knowledge_revisions (
  id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision > 0),
  record TEXT NOT NULL CHECK (json_valid(record) AND json_type(record) = 'object'),
  PRIMARY KEY (id, revision)
) STRICT;
CREATE TABLE knowledge_requests (
  idempotency_key TEXT PRIMARY KEY,
  request_hash TEXT NOT NULL,
  id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  FOREIGN KEY (id, revision) REFERENCES knowledge_revisions(id, revision)
) STRICT;
CREATE TABLE knowledge_sources (
  id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  source TEXT NOT NULL,
  hash TEXT NOT NULL,
  PRIMARY KEY (id, revision, source),
  FOREIGN KEY (id, revision) REFERENCES knowledge_revisions(id, revision)
) STRICT;
CREATE TABLE knowledge_relationships (
  id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  type TEXT NOT NULL,
  target TEXT NOT NULL,
  target_revision INTEGER NOT NULL,
  PRIMARY KEY (id, revision, type, target),
  FOREIGN KEY (id, revision) REFERENCES knowledge_revisions(id, revision),
  FOREIGN KEY (target, target_revision) REFERENCES knowledge_revisions(id, revision)
) STRICT;
CREATE TABLE knowledge_feedback (
  event_id TEXT PRIMARY KEY,
  id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('applied', 'confirmed', 'contradicted')),
  source TEXT NOT NULL,
  hash TEXT NOT NULL,
  FOREIGN KEY (id, revision) REFERENCES knowledge_revisions(id, revision)
) STRICT;
CREATE INDEX knowledge_feedback_target ON knowledge_feedback(id, revision, kind);
CREATE TABLE knowledge_work (
  id TEXT NOT NULL,
  revision TEXT NOT NULL,
  policy TEXT NOT NULL,
  owner TEXT NOT NULL,
  expires INTEGER NOT NULL,
  attempts INTEGER NOT NULL CHECK (attempts > 0),
  outcome TEXT,
  PRIMARY KEY (id, revision, policy)
) STRICT;
