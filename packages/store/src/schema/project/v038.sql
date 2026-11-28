-- hmu:rebuild fed_proposals
CREATE TABLE fed_proposals_new (
  op_id TEXT PRIMARY KEY,
  owner_project_id TEXT NOT NULL,
  group_id TEXT NOT NULL,
  link_id TEXT NOT NULL REFERENCES links(id),
  sender_id TEXT NOT NULL REFERENCES principals(id),
  request TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued','accepted','refused','unknown')),
  message_id TEXT,
  owner_gseq INTEGER,
  reason TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  chat TEXT NOT NULL DEFAULT 'group' CHECK (chat IN ('group','dm')),
  intent TEXT,
  sent_at INTEGER,
  next_attempt_at INTEGER NOT NULL DEFAULT 0,
  CHECK ((status = 'accepted') = (message_id IS NOT NULL))
) STRICT;
INSERT INTO fed_proposals_new(op_id, owner_project_id, group_id, link_id, sender_id, request, status,
  message_id, owner_gseq, reason, attempts, last_error, created_at, updated_at, chat, sent_at)
  SELECT op_id, owner_project_id, group_id, link_id, sender_id, request, status, message_id, owner_gseq,
    reason, attempts, last_error, created_at, updated_at, chat,
    CASE WHEN attempts > 0 OR status <> 'queued' THEN updated_at END FROM fed_proposals;
DROP TABLE fed_proposals;
ALTER TABLE fed_proposals_new RENAME TO fed_proposals;
CREATE INDEX fed_proposals_queued ON fed_proposals(next_attempt_at, created_at) WHERE status = 'queued';
CREATE UNIQUE INDEX fed_proposals_message ON fed_proposals(message_id) WHERE message_id IS NOT NULL;
