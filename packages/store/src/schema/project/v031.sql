
ALTER TABLE group_members ADD COLUMN admission TEXT CHECK (admission IN ('pending','fenced'));
ALTER TABLE group_members ADD COLUMN admission_fence INTEGER;
ALTER TABLE replica_events ADD COLUMN local_seq INTEGER;
UPDATE replica_events SET local_seq = (SELECT COALESCE(MAX(seq), 0) FROM events);
CREATE TRIGGER replica_join_waits_for_its_fence AFTER INSERT ON group_members
WHEN EXISTS (SELECT 1 FROM replica_groups r JOIN groups g ON g.id = r.local_group_id
             WHERE r.local_group_id = NEW.group_id AND g.history = 'from_join')
BEGIN
  UPDATE group_members SET joined_seq = 9223372036854775807, admission = 'pending',
    admission_fence = NULL WHERE id = NEW.id;
END;
