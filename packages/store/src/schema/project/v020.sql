
ALTER TABLE webhooks ADD COLUMN state TEXT NOT NULL DEFAULT 'active';
ALTER TABLE webhooks ADD COLUMN failing_since INTEGER;
