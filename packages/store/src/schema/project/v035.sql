
CREATE TEMP TABLE legacy_replicas AS
  SELECT r.local_group_id AS id FROM replica_groups r JOIN links l ON l.id = r.link_id, json_each(l.share_in) j
  WHERE json_extract(j.value, '$.id') = r.group_id AND json_type(j.value, '$.history') IS NULL;
UPDATE groups SET history='from_join' WHERE id IN (SELECT id FROM legacy_replicas);
UPDATE group_members SET joined_seq=9223372036854775807, admission='pending', admission_fence=NULL
  WHERE left_at IS NULL AND group_id IN (SELECT id FROM legacy_replicas);
DROP TABLE legacy_replicas;
ALTER TABLE deliveries ADD COLUMN held_reason TEXT;
