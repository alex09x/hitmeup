
CREATE TABLE link_handshakes (
  token_hash TEXT PRIMARY KEY,
  link_id TEXT NOT NULL,
  intent TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
