
ALTER TABLE group_members ADD COLUMN joined_seq INTEGER NOT NULL DEFAULT 0;
UPDATE group_members SET joined_seq = (SELECT COALESCE(MAX(seq), 0) FROM events);

CREATE TABLE operations (               -- Idempotency-Key records for writes in this project
  principal TEXT NOT NULL,
  endpoint TEXT NOT NULL,
  key TEXT NOT NULL,
  request_digest BLOB NOT NULL,
  status INTEGER NOT NULL,
  response TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (principal, endpoint, key)
) STRICT;
