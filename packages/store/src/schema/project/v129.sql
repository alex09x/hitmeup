/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
-- The group merge Run: when the base does not merge into the branch of a group, a merge Run is
-- wanted (no Request is opened). merge_state: idle (nothing wanted), wanted (a lane may claim it),
-- running (a Run holds the claim merge_claim/merge_fence until merge_lease_until, unix ms),
-- ready (the Run kept a merge commit, merge_result JSON, for the Queue to land), failed (two
-- failed attempts: the group waits for the lead, merge_note says what to do by hand).
-- merge_attempts counts failed attempts only; a branch that moved is not one.
-- merge_branch/merge_base/merge_paths (JSON list) name the conflict; merge_why is the last
-- reason of a failed attempt. merge_tell is 1 from the turn to failed until the one line that
-- tells the lead has been written to the group's chat. A report of the branch 0 behind its base
-- resets all of it.
ALTER TABLE request_groups ADD COLUMN merge_state TEXT NOT NULL DEFAULT 'idle'
  CHECK (merge_state IN ('idle','wanted','running','ready','failed'));
ALTER TABLE request_groups ADD COLUMN merge_attempts INTEGER NOT NULL DEFAULT 0
  CHECK (merge_attempts >= 0);
ALTER TABLE request_groups ADD COLUMN merge_claim TEXT;
ALTER TABLE request_groups ADD COLUMN merge_fence INTEGER NOT NULL DEFAULT 0;
ALTER TABLE request_groups ADD COLUMN merge_lease_until INTEGER;
ALTER TABLE request_groups ADD COLUMN merge_branch TEXT;
ALTER TABLE request_groups ADD COLUMN merge_base TEXT;
ALTER TABLE request_groups ADD COLUMN merge_paths TEXT NOT NULL DEFAULT '[]';
ALTER TABLE request_groups ADD COLUMN merge_result TEXT;
ALTER TABLE request_groups ADD COLUMN merge_why TEXT;
ALTER TABLE request_groups ADD COLUMN merge_note TEXT;
ALTER TABLE request_groups ADD COLUMN merge_at INTEGER;
ALTER TABLE request_groups ADD COLUMN merge_tell INTEGER NOT NULL DEFAULT 0;
