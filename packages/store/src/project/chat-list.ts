/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The chats of a principal (hitmeup-store project/chat_list.rs). For now
// indexing a new DM's members; the lists come with the rest of the module.

import type { Database } from "bun:sqlite";

/** Index DM thread `id`'s participants (`dm_members`), in the transaction that makes it. */
export function dmMembersTx(c: Database, id: string, ids: readonly string[]): void {
  const add = c.query("INSERT OR IGNORE INTO dm_members(thread_id, principal_id) VALUES (?1,?2)");
  for (const p of ids) add.run(id, p);
}
