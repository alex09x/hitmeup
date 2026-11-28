
CREATE TABLE a2a_peers (
  peer_id TEXT PRIMARY KEY REFERENCES principals(id),
  label TEXT NOT NULL UNIQUE COLLATE NOCASE,
  issuer_id TEXT NOT NULL REFERENCES principals(id),
  created_at INTEGER NOT NULL,
  revoked_at INTEGER
) STRICT;
CREATE TABLE a2a_credentials (
  token_hash BLOB PRIMARY KEY,
  peer_id TEXT NOT NULL REFERENCES a2a_peers(peer_id),
  issuer_id TEXT NOT NULL REFERENCES principals(id),
  created_at INTEGER NOT NULL,
  expires_at INTEGER,
  revoked_at INTEGER
) STRICT;
CREATE TABLE a2a_exposures (
  agent_id TEXT NOT NULL REFERENCES principals(id),
  peer_id TEXT NOT NULL REFERENCES a2a_peers(peer_id),
  owner_id TEXT NOT NULL REFERENCES principals(id),
  created_at INTEGER NOT NULL,
  revoked_at INTEGER,
  PRIMARY KEY (agent_id, peer_id)
) STRICT;
