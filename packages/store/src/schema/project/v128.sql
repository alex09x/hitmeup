-- hmu:rebuild work_lead_runs
-- A Ticket whose builds ended with no green result several times in a row now
-- gets a lead Run, with the cause 'failed_builds'. SQLite cannot change a
-- CHECK, so the table is made again with the new cause allowed.
-- The trigger of v126 names the table, so it is dropped first and made again below.
DROP TRIGGER work_lead_retire_on_leave;
CREATE TABLE work_lead_runs_new (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL REFERENCES work_tickets(id),
  ticket_rev INTEGER NOT NULL,
  round INTEGER NOT NULL CHECK (round >= 1),
  cause TEXT NOT NULL CHECK (cause IN ('stronger_failed','no_stronger','cannot_check','failed_builds')),
  state TEXT NOT NULL CHECK (state IN ('open','claimed','done','expired','failed','retired')),
  agent_id TEXT REFERENCES principals(id),
  device_id TEXT,
  lease_until INTEGER,
  fence INTEGER NOT NULL DEFAULT 0,
  candidate_id TEXT,
  claim_key TEXT,
  claim_digest BLOB,
  end_key TEXT,
  end_digest BLOB,
  decision TEXT CHECK (decision IS NULL OR json_valid(decision)),
  created TEXT CHECK (created IS NULL OR json_valid(created)),
  why TEXT,
  answer TEXT CHECK (answer IS NULL OR json_valid(answer)),
  answered_by TEXT REFERENCES principals(id),
  answered_at INTEGER,
  created_at INTEGER NOT NULL,
  claimed_at INTEGER,
  ended_at INTEGER
) STRICT;
INSERT INTO work_lead_runs_new(id,ticket_id,ticket_rev,round,cause,state,agent_id,device_id,
    lease_until,fence,candidate_id,claim_key,claim_digest,end_key,end_digest,decision,created,why,
    answer,answered_by,answered_at,created_at,claimed_at,ended_at)
  SELECT id,ticket_id,ticket_rev,round,cause,state,agent_id,device_id,
    lease_until,fence,candidate_id,claim_key,claim_digest,end_key,end_digest,decision,created,why,
    answer,answered_by,answered_at,created_at,claimed_at,ended_at FROM work_lead_runs;
DROP TABLE work_lead_runs;
ALTER TABLE work_lead_runs_new RENAME TO work_lead_runs;
CREATE UNIQUE INDEX work_lead_live ON work_lead_runs(ticket_id) WHERE state IN ('open','claimed');
CREATE UNIQUE INDEX work_lead_claim ON work_lead_runs(device_id, claim_key) WHERE claim_key IS NOT NULL;
CREATE INDEX work_lead_expiry ON work_lead_runs(lease_until) WHERE state='claimed';
CREATE INDEX work_lead_ticket ON work_lead_runs(ticket_id, round);
CREATE TRIGGER work_lead_retire_on_leave AFTER UPDATE OF waits ON work_tickets
WHEN OLD.waits = 'lead' AND NEW.waits IS NOT 'lead'
BEGIN
  UPDATE work_lead_runs
     SET state='retired', ended_at=NEW.updated_at,
         why='The Ticket left the lead''s wait before a claim: a person''s decision (accept, return, move or cancel) took it to '
             || NEW.state || '.'
   WHERE ticket_id=NEW.id AND state='open';
END;
