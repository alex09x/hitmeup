/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A message's menu (crates/hitmeup-desktop-core src/message_menu.rs, the
// Interactions board): reply in its thread, pin or unpin it, who got it (the
// trace: only for its sender here), a request's results, and a link to it.
// And the trace as rows: recipient, delivery, state.

import { oneLine } from "@hitmeup/proto";
import { short } from "./agent-panel.ts";
import { at, s } from "./live-rows.ts";
import { clock, type MessageRow } from "./present.ts";

/** One thing the menu offers. */
export type Item =
  | { item: "reply" }
  /** Pin (`on`) or unpin. */
  | { item: "pin"; on: boolean }
  | { item: "trace" }
  /** A request's results (a digest, or a question an answer names). */
  | { item: "results" }
  | { item: "copy_link" };

/** Its selector (tests and keyboard). */
export function itemId(i: Item): string {
  if (i.item === "pin") return i.on ? "menu-pin" : "menu-unpin";
  if (i.item === "copy_link") return "menu-link";
  return `menu-${i.item}`;
}

/** What it says in chat `chat` (`#ops`), and a quiet note. */
export function itemLabel(i: Item, chat: string): [string, string | undefined] {
  switch (i.item) {
    case "reply":
      return ["Reply in thread", undefined];
    case "pin":
      return i.on ? [`Pin to ${chat}`, undefined] : ["Unpin", undefined];
    case "trace":
      return ["Who got it (trace)", "you sent it"];
    case "results":
      return ["Results", "who answered"];
    case "copy_link":
      return ["Copy link", undefined];
  }
}

/**
 * What the menu offers on message `m` for viewer `me` (`results`: it opens a
 * request's results): a deleted one takes no reply and no pin; the trace is
 * offered on one's own message.
 */
export function items(m: MessageRow, me: string, results: boolean): Item[] {
  const out: Item[] = [];
  if (!m.deleted) out.push({ item: "reply" }, { item: "pin", on: !m.pinned });
  if (m.sender === me && m.badge === null) out.push({ item: "trace" });
  if (results) out.push({ item: "results" });
  out.push({ item: "copy_link" });
  return out;
}

/** The link to message `id` in chat `chat` (`#ops`) of project `project` (its name): `hitmeup:shop/#ops/01J9…`. */
export const link = (project: string, chat: string, id: string) =>
  `hitmeup:${project}/${chat}/${id}`;

/**
 * What a reply answers, in one safe line: `bob · 09:41 — Release 2.4 is cut…`
 * (control and bidi marks out, whitespace folded, cut short); a deleted or
 * expired message says so, never its old text.
 */
export function replyLine(m: MessageRow): string {
  if (m.deleted) return `${m.sender}'s message, no longer kept`;
  const says = [...oneLine(m.body)].slice(0, 60).join("");
  return `${m.sender} · ${m.time} — ${says}`;
}

/** The trace's title: `builder's message 01J9…Q4 in #ops`. */
export const traceTitle = (sender: string, id: string, chat: string) =>
  `${sender}'s message ${short(id)} in ${chat}`;

/** One recipient of a trace: (recipient, delivery, state). */
export type TraceRow = [string, string, string];

/**
 * Trace `t` (`GET …/trace`) as rows, for a viewer `offsetMin` minutes east of
 * UTC: `wake (%developer)` or `quiet`; `acked 09:50`, `read 09:44`, or the
 * state as the server says it.
 */
export function traceRows(t: unknown, offsetMin: number): TraceRow[] {
  const list = at(t, "items");
  return (Array.isArray(list) ? list : []).map((r): TraceRow => {
    const n = at(at(r, "recipient"), "name");
    const name = typeof n === "string" ? n : "someone";
    // The server's `passive` is shown as quiet.
    const a = s(at(r, "attention"));
    const attention = a === "passive" || a === "quiet" ? "quiet" : a;
    const why = at(r, "reason");
    const delivery =
      typeof why === "string" && attention !== "quiet" ? `${attention} (${why})` : attention;
    const when = (k: string) => {
      const v = at(r, k);
      return typeof v === "string" ? clock(v, offsetMin) : "";
    };
    const st = s(at(r, "state"));
    let state = st;
    if (st === "acked") state = `acked ${when("acked_at")}`;
    else if (st === "read") state = `read ${when("read_at")}`;
    const retired = at(r, "retired");
    state = typeof retired === "string" ? `${state.trim()} (retired: ${retired})` : state.trim();
    return [name, delivery, state];
  });
}

/**
 * Each row that answers another says what it answers: the answered message in
 * a line if it is among `rows`, else that it is not shown. One pass; a line
 * only for a row something answers.
 */
export function withReplies(rows: MessageRow[]): void {
  const index = new Map(rows.map((r, i) => [r.id, i]));
  const lines = new Map<number, string>();
  for (const r of rows) {
    if (r.reply_to === null) continue;
    const p = index.get(r.reply_to);
    if (p === undefined) {
      r.reply = "a message not shown here";
      continue;
    }
    let line = lines.get(p);
    if (line === undefined) {
      line = replyLine(rows[p] as MessageRow);
      lines.set(p, line);
    }
    r.reply = line;
  }
}
