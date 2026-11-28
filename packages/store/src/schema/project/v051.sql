
ALTER TABLE a2a_outbox ADD COLUMN remote_context_id TEXT;
UPDATE a2a_outbox SET request = CASE WHEN json_valid(request)
    THEN json_set(json_remove(request, '$.text', '$.files'), '$.erased', json('true'))
    ELSE '{"erased":true}' END
  WHERE request IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.id = a2a_outbox.message_id AND m.deleted_at IS NULL);
