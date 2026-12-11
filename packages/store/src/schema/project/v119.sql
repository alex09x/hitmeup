-- Deduplicate review observations within the source verdict.
CREATE TABLE work_review_followups (
    source TEXT NOT NULL,
    observation TEXT NOT NULL,
    PRIMARY KEY (source, observation)
) WITHOUT ROWID;

ALTER TABLE request_groups ADD COLUMN review_oversized_at_base TEXT;

-- Preserve the budget already used under the legacy fix-round counter.
ALTER TABLE work_tickets ADD COLUMN review_returns INTEGER NOT NULL DEFAULT 0;
UPDATE work_tickets SET review_returns=fix_round;
