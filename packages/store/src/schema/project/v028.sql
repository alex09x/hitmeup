
ALTER TABLE remote_seats ADD COLUMN display_name TEXT;
ALTER TABLE remote_seats ADD COLUMN roles TEXT NOT NULL DEFAULT '[]';
ALTER TABLE replica_groups ADD COLUMN seat_epoch INTEGER NOT NULL DEFAULT 0;
ALTER TABLE replica_groups ADD COLUMN seat_digest TEXT;
CREATE TABLE message_remote_targets (
  message_id TEXT NOT NULL REFERENCES messages(id),
  principal_id TEXT NOT NULL REFERENCES principals(id),
  attention TEXT NOT NULL CHECK (attention IN ('wake','passive')),
  reason TEXT,
  PRIMARY KEY (message_id, principal_id)
) STRICT;
