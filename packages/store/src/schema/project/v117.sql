/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
-- How far a group branch is behind the base, as the Queue measured it after
-- its last attempt to bring the branch up to date.
--   behind: the number of base commits the branch lacks (NULL: not measured,
--     as in every group made before this migration).
--   behind_at: when the Queue reported it.
--   behind_base: the base branch the count is against (named for the card).
ALTER TABLE request_groups ADD COLUMN behind INTEGER CHECK (behind IS NULL OR behind >= 0);
ALTER TABLE request_groups ADD COLUMN behind_at INTEGER;
ALTER TABLE request_groups ADD COLUMN behind_base TEXT;
