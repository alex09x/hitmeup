/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Federation nonces seen, durably: a signed server-to-server request is
// accepted once within its window, across restarts too (hitmeup-store
// server/fed_nonces.rs).

import { write } from "../conn.ts";
import type { ServerDb } from "./index.ts";

/**
 * Spend nonce `key` (valid until `expires`, unix seconds): true the first
 * time, false if it was seen. Lapsed nonces are dropped.
 */
export function spendFedNonce(db: ServerDb, key: string, expires: number, now: number): boolean {
  return write(db, (c) => {
    c.query("DELETE FROM fed_nonces WHERE expires_at <= ?1").run(now);
    return (
      c.query("INSERT OR IGNORE INTO fed_nonces(key, expires_at) VALUES (?1, ?2)").run(key, expires)
        .changes === 1
    );
  });
}
