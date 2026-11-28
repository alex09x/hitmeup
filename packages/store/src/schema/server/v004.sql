
CREATE TABLE workers (
 id TEXT PRIMARY KEY,
 account_id TEXT NOT NULL REFERENCES accounts(id),
 name TEXT NOT NULL,
 public_key BLOB NOT NULL UNIQUE CHECK(length(public_key)=32),
 created_at INTEGER NOT NULL,
 last_seen_at INTEGER,
 revoked_at INTEGER,
 report TEXT
) STRICT;
CREATE INDEX workers_owner ON workers(account_id);
CREATE TABLE worker_challenges (
 challenge_hash BLOB PRIMARY KEY,
 worker_id TEXT NOT NULL REFERENCES workers(id),
 nonce TEXT NOT NULL,
 expires_at INTEGER NOT NULL
) STRICT;
CREATE INDEX worker_challenges_expiry ON worker_challenges(expires_at);
CREATE TABLE worker_sessions (
 token_hash BLOB PRIMARY KEY,
 worker_id TEXT NOT NULL REFERENCES workers(id),
 expires_at INTEGER NOT NULL
) STRICT;
CREATE INDEX worker_sessions_expiry ON worker_sessions(expires_at);
