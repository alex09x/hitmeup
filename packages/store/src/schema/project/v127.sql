/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
-- The base commit the Queue measured the behind count against (the commit of the base branch
-- head it compared the group branch with). The Queue hint for a made group branch wakes the Queue
-- only when the count is above 0, when no commit was reported (NULL: a row from before this
-- column, or a Queue that does not send it), or when the base head the server knows (ci_base) is
-- another commit than the measured one.
ALTER TABLE request_groups ADD COLUMN behind_commit TEXT;
