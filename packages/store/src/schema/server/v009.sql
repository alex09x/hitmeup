/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
-- Work settings, global layer: the server's defaults for every project. A
-- key without a row has its built-in default. The value is JSON.
CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  updated_by TEXT NOT NULL
) STRICT;
-- The server's owner, who may change the global defaults: the account the
-- setup made, recorded once (meta server_owner). A server set up before this
-- records its first account, by the order of insertion (setup refuses to run
-- while any account exists, so the setup account is the first row).
INSERT OR IGNORE INTO meta(key, value)
  SELECT 'server_owner', id FROM accounts ORDER BY rowid LIMIT 1;
