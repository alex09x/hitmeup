
ALTER TABLE messages ADD COLUMN remote_files TEXT;
ALTER TABLE seat_delegations ADD COLUMN approval_gen INTEGER NOT NULL DEFAULT 1;
ALTER TABLE remote_seats ADD COLUMN approval_gen INTEGER NOT NULL DEFAULT 1;
