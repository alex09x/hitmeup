/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

-- A group that ended with all its Requests cancelled and no PR has its branch
-- deleted from the remote by the Queue; this is when the Queue reported it.
ALTER TABLE request_groups ADD COLUMN branch_deleted_at INTEGER;
