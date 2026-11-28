/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Hand-written frames and message views for the live state's tests (the
// helpers of crates/hitmeup-desktop-core/tests/live_rules.rs and
// live_loads.rs).

import type { ChatKey, Json } from "../src/live.ts";
import type { Live } from "../src/live-load.ts";

const two = (n: number) => String(n).padStart(2, "0");

/** Message `id` of chat `chat` (a group of project P). */
export const msgIn = (chat: string, id: string, seq: number, body: string): Json => ({
  id,
  seq,
  project_id: "P",
  chat: { kind: "group", id: chat, name: "ops" },
  from: { name: "bob" },
  body,
  deleted: null,
  pinned: false,
  created_at: `2026-11-17T12:00:${two(seq)}Z`,
});

export const msg = (id: string, seq: number, body: string) => msgIn("G", id, seq, body);

export const item = (m: Json): Json => ({
  attention: "wake",
  state: "delivered",
  retired: null,
  reason: "mention",
  message: m,
});

export const key: ChatKey = ["P", "group:G"];
export const key2: ChatKey = ["P", "group:H"];

export const frame = (kind: string, data: unknown): Json => ({
  type: kind,
  cursor: "c",
  project_id: "P",
  data,
});

export const page = (items: unknown[]): Json => ({ items });

export const idsOf = (l: Live, k: ChatKey) => (l.chat(k) ?? []).map((m) => m.id);
export const rows = (l: Live) => l.forYou().map((f) => f.message_id);
