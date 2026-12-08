/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
-- The notice of a revoked link to its peer: kept until the peer acknowledged
-- it (or answered that it has no such link any more), and tried again with a
-- growing wait, so a peer that was down at the moment of the revoke still
-- ends its asks and stops sending ask operations over the link.
CREATE TABLE link_revoke_outbox (
  link_id TEXT PRIMARY KEY,
  next_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  sent_at INTEGER
);
