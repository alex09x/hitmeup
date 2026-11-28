
CREATE TABLE link_invites (
  token_hash TEXT PRIMARY KEY,
  share_out TEXT NOT NULL,
  allow_dm INTEGER NOT NULL,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);
CREATE TABLE links (
  id TEXT PRIMARY KEY,
  peer_project_id TEXT NOT NULL,
  peer_name TEXT NOT NULL,
  peer_url TEXT NOT NULL,
  peer_keys TEXT NOT NULL,
  share_out TEXT NOT NULL,
  share_in TEXT NOT NULL,
  allow_dm INTEGER NOT NULL,
  state TEXT NOT NULL,
  created_by TEXT,
  created_at INTEGER NOT NULL,
  revoked_at INTEGER
);
CREATE UNIQUE INDEX links_active_peer ON links(peer_project_id) WHERE state = 'active';
