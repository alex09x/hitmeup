
CREATE TABLE enroll_nonces (
  nonce_hash BLOB PRIMARY KEY,
  code_hash BLOB NOT NULL REFERENCES enrollment_codes(code_hash),
  expires_at INTEGER NOT NULL,
  used_at INTEGER
) STRICT;

CREATE TABLE skills (
  principal_id TEXT NOT NULL REFERENCES principals(id),
  skill TEXT NOT NULL,
  PRIMARY KEY (principal_id, skill)
) STRICT;
