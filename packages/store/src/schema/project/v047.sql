
CREATE TABLE a2a_message_keys (
  peer_id TEXT NOT NULL REFERENCES a2a_peers(peer_id),
  message_key TEXT NOT NULL,
  digest BLOB,
  task_id TEXT NOT NULL REFERENCES a2a_tasks(id),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (peer_id, message_key)
) STRICT;
INSERT OR IGNORE INTO a2a_message_keys(peer_id, message_key, digest, task_id, created_at)
  SELECT t.peer_id, tm.a2a_message_id, NULL, t.id, m.created_at
  FROM a2a_task_messages tm JOIN a2a_tasks t ON t.id = tm.task_id
    JOIN messages m ON m.id = tm.message_id AND m.sender_id = t.peer_id
  ORDER BY m.seq;
UPDATE deliveries SET handed_at = CAST(strftime('%s','now') AS INTEGER) * 1000
  WHERE handed_at IS NULL AND message_id IN (
    SELECT tm.message_id FROM a2a_task_messages tm JOIN a2a_tasks t ON t.id = tm.task_id
      JOIN messages m ON m.id = tm.message_id AND m.sender_id = t.peer_id);
