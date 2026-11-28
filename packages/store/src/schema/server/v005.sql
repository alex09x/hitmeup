
CREATE TABLE worker_catalogs (
 worker_id TEXT PRIMARY KEY REFERENCES workers(id),
 rev INTEGER NOT NULL CHECK(rev>0),
 catalog TEXT NOT NULL,
 approvals TEXT NOT NULL,
 imported TEXT NOT NULL,
 updated_at INTEGER NOT NULL
) STRICT;
