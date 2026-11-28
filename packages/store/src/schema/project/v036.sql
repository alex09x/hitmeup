
CREATE TABLE fed_dms (
  thread_id TEXT PRIMARY KEY REFERENCES dm_threads(id),
  link_id TEXT NOT NULL REFERENCES links(id),
  peer_project_id TEXT NOT NULL,
  authority_project_id TEXT NOT NULL,
  authority_thread_id TEXT NOT NULL,
  local_member TEXT NOT NULL REFERENCES principals(id),
  remote_member TEXT NOT NULL REFERENCES principals(id),
  remote_name TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (authority_project_id, authority_thread_id)
) STRICT;
CREATE TABLE fed_dm_outbox (
  id INTEGER PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES fed_dms(thread_id),
  message_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('created','deleted')),
  created_at INTEGER NOT NULL,
  sent_at INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0,
  UNIQUE (thread_id, message_id, kind)
) STRICT;
ALTER TABLE fed_proposals ADD COLUMN chat TEXT NOT NULL DEFAULT 'group' CHECK (chat IN ('group','dm'));
