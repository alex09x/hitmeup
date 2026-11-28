
ALTER TABLE a2a_outbox ADD COLUMN request TEXT;
ALTER TABLE a2a_outbox ADD COLUMN notice TEXT;
DROP INDEX a2a_outbox_due;
CREATE INDEX a2a_outbox_due ON a2a_outbox(next_attempt_at)
  WHERE state IN ('queued','accepted') OR notice IS NOT NULL;
