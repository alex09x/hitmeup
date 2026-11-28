
ALTER TABLE work_requests ADD COLUMN created_seq INTEGER NOT NULL DEFAULT 0;
ALTER TABLE work_tickets ADD COLUMN created_seq INTEGER NOT NULL DEFAULT 0;
UPDATE work_requests SET created_seq =
  COALESCE((SELECT seq FROM messages WHERE id = work_requests.thread_id), 0);
UPDATE work_tickets SET created_seq =
  COALESCE((SELECT seq FROM messages WHERE id = work_tickets.thread_id), 0);
