/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
-- An ask operation given up (its link was revoked, or its ask taken back
-- before it was ever tried) is marked here, never as sent: `sent_at` means a
-- signed acknowledgement of the peer, and an abandoned entry is not retried.
ALTER TABLE work_ask_outbox ADD COLUMN abandoned_at INTEGER;
