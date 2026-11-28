
CREATE TABLE worker_agent_checks (
 id TEXT PRIMARY KEY,
 worker_id TEXT NOT NULL REFERENCES workers(id),
 agent TEXT NOT NULL,
 digest TEXT NOT NULL,
 state TEXT NOT NULL CHECK (state IN ('pending','taken','done','expired')),
 created_at INTEGER NOT NULL,
 taken_at INTEGER,
 finished_at INTEGER,
 result TEXT,
 reason TEXT
) STRICT;
CREATE INDEX worker_agent_checks_queue ON worker_agent_checks(worker_id, state, created_at);
CREATE INDEX worker_agent_checks_agent ON worker_agent_checks(worker_id, agent, created_at);
ALTER TABLE worker_catalogs ADD COLUMN checks_rev INTEGER NOT NULL DEFAULT 0;
