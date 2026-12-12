/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
-- Why the worker lane does not take the group's wanted merge Run (no place fits, the chooser
-- refuses, no git identity), as the lane reports it on every check: merge_refused is the reason,
-- merge_refused_first when this reason was first reported, merge_refused_last its latest report,
-- merge_refused_told 1 once the lead was told of a reason that stood for the lead delay. A
-- different reason replaces it and restarts both the first time and the mark; a reason that is
-- not reported again within the expiry, a claim, a result and a merge no longer wanted clear all
-- four. merge_refused_merging is set while a group that was merging (its sync wanted, the merge
-- Run to bring the base in) waits on such a reason: the time it entered merging, so the group
-- goes back to merging with that time once the reason is gone; NULL for a group that was working.
-- This migration has no Rust counterpart.
ALTER TABLE request_groups ADD COLUMN merge_refused TEXT;
ALTER TABLE request_groups ADD COLUMN merge_refused_first INTEGER;
ALTER TABLE request_groups ADD COLUMN merge_refused_last INTEGER;
ALTER TABLE request_groups ADD COLUMN merge_refused_told INTEGER NOT NULL DEFAULT 0
  CHECK (merge_refused_told IN (0, 1));
ALTER TABLE request_groups ADD COLUMN merge_refused_merging INTEGER;
