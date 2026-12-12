-- A rebase Run: a fix Run on a saved result that the Queue refused because the base moved on and
-- the result conflicts with it. It is not a counted fix round. The intent carries the marker and
-- the Run it makes keeps it (the hand-off says `rebase: true`).
ALTER TABLE work_dispatch ADD COLUMN rebase INTEGER NOT NULL DEFAULT 0;
ALTER TABLE work_runs ADD COLUMN rebase INTEGER NOT NULL DEFAULT 0;
