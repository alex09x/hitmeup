/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
-- The highest operation number of the peer's state or end applied to an ask:
-- one sent again, or an older one that comes late, changes nothing.
ALTER TABLE work_asks ADD COLUMN peer_op INTEGER NOT NULL DEFAULT 0;
