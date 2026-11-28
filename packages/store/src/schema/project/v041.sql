
ALTER TABLE messages ADD COLUMN proposal_op TEXT;
ALTER TABLE group_events ADD COLUMN proposal TEXT;
UPDATE fed_proposals SET sent_at = updated_at WHERE status='queued' AND sent_at IS NULL AND intent IS NULL;
