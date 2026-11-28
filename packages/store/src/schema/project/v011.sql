
ALTER TABLE deliveries ADD COLUMN handled_by TEXT;
UPDATE deliveries SET handled_by = lease_session_id WHERE lease_session_id IS NOT NULL;
UPDATE deliveries SET lease_session_id = NULL, lease_expires_at = NULL WHERE state = 'acked';
