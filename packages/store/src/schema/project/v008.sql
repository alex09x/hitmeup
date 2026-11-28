
ALTER TABLE sessions ADD COLUMN alias TEXT;
CREATE UNIQUE INDEX sessions_alias ON sessions(agent_id, alias) WHERE alias IS NOT NULL;
