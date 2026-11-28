
ALTER TABLE fed_dms ADD COLUMN applied_pos INTEGER NOT NULL DEFAULT 0;
CREATE TABLE fed_dm_erased (
  thread_id TEXT NOT NULL REFERENCES fed_dms(thread_id),
  message_id TEXT NOT NULL,
  erased_at INTEGER NOT NULL,
  PRIMARY KEY (thread_id, message_id)
) STRICT;
ALTER TABLE fed_dm_outbox ADD COLUMN next_attempt_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE fed_dm_outbox ADD COLUMN dropped_at INTEGER;
ALTER TABLE fed_dm_outbox ADD COLUMN last_error TEXT;
