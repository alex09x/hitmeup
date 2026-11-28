
ALTER TABLE work_tickets ADD COLUMN queue_hold INTEGER NOT NULL DEFAULT 0;
CREATE TABLE work_queue_devices (
  device_id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES principals(id),
  repo TEXT NOT NULL,
  url TEXT NOT NULL,
  branch TEXT NOT NULL,
  revoked_at INTEGER
) STRICT;
CREATE TABLE work_queue (
  id INTEGER PRIMARY KEY,
  ticket_id TEXT NOT NULL REFERENCES work_tickets(id),
  accepted_rev INTEGER NOT NULL,
  candidate_id TEXT NOT NULL REFERENCES work_runs(id),
  repo TEXT NOT NULL,
  url TEXT NOT NULL,
  branch TEXT NOT NULL,
  phase TEXT NOT NULL CHECK(phase IN ('waiting','checking','landing','unknown','done','retired')),
  fence INTEGER NOT NULL DEFAULT 0,
  device_id TEXT,
  lease_until INTEGER,
  old_sha TEXT,
  head_sha TEXT,
  observed_sha TEXT,
  checks TEXT,
  cancel INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE UNIQUE INDEX work_queue_ticket ON work_queue(ticket_id)
  WHERE phase IN ('waiting','checking','landing','unknown');
CREATE UNIQUE INDEX work_queue_base ON work_queue(url,branch)
  WHERE phase IN ('checking','landing','unknown');
CREATE INDEX work_queue_order ON work_queue(repo,phase,id);
