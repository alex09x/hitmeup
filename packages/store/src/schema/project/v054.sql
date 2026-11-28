
DROP TABLE agent_runtime;
CREATE TABLE agent_runtime (
  agent_id TEXT NOT NULL REFERENCES principals(id),
  session_id TEXT NOT NULL,
  report TEXT NOT NULL,
  reported_at INTEGER NOT NULL,
  PRIMARY KEY (agent_id, session_id)
) STRICT;
CREATE INDEX agent_runtime_by_time ON agent_runtime(agent_id, reported_at);
