
CREATE TABLE shared_groups (
  group_id TEXT PRIMARY KEY REFERENCES groups(id),
  epoch INTEGER NOT NULL DEFAULT 1,
  head INTEGER NOT NULL DEFAULT 0,
  shared_at INTEGER NOT NULL
) STRICT;
CREATE TABLE group_events (
  group_id TEXT NOT NULL REFERENCES shared_groups(group_id),
  gseq INTEGER NOT NULL,
  epoch INTEGER NOT NULL,
  event_id TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL CHECK (kind IN ('message.created','message.deleted')),
  message_id TEXT,
  creation_gseq INTEGER,
  body TEXT,
  original_digest TEXT NOT NULL,
  redacted_by_gseq INTEGER,
  redaction_reason TEXT,
  at INTEGER NOT NULL,
  PRIMARY KEY (group_id, gseq),
  CHECK ((body IS NULL) = (redacted_by_gseq IS NOT NULL))
) STRICT;
CREATE INDEX group_events_message ON group_events(message_id) WHERE message_id IS NOT NULL;
ALTER TABLE messages ADD COLUMN creation_gseq INTEGER;
CREATE TABLE fed_outbox (
  id INTEGER PRIMARY KEY,
  link_id TEXT NOT NULL REFERENCES links(id),
  group_id TEXT NOT NULL,
  gseq INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  sent_at INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0,
  UNIQUE (link_id, group_id, gseq),
  FOREIGN KEY (group_id, gseq) REFERENCES group_events(group_id, gseq)
) STRICT;
