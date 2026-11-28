
ALTER TABLE link_invites ADD COLUMN redeemed_by TEXT;
ALTER TABLE link_invites ADD COLUMN redeemed_key TEXT;
ALTER TABLE link_invites ADD COLUMN link_id TEXT;
ALTER TABLE links ADD COLUMN peer_link_id TEXT;
