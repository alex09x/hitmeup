
UPDATE group_members SET joined_seq = MAX(joined_seq, (SELECT COALESCE(MAX(seq), 0) FROM events))
 WHERE (SELECT sql FROM sqlite_master WHERE type='table' AND name='group_members')
       LIKE '%joined_seq INTEGER NOT NULL DEFAULT 0%';
INSERT INTO meta(key, value) VALUES('join_boundaries',
  CASE WHEN (SELECT sql FROM sqlite_master WHERE type='table' AND name='group_members')
            LIKE '%joined_seq INTEGER NOT NULL DEFAULT 0%'
       THEN 'fenced-at-v5' ELSE 'exact' END)
 ON CONFLICT(key) DO NOTHING;
