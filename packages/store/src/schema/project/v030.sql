
ALTER TABLE links ADD COLUMN alias TEXT;
UPDATE links SET alias = 'link-' || lower(id);
CREATE UNIQUE INDEX links_alias ON links(alias COLLATE NOCASE) WHERE state='active';
ALTER TABLE seat_delegations ADD COLUMN seat_gen INTEGER NOT NULL DEFAULT 1;
ALTER TABLE replica_groups ADD COLUMN seat_link_id TEXT;
ALTER TABLE replica_groups ADD COLUMN seat_gen INTEGER NOT NULL DEFAULT 0;
ALTER TABLE replica_groups ADD COLUMN owner_seat_gen INTEGER NOT NULL DEFAULT 0;
ALTER TABLE replica_groups ADD COLUMN owner_seat_epoch INTEGER NOT NULL DEFAULT 0;
ALTER TABLE replica_groups ADD COLUMN pending_epoch INTEGER;
ALTER TABLE replica_groups ADD COLUMN pending_body TEXT;
ALTER TABLE replica_groups ADD COLUMN pending_digest TEXT;
UPDATE replica_groups SET seat_link_id = link_id;
