
ALTER TABLE work_tickets ADD COLUMN fix_source_id TEXT REFERENCES work_runs(id);
UPDATE work_tickets AS t SET fix_round=max(fix_round, (
  SELECT count(*) FROM work_log l WHERE l.item_kind='ticket' AND l.item_id=t.id
    AND l.from_state='review' AND l.to_state='ready'
));
UPDATE work_tickets AS t
SET fix_source_id=candidate_id, candidate_id=NULL, accepted_candidate_id=NULL,
    state=CASE WHEN state='accepted' THEN 'review' ELSE state END,
    waits=CASE WHEN state='accepted' THEN 'person' ELSE waits END
WHERE candidate_id IS NOT NULL AND EXISTS (
  SELECT 1 FROM work_runs r JOIN work_log l ON l.item_id=t.id AND l.item_kind='ticket'
  WHERE r.id=t.candidate_id AND l.rev>r.ticket_rev AND l.from_state='review' AND l.to_state='ready'
);
UPDATE work_tickets AS t SET candidate_id=(
  SELECT r.id FROM work_runs r
  WHERE r.ticket_id=t.id AND r.purpose<>'review' AND r.state='done'
    AND r.criteria_rev=t.criteria_rev AND r.profile=t.profile
    AND r.base_sha IS NOT NULL AND r.head_sha IS NOT NULL AND r.ref IS NOT NULL
    AND json_extract(r.outcome,'$.ticket_state')='review'
    AND NOT EXISTS (
      SELECT 1 FROM work_log l WHERE l.item_kind='ticket' AND l.item_id=t.id AND l.rev>r.ticket_rev
        AND (l.op='edited' OR (l.from_state='review' AND l.to_state='ready'))
    )
  ORDER BY r.fence DESC LIMIT 1
) WHERE t.state='review' AND t.candidate_id IS NULL AND t.fix_source_id IS NULL;
UPDATE work_tickets AS t SET waits='person', holder=NULL
WHERE t.state='review' AND EXISTS (
  SELECT 1 FROM work_dispatch d WHERE d.ticket_id=t.id AND d.purpose='review'
    AND d.state IN ('open','claimed')
) AND (t.candidate_id IS NULL OR NOT EXISTS (
  SELECT 1 FROM work_runners runner JOIN work_runs build ON build.id=t.candidate_id
  JOIN functional_roles role ON role.principal_id=runner.agent_id AND role.role='reviewer'
  WHERE runner.mode='isolated' AND runner.revoked_at IS NULL AND runner.agent_id<>build.agent_id
    AND runner.family<>build.family
));
UPDATE work_dispatch SET state='retired', ended_at=created_at
WHERE purpose='review' AND state IN ('open','claimed')
  AND ticket_id IN (SELECT id FROM work_tickets WHERE state='review' AND waits='person');
UPDATE work_runs SET state='retired', ended_at=created_at, why='Review requires a current candidate and an isolated Runner'
WHERE purpose='review' AND state='claimed' AND (mode='unconfined'
  OR ticket_id IN (SELECT id FROM work_tickets WHERE state='review' AND waits='person'));
UPDATE work_tickets AS t SET holder=NULL, waits=NULL
WHERE state='review' AND waits IS NULL AND holder IS NOT NULL AND EXISTS (
  SELECT 1 FROM work_runs r WHERE r.ticket_id=t.id AND r.fence=t.fence
    AND r.purpose='review' AND r.state='retired'
);
UPDATE work_dispatch SET state='open' WHERE purpose='review' AND state='claimed'
  AND ticket_id IN (SELECT id FROM work_tickets WHERE state='review' AND holder IS NULL AND waits IS NULL);
