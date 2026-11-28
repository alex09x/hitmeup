
CREATE TABLE work_peer_maps(
    link_id TEXT NOT NULL,
    name TEXT NOT NULL,
    repo TEXT NOT NULL,
    url TEXT NOT NULL,
    branch TEXT NOT NULL,
    chat_id TEXT NOT NULL,
    owner TEXT NOT NULL REFERENCES principals(id),
    PRIMARY KEY(link_id,name)
) STRICT;
CREATE TABLE work_delegations(
    id TEXT NOT NULL,
    link_id TEXT NOT NULL,
    direction TEXT NOT NULL CHECK(direction IN ('out','in')),
    generation INTEGER NOT NULL,
    ticket_id TEXT NOT NULL,
    ticket_rev INTEGER NOT NULL,
    request_id TEXT,
    local_ticket TEXT,
    mapping TEXT NOT NULL,
    repo TEXT NOT NULL,
    url TEXT NOT NULL,
    branch TEXT NOT NULL,
    expected_base TEXT NOT NULL,
    profile TEXT,
    actor TEXT NOT NULL REFERENCES principals(id),
    state TEXT NOT NULL,
    brief TEXT NOT NULL,
    artifact TEXT,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY(link_id,id,direction)
) STRICT;
CREATE UNIQUE INDEX work_delegation_out_one ON work_delegations(local_ticket)
    WHERE direction='out' AND state NOT IN ('cancelled','revoked','accepted');
CREATE INDEX work_delegation_request ON work_delegations(request_id);
CREATE INDEX work_delegation_ticket ON work_delegations(local_ticket);
CREATE TABLE work_peer_outbox(
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    link_id TEXT NOT NULL,
    delegation_id TEXT NOT NULL,
    direction TEXT NOT NULL,
    generation INTEGER NOT NULL,
    event TEXT NOT NULL,
    sent_at INTEGER,
    next_at INTEGER NOT NULL
) STRICT;
CREATE TABLE work_peer_receipts(
    link_id TEXT NOT NULL,
    op INTEGER NOT NULL,
    digest BLOB NOT NULL,
    outcome TEXT NOT NULL,
    late_result TEXT,
    PRIMARY KEY(link_id,op)
) STRICT;
CREATE INDEX work_peer_outbox_due ON work_peer_outbox(sent_at,next_at);
