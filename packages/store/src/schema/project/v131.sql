/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
-- Refused merges of a group and the resumable sync of its branch.
--   refusals_total: every refusal of the group's merge the Queue reported.
--   refusals_same: the consecutive refusals with the reason of the last one (a refusal with
--     another reason starts again at 1; the total keeps counting).
--   refusal_reason: the reason of the last refusal (behind, conflict, other).
--   refusal_head, refusal_base: the head and base commit the last refused merge was tried on (the
--     base the Queue named in the refusal); refusal_seen_base: the base head the server knew when
--     the refusal came (the CI watcher's, maybe older). The merge is not offered again while the
--     group's head is that of the refusal and the base is either of the two.
--   sync_state: 'wanted' after a refusal as behind, until the Queue reports the branch brought up
--     to date (synced); sync_old_head and sync_base are the head and base the group had then, so
--     the sync survives a restart of the Queue and of the server.
--   merging_since: when the group entered merging (unix ms; NULL outside merging).
ALTER TABLE request_groups ADD COLUMN refusals_total INTEGER NOT NULL DEFAULT 0
  CHECK (refusals_total >= 0);
ALTER TABLE request_groups ADD COLUMN refusals_same INTEGER NOT NULL DEFAULT 0
  CHECK (refusals_same >= 0);
ALTER TABLE request_groups ADD COLUMN refusal_reason TEXT
  CHECK (refusal_reason IS NULL OR refusal_reason IN ('behind', 'conflict', 'other'));
ALTER TABLE request_groups ADD COLUMN refusal_head TEXT;
ALTER TABLE request_groups ADD COLUMN refusal_base TEXT;
ALTER TABLE request_groups ADD COLUMN refusal_seen_base TEXT;
ALTER TABLE request_groups ADD COLUMN sync_state TEXT NOT NULL DEFAULT 'idle'
  CHECK (sync_state IN ('idle', 'wanted'));
ALTER TABLE request_groups ADD COLUMN sync_old_head TEXT;
ALTER TABLE request_groups ADD COLUMN sync_base TEXT;
ALTER TABLE request_groups ADD COLUMN merging_since INTEGER;
-- Groups already merging started then at the latest at their last change.
UPDATE request_groups SET merging_since=updated_at WHERE state='merging';
-- Every way into merging stamps the time (the updated_at the same statement sets) and every way
-- out clears it, wherever the state is changed.
CREATE TRIGGER request_groups_merging_enter AFTER UPDATE OF state ON request_groups
  WHEN NEW.state='merging' AND OLD.state<>'merging'
BEGIN
  UPDATE request_groups SET merging_since=NEW.updated_at WHERE id=NEW.id;
END;
CREATE TRIGGER request_groups_merging_leave AFTER UPDATE OF state ON request_groups
  WHEN OLD.state='merging' AND NEW.state<>'merging'
BEGIN
  UPDATE request_groups SET merging_since=NULL WHERE id=NEW.id;
END;
-- The group's journal: what happened to the group, in order, one row per entry, with the reason.
-- A refused merge is one entry (kind 'merge_refused', the reason, and a JSON body with the head,
-- base, detail, the counts and whether the group went to the lead). The log of a SHARED chat
-- group (group_events) is the federation's replicated log and takes message and directory
-- entries only; a group with board work is never shared.
CREATE TABLE request_group_journal (
  group_id TEXT NOT NULL REFERENCES request_groups(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL CHECK (seq >= 1),
  kind TEXT NOT NULL CHECK (kind IN ('merge_refused')),
  reason TEXT,
  body TEXT NOT NULL CHECK (json_valid(body)),
  at INTEGER NOT NULL,
  PRIMARY KEY (group_id, seq)
) STRICT;
