
ALTER TABLE seat_delegations ADD COLUMN list_gen INTEGER NOT NULL DEFAULT 0;
UPDATE seat_delegations SET list_gen = seat_gen WHERE list_epoch > 0;
