
CREATE TABLE work_repos (
  name TEXT PRIMARY KEY COLLATE NOCASE,
  url TEXT NOT NULL,
  base TEXT NOT NULL,
  set_by TEXT NOT NULL REFERENCES principals(id),
  set_at INTEGER NOT NULL
) STRICT;

CREATE TABLE work_profiles (
  name TEXT NOT NULL COLLATE NOCASE,
  rev INTEGER NOT NULL,
  repo TEXT NOT NULL,
  checks TEXT NOT NULL,
  timeout_s INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  set_by TEXT NOT NULL REFERENCES principals(id),
  set_at INTEGER NOT NULL,
  PRIMARY KEY (name, rev)
) STRICT;

CREATE TABLE work_runners (
  agent_id TEXT NOT NULL REFERENCES principals(id),
  device_id TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('isolated','unconfined')),
  allowed_by TEXT NOT NULL REFERENCES principals(id),
  allowed_at INTEGER NOT NULL,
  revoked_at INTEGER,
  PRIMARY KEY (agent_id, device_id)
) STRICT;

CREATE TABLE work_runs (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL REFERENCES work_tickets(id),
  purpose TEXT NOT NULL,
  fence INTEGER NOT NULL,
  agent_id TEXT NOT NULL REFERENCES principals(id),
  session_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('isolated','unconfined')),
  machine TEXT,
  ticket_rev INTEGER NOT NULL,
  criteria_rev INTEGER NOT NULL,
  repo TEXT NOT NULL,
  repo_url TEXT NOT NULL,
  base TEXT NOT NULL,
  profile TEXT NOT NULL,
  profile_rev INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('claimed','done','failed','expired','retired')),
  lease_until INTEGER NOT NULL,
  token_hash BLOB NOT NULL,
  claim_key TEXT NOT NULL,
  end_key TEXT,
  base_sha TEXT,
  head_sha TEXT,
  ref TEXT,
  report TEXT,
  facts TEXT,
  why TEXT,
  created_at INTEGER NOT NULL,
  ended_at INTEGER,
  UNIQUE (ticket_id, fence),
  UNIQUE (agent_id, claim_key)
) STRICT;
CREATE INDEX work_runs_live ON work_runs(state, lease_until);

ALTER TABLE work_tickets ADD COLUMN fence INTEGER NOT NULL DEFAULT 0;
ALTER TABLE work_tickets ADD COLUMN failed_runs INTEGER NOT NULL DEFAULT 0;
