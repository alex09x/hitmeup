
CREATE TABLE chat_retention (
  chat_kind TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  messages_ms INTEGER,
  attachments_ms INTEGER,
  set_by TEXT NOT NULL,
  set_at INTEGER NOT NULL,
  PRIMARY KEY (chat_kind, chat_id)
) STRICT;
CREATE INDEX messages_expiry ON messages(expires_at) WHERE expires_at IS NOT NULL;
