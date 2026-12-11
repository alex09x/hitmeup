/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
-- The files a group send-back's Ticket touched when it landed, as the Queue
-- read them (a JSON array of paths), and the landing commit they are the files
-- of (`paths_head`, the work_queue head_sha of that one landing). Both NULL
-- when the files are not known to be exactly that one landing's (the Ticket
-- landed more than once, or the Queue's list may be cut). A review of the
-- unchanged returned candidate is handed them with that landing.
ALTER TABLE request_group_fixes ADD COLUMN paths TEXT;
ALTER TABLE request_group_fixes ADD COLUMN paths_head TEXT;
