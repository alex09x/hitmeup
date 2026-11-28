
CREATE TABLE seat_delegations (
  link_id TEXT NOT NULL REFERENCES links(id),
  group_id TEXT NOT NULL REFERENCES shared_groups(group_id),
  max_seats INTEGER NOT NULL CHECK (max_seats >= 0),
  approval TEXT NOT NULL CHECK (approval IN ('delegated','owner')),
  granted_by TEXT NOT NULL REFERENCES principals(id),
  granted_at INTEGER NOT NULL,
  list_epoch INTEGER NOT NULL DEFAULT 0,
  list_digest TEXT,
  PRIMARY KEY (link_id, group_id)
) STRICT;
CREATE TABLE remote_seats (
  link_id TEXT NOT NULL,
  group_id TEXT NOT NULL,
  principal_id TEXT NOT NULL REFERENCES principals(id),
  grant_epoch INTEGER NOT NULL,
  approved INTEGER NOT NULL CHECK (approved IN (0,1)),
  PRIMARY KEY (link_id, group_id, principal_id),
  FOREIGN KEY (link_id, group_id) REFERENCES seat_delegations(link_id, group_id)
) STRICT;
