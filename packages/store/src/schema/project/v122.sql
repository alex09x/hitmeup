-- hmu:rebuild work_plan_reviews
-- The lead round of a plan review: when the reviewer's returns reach
-- plan_review_rounds the draft goes to the lead (an agent with the coordinator
-- role). A lead round is a row with input 'lead'. It is made when the limit is
-- reached, whether or not a coordinator exists, and waits in state 'open'
-- (no agent, no device) until one claims it ('running'). Its lease expiring or
-- its end failing reopens it and counts in `lost`; MAX_FAILURES lost leave the
-- plan for a person. The lead ends with verdict approve, edit or person.
-- SQLite cannot change a CHECK or drop a NOT NULL, so the table is made again:
-- agent_id may be NULL (an open round has no agent); an open round holds
-- device_id '', family '', lease_until 0, fence 0 and its own id as claim_key.
CREATE TABLE work_plan_reviews_new (
  id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL REFERENCES work_requests(id),
  spec_rev INTEGER NOT NULL,
  round INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('open','running','done','failed','expired','retired')),
  agent_id TEXT REFERENCES principals(id),
  device_id TEXT NOT NULL,
  family TEXT NOT NULL,
  lease_until INTEGER NOT NULL,
  fence INTEGER NOT NULL,
  claim_key TEXT NOT NULL,
  claim_digest BLOB NOT NULL,
  verdict TEXT CHECK (verdict IS NULL OR verdict IN ('approve','return','person','edit')),
  reason TEXT,
  question TEXT,
  end_key TEXT,
  end_digest BLOB,
  outcome TEXT,
  created_at INTEGER NOT NULL,
  ended_at INTEGER,
  input TEXT NOT NULL DEFAULT 'plan' CHECK (input IN ('plan', 'questions', 'lead')),
  lost INTEGER NOT NULL DEFAULT 0,
  UNIQUE (device_id, claim_key)
) STRICT;
INSERT INTO work_plan_reviews_new(id,request_id,spec_rev,round,state,agent_id,device_id,family,
    lease_until,fence,claim_key,claim_digest,verdict,reason,question,end_key,end_digest,outcome,
    created_at,ended_at,input)
  SELECT id,request_id,spec_rev,round,state,agent_id,device_id,family,
    lease_until,fence,claim_key,claim_digest,verdict,reason,question,end_key,end_digest,outcome,
    created_at,ended_at,input FROM work_plan_reviews;
DROP TABLE work_plan_reviews;
ALTER TABLE work_plan_reviews_new RENAME TO work_plan_reviews;
CREATE UNIQUE INDEX work_plan_review_active ON work_plan_reviews(request_id) WHERE state='running';
CREATE INDEX work_plan_review_expiry ON work_plan_reviews(lease_until) WHERE state='running';
CREATE INDEX work_plan_review_spec ON work_plan_reviews(request_id, spec_rev);
CREATE UNIQUE INDEX work_plan_review_lead_open ON work_plan_reviews(request_id)
  WHERE input='lead' AND state='open';
