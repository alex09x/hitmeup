
CREATE TABLE fed_nonces (
  key TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL
) STRICT;
CREATE INDEX fed_nonces_expiry ON fed_nonces(expires_at);
