
CREATE TABLE a2a_remotes (
  principal_id TEXT PRIMARY KEY REFERENCES principals(id),
  endpoint TEXT NOT NULL,
  card_url TEXT NOT NULL,
  token TEXT,
  created_by TEXT NOT NULL REFERENCES principals(id),
  created_at INTEGER NOT NULL,
  revoked_at INTEGER
) STRICT;
CREATE TABLE a2a_outbox (
  message_id TEXT PRIMARY KEY REFERENCES messages(id),
  remote_id TEXT NOT NULL REFERENCES a2a_remotes(principal_id),
  thread_id TEXT NOT NULL,
  sender_id TEXT NOT NULL REFERENCES principals(id),
  state TEXT NOT NULL CHECK (state IN ('queued','accepted','completed','failed','canceled','rejected')),
  remote_task_id TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;
CREATE INDEX a2a_outbox_due ON a2a_outbox(next_attempt_at) WHERE state IN ('queued','accepted');
CREATE TABLE a2a_remote_contexts (
  thread_id TEXT PRIMARY KEY,
  remote_id TEXT NOT NULL REFERENCES a2a_remotes(principal_id),
  context_id TEXT NOT NULL
) STRICT;
CREATE TABLE a2a_imports (
  remote_id TEXT NOT NULL REFERENCES a2a_remotes(principal_id),
  remote_message_id TEXT NOT NULL,
  message_id TEXT NOT NULL REFERENCES messages(id),
  PRIMARY KEY (remote_id, remote_message_id)
) STRICT;
