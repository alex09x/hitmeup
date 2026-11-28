
CREATE TABLE replica_groups (
  owner_project_id TEXT NOT NULL,
  group_id TEXT NOT NULL,
  link_id TEXT NOT NULL REFERENCES links(id),
  local_group_id TEXT NOT NULL UNIQUE REFERENCES groups(id),
  epoch INTEGER NOT NULL DEFAULT 0,
  watermark INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (owner_project_id, group_id)
) STRICT;
CREATE TABLE replica_events (
  owner_project_id TEXT NOT NULL,
  group_id TEXT NOT NULL,
  epoch INTEGER NOT NULL,
  gseq INTEGER NOT NULL,
  event_id TEXT NOT NULL,
  original_digest TEXT NOT NULL,
  kind TEXT NOT NULL,
  message_id TEXT,
  applied_at INTEGER NOT NULL,
  PRIMARY KEY (owner_project_id, group_id, epoch, gseq),
  FOREIGN KEY (owner_project_id, group_id) REFERENCES replica_groups(owner_project_id, group_id)
) STRICT;
