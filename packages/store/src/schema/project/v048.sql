
UPDATE fed_dm_outbox SET link_id = NULL
WHERE sent_at IS NULL AND dropped_at IS NULL AND link_id IS NOT NULL
  AND (SELECT COUNT(*) FROM links o
       WHERE o.peer_project_id = (SELECT l.peer_project_id FROM links l WHERE l.id = fed_dm_outbox.link_id)) <> 1;
