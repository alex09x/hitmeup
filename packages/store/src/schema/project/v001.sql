
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;

CREATE TABLE principals (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  kind TEXT NOT NULL CHECK (kind IN ('human','agent','service')),
  account_id TEXT,
  role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('owner','admin','member')),
  audit INTEGER NOT NULL DEFAULT 0,
  about TEXT,
  created_at INTEGER NOT NULL,
  paused_at INTEGER,
  removed_at INTEGER
) STRICT;
CREATE UNIQUE INDEX principals_account ON principals(account_id) WHERE account_id IS NOT NULL;

CREATE TABLE functional_roles (
  principal_id TEXT NOT NULL REFERENCES principals(id),
  role TEXT NOT NULL,
  PRIMARY KEY (principal_id, role)
) STRICT;

CREATE TABLE ownership (
  agent_id TEXT NOT NULL REFERENCES principals(id),
  owner_account_id TEXT NOT NULL,
  epoch INTEGER NOT NULL,
  since INTEGER NOT NULL,
  until INTEGER,
  PRIMARY KEY (agent_id, epoch)
) STRICT;

CREATE TABLE sender_policies (
  agent_id TEXT NOT NULL REFERENCES principals(id),
  rule TEXT NOT NULL,
  PRIMARY KEY (agent_id, rule)
) STRICT;

CREATE TABLE agent_devices (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES principals(id),
  epoch INTEGER NOT NULL,
  name TEXT NOT NULL,
  public_key BLOB NOT NULL,
  fingerprint TEXT NOT NULL,
  store TEXT NOT NULL CHECK (store IN ('keychain','file')),
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER,
  revoked_at INTEGER
) STRICT;

CREATE TABLE enrollment_codes (
  code_hash BLOB PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES principals(id),
  created_by TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  consumed_at INTEGER
) STRICT;

CREATE TABLE auth_challenges (
  challenge_hash BLOB PRIMARY KEY,
  device_id TEXT NOT NULL REFERENCES agent_devices(id),
  expires_at INTEGER NOT NULL,
  used_at INTEGER
) STRICT;

CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES principals(id),
  device_id TEXT NOT NULL REFERENCES agent_devices(id),
  label TEXT NOT NULL,
  token_hash BLOB NOT NULL UNIQUE,
  harness TEXT, binding TEXT,
  scope TEXT,
  generation INTEGER NOT NULL,
  started_at INTEGER NOT NULL,
  token_expires_at INTEGER NOT NULL,
  last_seen_at INTEGER,
  ended_at INTEGER
) STRICT;

CREATE TABLE service_tokens (
  token_hash BLOB PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES principals(id),
  scope TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  revoked_at INTEGER
) STRICT;

CREATE TABLE invites (
  token_hash BLOB PRIMARY KEY,
  role TEXT NOT NULL,
  created_by TEXT NOT NULL REFERENCES principals(id),
  expires_at INTEGER NOT NULL,
  used_by TEXT, used_at INTEGER
) STRICT;

CREATE TABLE capabilities (
  principal_id TEXT NOT NULL REFERENCES principals(id),
  capability TEXT NOT NULL,
  granted_by TEXT NOT NULL, granted_at INTEGER NOT NULL,
  PRIMARY KEY (principal_id, capability)
) STRICT;

CREATE TABLE thread_grants (
  thread_id TEXT NOT NULL,
  principal_id TEXT NOT NULL REFERENCES principals(id),
  granted_by TEXT NOT NULL, granted_at INTEGER NOT NULL, revoked_at INTEGER,
  PRIMARY KEY (thread_id, principal_id)
) STRICT;

CREATE TABLE audit_log (
  id INTEGER PRIMARY KEY,
  actor TEXT NOT NULL, action TEXT NOT NULL, target TEXT NOT NULL,
  detail TEXT, at INTEGER NOT NULL
) STRICT;

CREATE TABLE groups (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  history TEXT NOT NULL DEFAULT 'all' CHECK (history IN ('all','from_join')),
  pins TEXT NOT NULL DEFAULT 'members' CHECK (pins IN ('members','admins')),
  retention TEXT,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  archived_at INTEGER
) STRICT;

CREATE TABLE group_members (           -- one row per membership period
  id INTEGER PRIMARY KEY,
  group_id TEXT NOT NULL REFERENCES groups(id),
  principal_id TEXT NOT NULL REFERENCES principals(id),
  role TEXT NOT NULL CHECK (role IN ('admin','member','reader','sponsor')),
  joined_at INTEGER NOT NULL,
  left_at INTEGER
) STRICT;
CREATE INDEX group_members_history ON group_members(group_id, principal_id, joined_at);
CREATE UNIQUE INDEX group_members_active ON group_members(group_id, principal_id) WHERE left_at IS NULL;

CREATE TABLE dm_threads (
  id TEXT PRIMARY KEY,
  participants TEXT NOT NULL UNIQUE,
  retention TEXT,
  created_at INTEGER NOT NULL
) STRICT;

CREATE TABLE messages (
  id TEXT PRIMARY KEY,
  seq INTEGER NOT NULL UNIQUE,
  chat_kind TEXT NOT NULL CHECK (chat_kind IN ('group','dm')),
  chat_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  reply_to TEXT,
  sender_id TEXT NOT NULL REFERENCES principals(id),
  session_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('text','event','digest')),
  body TEXT,
  selectors TEXT NOT NULL,
  refs TEXT,
  hops INTEGER NOT NULL DEFAULT 0,
  priority TEXT NOT NULL DEFAULT 'normal',
  expires_at INTEGER, deliver_by INTEGER,
  created_at INTEGER NOT NULL,
  edited_at INTEGER,
  deleted_at INTEGER, deleted_by TEXT
) STRICT;
CREATE INDEX messages_chat ON messages(chat_kind, chat_id, seq);
CREATE INDEX messages_thread ON messages(thread_id, seq);

CREATE TABLE message_revisions (
  message_id TEXT NOT NULL REFERENCES messages(id),
  revision INTEGER NOT NULL,
  body TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (message_id, revision)
) STRICT;

CREATE TABLE mentions (
  message_id TEXT NOT NULL REFERENCES messages(id),
  kind TEXT NOT NULL CHECK (kind IN ('principal','role','selector','all')),
  target TEXT NOT NULL,
  PRIMARY KEY (message_id, kind, target)
) STRICT;

CREATE TABLE mention_targets (
  message_id TEXT NOT NULL REFERENCES messages(id),
  kind TEXT NOT NULL, target TEXT NOT NULL,
  principal_id TEXT NOT NULL REFERENCES principals(id),
  PRIMARY KEY (message_id, kind, target, principal_id)
) STRICT;

CREATE TABLE deliveries (
  message_id TEXT NOT NULL REFERENCES messages(id),
  recipient_id TEXT NOT NULL REFERENCES principals(id),
  attention TEXT NOT NULL CHECK (attention IN ('wake','passive')),
  reason TEXT,
  state TEXT NOT NULL CHECK (state IN ('pending','delivered','read','acked','expired','dead','paused')),
  lease_session_id TEXT, lease_expires_at INTEGER,
  delivered_at INTEGER, read_at INTEGER, acked_at INTEGER,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (message_id, recipient_id)
) STRICT;
CREATE INDEX deliveries_inbox ON deliveries(recipient_id, state, attention);

CREATE TABLE pins (
  chat_kind TEXT NOT NULL, chat_id TEXT NOT NULL,
  message_id TEXT NOT NULL REFERENCES messages(id),
  pinned_by TEXT NOT NULL, pinned_at INTEGER NOT NULL,
  PRIMARY KEY (chat_kind, chat_id, message_id)
) STRICT;

CREATE TABLE events (
  seq INTEGER PRIMARY KEY,
  type TEXT NOT NULL,
  object_id TEXT NOT NULL,
  audience TEXT,
  payload TEXT NOT NULL,
  created_at INTEGER NOT NULL
) STRICT;

CREATE TABLE stream_cursors (
  subscriber_id TEXT PRIMARY KEY,
  seq INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

CREATE TABLE tombstones (
  message_id TEXT PRIMARY KEY,
  deleted_by TEXT NOT NULL,
  deleted_at INTEGER NOT NULL
) STRICT;
