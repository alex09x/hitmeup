
ALTER TABLE work_runners ADD COLUMN family TEXT;
ALTER TABLE work_runs ADD COLUMN family TEXT;
ALTER TABLE work_runs ADD COLUMN candidate_id TEXT REFERENCES work_runs(id);
ALTER TABLE work_runs ADD COLUMN verdict TEXT;
ALTER TABLE work_tickets ADD COLUMN candidate_id TEXT REFERENCES work_runs(id);
ALTER TABLE work_tickets ADD COLUMN accepted_candidate_id TEXT REFERENCES work_runs(id);
ALTER TABLE work_tickets ADD COLUMN failed_reviews INTEGER NOT NULL DEFAULT 0;
