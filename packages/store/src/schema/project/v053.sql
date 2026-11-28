
CREATE TABLE agent_runtime (
  agent_id TEXT PRIMARY KEY REFERENCES principals(id),
  session_id TEXT NOT NULL,
  report TEXT NOT NULL,
  reported_at INTEGER NOT NULL
) STRICT;
