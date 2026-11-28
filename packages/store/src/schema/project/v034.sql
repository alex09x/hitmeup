
CREATE TABLE fed_proposals (
  op_id TEXT PRIMARY KEY,
  owner_project_id TEXT NOT NULL,
  group_id TEXT NOT NULL,
  link_id TEXT NOT NULL REFERENCES links(id),
  sender_id TEXT NOT NULL REFERENCES principals(id),
  request TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued','accepted','refused')),
  message_id TEXT,
  owner_gseq INTEGER,
  reason TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK ((status = 'accepted') = (message_id IS NOT NULL))
) STRICT;
CREATE INDEX fed_proposals_queued ON fed_proposals(created_at) WHERE status = 'queued';
CREATE UNIQUE INDEX fed_proposals_message ON fed_proposals(message_id) WHERE message_id IS NOT NULL;
