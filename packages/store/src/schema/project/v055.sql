
CREATE TABLE work_requests (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE COLLATE NOCASE,
  title TEXT NOT NULL,
  text TEXT NOT NULL DEFAULT '',
  spec TEXT,
  spec_rev INTEGER NOT NULL DEFAULT 0,
  accepted_spec_rev INTEGER,
  state TEXT NOT NULL CHECK (state IN ('inbox','shaping','building','done','cancelled')),
  cancel_pending INTEGER NOT NULL DEFAULT 0,
  rev INTEGER NOT NULL DEFAULT 1,
  chat_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  next_ticket INTEGER NOT NULL DEFAULT 1,
  origin TEXT,
  created_by TEXT NOT NULL REFERENCES principals(id),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;
CREATE INDEX work_requests_state ON work_requests(state, updated_at);

CREATE TABLE work_tickets (
  id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL REFERENCES work_requests(id),
  n INTEGER NOT NULL,
  title TEXT NOT NULL,
  text TEXT NOT NULL DEFAULT '',
  criteria TEXT NOT NULL DEFAULT '[]',
  criteria_rev INTEGER NOT NULL DEFAULT 1,
  profile TEXT,
  state TEXT NOT NULL CHECK (state IN
    ('backlog','ready','running','review','accepted','queue','done','cancelled','superseded')),
  purpose TEXT NOT NULL DEFAULT 'build' CHECK (purpose IN ('build','fix')),
  waits TEXT,
  note TEXT,
  fix_round INTEGER NOT NULL DEFAULT 0,
  holder TEXT REFERENCES principals(id),
  rev INTEGER NOT NULL DEFAULT 1,
  thread_id TEXT NOT NULL,
  created_by TEXT NOT NULL REFERENCES principals(id),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (request_id, n)
) STRICT;
CREATE INDEX work_tickets_state ON work_tickets(state, updated_at);

CREATE TABLE work_blocks (
  ticket_id TEXT NOT NULL REFERENCES work_tickets(id),
  blocked_by TEXT NOT NULL REFERENCES work_tickets(id),
  PRIMARY KEY (ticket_id, blocked_by)
) STRICT;

CREATE TABLE work_log (
  seq INTEGER PRIMARY KEY,
  item_kind TEXT NOT NULL CHECK (item_kind IN ('request','ticket')),
  item_id TEXT NOT NULL,
  rev INTEGER NOT NULL,
  op TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  from_state TEXT,
  to_state TEXT,
  note TEXT,
  message_id TEXT,
  created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX work_log_item ON work_log(item_id, seq);

CREATE TABLE work_dispatch (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL REFERENCES work_tickets(id),
  ticket_rev INTEGER NOT NULL,
  purpose TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('open','claimed','retired')),
  created_at INTEGER NOT NULL,
  ended_at INTEGER
) STRICT;
CREATE INDEX work_dispatch_open ON work_dispatch(state, created_at);
CREATE UNIQUE INDEX work_dispatch_one_live ON work_dispatch(ticket_id) WHERE state IN ('open','claimed');
