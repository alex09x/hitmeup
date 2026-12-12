-- The Ticket a reviewer observation became, so a follow-up is known by record and not by its title.
ALTER TABLE work_review_followups ADD COLUMN ticket_id TEXT;
