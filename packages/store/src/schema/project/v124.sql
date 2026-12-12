-- A build Run that ended "already done": it changed nothing, and its evidence says where
-- the Ticket's ask already is on the head of main (base = head = that head, no branch).
ALTER TABLE work_runs ADD COLUMN already_done INTEGER NOT NULL DEFAULT 0;
ALTER TABLE work_runs ADD COLUMN evidence TEXT;
-- A review Run of an already-done candidate: the main head it checked the evidence at
-- (a later review may rebase the same candidate, so the candidate's head does not keep it).
ALTER TABLE work_runs ADD COLUMN checked_sha TEXT;
