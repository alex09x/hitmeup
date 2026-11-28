
ALTER TABLE work_queue ADD COLUMN current_rev INTEGER NOT NULL DEFAULT 0;
ALTER TABLE work_queue ADD COLUMN refusals INTEGER NOT NULL DEFAULT 0;
ALTER TABLE work_queue ADD COLUMN problem TEXT;
UPDATE work_queue SET current_rev=accepted_rev+1;
