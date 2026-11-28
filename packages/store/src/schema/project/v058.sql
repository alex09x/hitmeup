
ALTER TABLE work_runs ADD COLUMN outcome TEXT;
ALTER TABLE work_runs DROP COLUMN token_hash;
