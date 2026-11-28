-- hmu:rebuild group_events
CREATE TABLE group_events_new (
  group_id TEXT NOT NULL REFERENCES shared_groups(group_id),
  gseq INTEGER NOT NULL,
  epoch INTEGER NOT NULL,
  event_id TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL CHECK (kind IN ('message.created','message.edited','message.deleted')),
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
INSERT INTO group_events_new SELECT group_id, gseq, epoch, event_id, kind, message_id, creation_gseq,
  body, original_digest, redacted_by_gseq, redaction_reason, at FROM group_events;
DROP TABLE group_events;
ALTER TABLE group_events_new RENAME TO group_events;
CREATE INDEX group_events_message ON group_events(message_id) WHERE message_id IS NOT NULL;
INSERT OR IGNORE INTO shared_groups(group_id, shared_at)
  SELECT json_extract(j.value, '$.id'), l.created_at FROM links l, json_each(l.share_out) j
  WHERE l.state='active' AND json_extract(j.value, '$.id') IN (SELECT id FROM groups);
