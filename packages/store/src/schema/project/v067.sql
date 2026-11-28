
ALTER TABLE work_peer_maps ADD COLUMN rev INTEGER NOT NULL DEFAULT 1;
ALTER TABLE work_delegations ADD COLUMN map_rev INTEGER NOT NULL DEFAULT 1;
ALTER TABLE work_delegations ADD COLUMN offer_rev INTEGER;
ALTER TABLE work_delegations ADD COLUMN peer_reason TEXT;
UPDATE work_delegations SET offer_rev=coalesce((
  SELECT json_extract(o.event,'$.ticket_rev') FROM work_peer_outbox o
   WHERE o.link_id=work_delegations.link_id AND o.delegation_id=work_delegations.id
     AND o.direction='out' AND o.generation=1 AND json_extract(o.event,'$.event.kind')='offer'
   ORDER BY o.seq LIMIT 1),ticket_rev) WHERE direction='out';
ALTER TABLE work_peer_outbox ADD COLUMN asked_at INTEGER;
-- Older unsent notices may already have been sent and lost their answer.
UPDATE work_peer_outbox SET asked_at=next_at;
ALTER TABLE work_peer_receipts ADD COLUMN reason TEXT;
CREATE TABLE work_peer_cancels (
    link_id TEXT NOT NULL, id TEXT NOT NULL, generation INTEGER NOT NULL,
    PRIMARY KEY(link_id,id,generation)
) STRICT;
DROP INDEX work_delegation_out_one;
CREATE UNIQUE INDEX work_delegation_out_one ON work_delegations(local_ticket)
    WHERE direction='out' AND state NOT IN ('cancelled','revoked','accepted','refused');
