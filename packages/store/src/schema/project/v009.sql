
INSERT OR IGNORE INTO capabilities(principal_id, capability, granted_by, granted_at)
  SELECT id, c.cap, 'system', created_at FROM principals,
    (SELECT 'post' AS cap UNION ALL SELECT 'dm') AS c
  WHERE kind IN ('agent','service');
