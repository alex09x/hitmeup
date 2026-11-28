
CREATE TABLE blobs (
  sha256 TEXT NOT NULL,
  generation INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('uploading','ready','deleting')),
  size INTEGER NOT NULL,
  compressed INTEGER,
  reserved INTEGER NOT NULL DEFAULT 0,
  mime TEXT,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  ready_at INTEGER,
  PRIMARY KEY (sha256, generation)
) STRICT;
CREATE INDEX blobs_state ON blobs(state);
CREATE TABLE blob_access (
  sha256 TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  granted_at INTEGER NOT NULL,
  PRIMARY KEY (sha256, principal_id)
) STRICT;
CREATE TABLE blob_pins (
  sha256 TEXT NOT NULL,
  generation INTEGER NOT NULL,
  reason TEXT NOT NULL,
  until INTEGER NOT NULL,
  PRIMARY KEY (sha256, generation, reason)
) STRICT;
CREATE TABLE attachments (
  message_id TEXT NOT NULL REFERENCES messages(id),
  idx INTEGER NOT NULL,
  name TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  generation INTEGER NOT NULL,
  size INTEGER NOT NULL,
  mime TEXT,
  expires_at INTEGER,
  expired_at INTEGER,
  PRIMARY KEY (message_id, idx)
) STRICT;
CREATE INDEX attachments_blob ON attachments(sha256, generation);
