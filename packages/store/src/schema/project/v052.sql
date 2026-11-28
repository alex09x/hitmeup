
CREATE TABLE dm_members (
  thread_id TEXT NOT NULL REFERENCES dm_threads(id),
  principal_id TEXT NOT NULL,
  PRIMARY KEY (principal_id, thread_id)
) STRICT, WITHOUT ROWID;
INSERT OR IGNORE INTO dm_members(thread_id, principal_id)
  SELECT d.id, j.value FROM dm_threads d,
    json_each(substr(d.participants, 1, instr(d.participants || '#', '#') - 1)) j;
CREATE INDEX group_members_by_principal ON group_members(principal_id, group_id) WHERE left_at IS NULL;
