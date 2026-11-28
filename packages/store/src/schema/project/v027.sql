
ALTER TABLE group_events ADD COLUMN sender TEXT;
ALTER TABLE group_events ADD COLUMN message_created_at INTEGER;
UPDATE group_events SET
  sender = (SELECT json_object('project_id', CASE p.kind WHEN 'remote' THEN p.remote_project_id
              ELSE (SELECT value FROM meta WHERE key='project_id') END,
            'principal_id', CASE p.kind WHEN 'remote' THEN p.remote_principal_id ELSE p.id END)
            FROM messages m JOIN principals p ON p.id = m.sender_id WHERE m.id = group_events.message_id),
  message_created_at = (SELECT created_at FROM messages WHERE id = group_events.message_id)
WHERE message_id IS NOT NULL;
