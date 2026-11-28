
CREATE TABLE fed_keys (
  key_id TEXT PRIMARY KEY,
  public BLOB NOT NULL,
  secret BLOB NOT NULL,
  created_at INTEGER NOT NULL,
  retire_at INTEGER
);
