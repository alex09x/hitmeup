
CREATE TABLE work_peer_parts (
    ticket_id TEXT PRIMARY KEY REFERENCES work_tickets(id),
    link_id TEXT NOT NULL,
    delegation_id TEXT NOT NULL,
    generation INTEGER NOT NULL,
    ordinal INTEGER NOT NULL,
    run_id TEXT REFERENCES work_runs(id),
    UNIQUE(link_id,delegation_id,generation,ordinal)
) STRICT;
