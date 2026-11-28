-- hmu:rebuild principals
CREATE TABLE principals_new (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  kind TEXT NOT NULL CHECK (kind IN ('human','agent','service','remote','a2a')),
  account_id TEXT,
  role TEXT DEFAULT 'member' CHECK (role IN ('owner','admin','member')),
  audit INTEGER NOT NULL DEFAULT 0,
  about TEXT,
  created_at INTEGER NOT NULL,
  paused_at INTEGER,
  removed_at INTEGER,
  joined_seq INTEGER NOT NULL DEFAULT 0,
  provisional INTEGER NOT NULL DEFAULT 0,
  remote_project_id TEXT,
  remote_principal_id TEXT,
  CHECK ((kind IN ('remote','a2a')) = (role IS NULL)),
  CHECK ((kind = 'remote') = (remote_project_id IS NOT NULL AND remote_principal_id IS NOT NULL)),
  CHECK (kind = 'remote' OR (remote_project_id IS NULL AND remote_principal_id IS NULL)),
  CHECK (kind IN ('human','agent','service') OR (account_id IS NULL AND audit = 0))
) STRICT;
INSERT INTO principals_new (id, name, kind, account_id, role, audit, about, created_at, paused_at,
                            removed_at, joined_seq, provisional)
  SELECT id, name, kind, account_id, role, audit, about, created_at, paused_at,
         removed_at, joined_seq, provisional FROM principals;
DROP TABLE principals;
ALTER TABLE principals_new RENAME TO principals;
CREATE UNIQUE INDEX principals_account ON principals(account_id) WHERE account_id IS NOT NULL;
CREATE UNIQUE INDEX principals_remote ON principals(remote_project_id, remote_principal_id)
  WHERE remote_project_id IS NOT NULL;
