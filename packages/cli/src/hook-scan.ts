/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What waits for an agent, as the hooks see it (crates/hmu/src/hook_scan.rs):
// its wake deliveries not retired or acked, read page by page to the end of
// the inbox.

import { type Client, messages } from "@hitmeup/client";
import { at, type Json, list, maybeStr, str } from "./json.ts";

/** One pending wake delivery, as the hook shows it. */
export interface Item {
  id: string;
  from: string;
  chat: string;
  urgent: boolean;
  linked: boolean;
}

/** At most 64 characters, no control characters. */
const oneLine = (s: string) => [...s.replace(/\p{Cc}/gu, "")].slice(0, 64).join("");

/** Wake deliveries still to handle (not retired, not acked), in the inbox's order. */
export function items(v: Json): Item[] {
  return list(v, "items")
    .filter((d) => (at(d, "retired") ?? null) === null && str(d, "state") !== "acked")
    .flatMap((d) => {
      const m = at(d, "message");
      const id = maybeStr(m, "id");
      if (id === undefined) return [];
      const c = at(m, "chat");
      const chat = str(c, "kind") === "dm" ? "a DM" : `#${oneLine(maybeStr(c, "name") ?? "?")}`;
      const from = at(m, "from");
      return [
        {
          id: oneLine(id),
          from: oneLine(maybeStr(from, "name") ?? "?"),
          chat,
          urgent: str(m, "priority") === "urgent",
          linked: str(from, "kind") === "remote",
        },
      ];
    });
}

/**
 * Inbox page size, and how many pages one look reads at most: far more than
 * the server keeps active per recipient. The scan asks for actionable
 * deliveries only, so retired or expired history never uses up the bound.
 */
const PAGE = 200;
const PAGES = 200;

/** What waits: urgent first, then oldest first; `complete` when the scan reached the end. */
export interface Pending {
  items: Item[];
  complete: boolean;
}

export const pendingIds = (p: Pending) => new Set(p.items.map((i) => i.id));

/** Every wake delivery still to handle, page by page to the end (bounded by PAGES). */
export async function pending(c: Client, project: string): Promise<Pending> {
  const out: Item[] = [];
  let cursor: string | undefined;
  let complete = false;
  for (let i = 0; i < PAGES; i++) {
    const q: messages.InboxQuery = { attention: "wake", project, limit: PAGE, active: true };
    if (cursor !== undefined) q.cursor = cursor;
    const v = await messages.inbox(c, q);
    out.push(...items(v));
    cursor = maybeStr(v, "next");
    if (cursor === undefined) {
      complete = true;
      break;
    }
  }
  // The inbox lists newest first; a stable sort keeps the order within urgency.
  out.reverse();
  out.sort((a, b) => Number(b.urgent) - Number(a.urgent));
  return { items: out, complete };
}
