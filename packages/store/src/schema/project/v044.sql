
UPDATE messages SET proposal_op = (
  SELECT o.key FROM operations o
  WHERE (o.endpoint LIKE 'fed % post %' OR o.endpoint LIKE 'fed propose %' OR o.endpoint LIKE 'fed dm submit %')
    AND json_valid(o.response) AND json_extract(o.response, '$.message_id') = messages.id
  LIMIT 1)
WHERE proposal_op IS NULL;
UPDATE group_events SET proposal = (SELECT m.proposal_op FROM messages m WHERE m.id = group_events.message_id)
WHERE proposal IS NULL AND kind = 'message.created' AND message_id IS NOT NULL;
