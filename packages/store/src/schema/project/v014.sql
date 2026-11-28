
CREATE TABLE collections (
  id TEXT PRIMARY KEY,
  question_id TEXT NOT NULL UNIQUE REFERENCES messages(id),
  author_id TEXT NOT NULL,
  closes_at INTEGER NOT NULL,
  closed_at INTEGER,
  digest_id TEXT
) STRICT;
CREATE INDEX collections_due ON collections(closes_at) WHERE closed_at IS NULL;
CREATE TABLE collection_answers (
  collection_id TEXT NOT NULL REFERENCES collections(id),
  principal_id TEXT NOT NULL,
  answer_id TEXT,
  answered_at INTEGER,
  outcome TEXT,
  PRIMARY KEY (collection_id, principal_id)
) STRICT;
