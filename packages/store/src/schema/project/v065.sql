
CREATE TABLE work_shapes (
    request_id TEXT PRIMARY KEY REFERENCES work_requests(id),
    status TEXT NOT NULL,
    round INTEGER NOT NULL DEFAULT 0,
    questions TEXT,
    answers TEXT,
    plan TEXT,
    feedback TEXT,
    why TEXT,
    failed INTEGER NOT NULL DEFAULT 0,
    returns INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE TABLE work_shape_runs (
    id TEXT PRIMARY KEY,
    request_id TEXT NOT NULL REFERENCES work_requests(id),
    request_rev INTEGER NOT NULL,
    agent_id TEXT NOT NULL REFERENCES principals(id),
    device_id TEXT NOT NULL,
    lease_until INTEGER NOT NULL,
    state TEXT NOT NULL,
    repo TEXT NOT NULL,
    url TEXT NOT NULL,
    base TEXT NOT NULL,
    profiles TEXT NOT NULL,
    base_sha TEXT,
    claim_key TEXT NOT NULL,
    claim_digest BLOB NOT NULL,
    end_key TEXT,
    end_digest BLOB,
    outcome TEXT,
    UNIQUE(device_id, claim_key)
) STRICT;
CREATE UNIQUE INDEX work_shape_active ON work_shape_runs(request_id) WHERE state='running';
CREATE INDEX work_shape_expiry ON work_shape_runs(lease_until) WHERE state='running';
CREATE TABLE work_shape_tickets (ticket_id TEXT PRIMARY KEY REFERENCES work_tickets(id)) STRICT;
