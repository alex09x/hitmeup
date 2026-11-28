
CREATE TEMP TABLE alias_fill AS
  SELECT id, 's' || (base + rn) AS alias FROM (
    SELECT s.id,
      ROW_NUMBER() OVER (PARTITION BY s.agent_id ORDER BY s.started_at, s.id) AS rn,
      COALESCE((SELECT MAX(CAST(SUBSTR(a.alias, 2) AS INTEGER)) FROM sessions a
                 WHERE a.agent_id = s.agent_id AND a.alias IS NOT NULL), 0) AS base
    FROM sessions s WHERE s.alias IS NULL);
UPDATE sessions SET alias = (SELECT f.alias FROM alias_fill f WHERE f.id = sessions.id)
  WHERE alias IS NULL;
DROP TABLE alias_fill;
