
ALTER TABLE device_codes ADD COLUMN kind TEXT NOT NULL DEFAULT 'cli'
  CHECK (kind IN ('cli','desktop'));
