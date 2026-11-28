
ALTER TABLE fed_dm_outbox ADD COLUMN link_id TEXT;
UPDATE fed_dm_outbox SET link_id = (
  SELECT d.link_id FROM fed_dms d JOIN links l ON l.id = d.link_id
  WHERE d.thread_id = fed_dm_outbox.thread_id
    AND (SELECT COUNT(*) FROM links o WHERE o.peer_project_id = l.peer_project_id) = 1);
