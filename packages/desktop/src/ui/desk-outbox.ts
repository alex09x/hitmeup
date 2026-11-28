/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The outbox as the desk shows it (crates/hitmeup-desktop
// src/desk_outbox_view.rs and desk_redraft.rs): the open chat's unsettled
// entries, every unsent message, the footer's line, what each state says and
// the actions it allows; and Back to the draft for an entry refused because
// the server no longer has one of its files (the entry itself stays until the
// person discards it).

import { filesGone } from "@hitmeup/desktop-core/src/attach.ts";
import type { ChatRow } from "@hitmeup/desktop-core/src/present.ts";
import { type ChatKey, type Entry, route } from "@hitmeup/desktop-core/src/view.ts";
import type { OutboxAction } from "../protocol.ts";
import { type Desk, k, sameKey } from "./desk.ts";
import { draftMoved, replyToMessage } from "./desk-reply.ts";

/** Act on an outbox entry. */
export function outboxAction(d: Desk, a: OutboxAction): void {
  if (!d.ask({ c: "outbox", action: a })) d.notify();
}

const chatOf = (e: Entry) => {
  const c = (e.request as { chat?: unknown } | null)?.chat;
  return typeof c === "string" ? c : "";
};

/**
 * Whether entry `e` was written to chat `row`: by its reference, or for a DM
 * proven one-to-one by that person's ADDRESS (a DM started from "jump
 * anywhere" is sent to `dm:@name` before it has an id).
 */
export function sentTo(e: Entry, row: ChatRow, me: string): boolean {
  const chat = chatOf(e);
  const byName = row.address !== null && route(chat, me) === route(`dm:@${row.address}`, me);
  return chat === row.reference || byName;
}

/** The open chat's outbox entries still to show: not sent yet, refused, uncertain, or proposed. */
export function unsettled(d: Desk): Entry[] {
  if (d.pane.pane !== "chat" || !d.outbox.ok) return [];
  const open = d.pane.row;
  // The chat as the list has it NOW; a new DM is not listed yet: its own row; one no longer listed matches nothing.
  const sb = d.sidebars.get(open.key[0]);
  const listed = sb && [...sb.direct, ...sb.groups].find((r) => sameKey(r.key, open.key));
  let row: ChatRow | undefined = listed;
  if (row === undefined && open.key[1].startsWith("new:")) row = open;
  if (row === undefined) return [];
  const r = row;
  return d.outbox.value.filter(
    (e) => e.project === r.key[0] && sentTo(e, r, d.me) && e.state.state !== "sent",
  );
}

/** Every unsent message of this device, whatever became of its chat: what the footer's line opens. */
export const unsent = (d: Desk) =>
  d.outbox.ok ? d.outbox.value.filter((e) => e.state.state !== "sent") : [];

export function showOutbox(d: Desk): void {
  d.pane = { pane: "outbox" };
  d.notify();
}

/** One line on the outbox for the footer: why sending is off, or how many messages need the person. */
export function outboxLine(d: Desk): string | undefined {
  if (!d.outbox.ok) return `Sending is off: ${d.outbox.why}`;
  const need = d.outbox.value.filter(
    (e) => e.state.state === "failed" || (e.state.state === "uncertain" && !e.state.released),
  ).length;
  return need > 0 ? `${need} message(s) need you` : undefined;
}

/** What an entry's state says, and the actions it allows. */
export function describe(e: Entry): [string, [string, OutboxAction][]] {
  const id = e.id;
  const s = e.state;
  switch (s.state) {
    case "waiting": {
      // Tried with no answer to trust: it may be on the server already, so never "not sent".
      const text =
        s.attempts === 0 || s.last_error === undefined
          ? "Sending…"
          : `Not confirmed yet; trying again with the same key: ${s.last_error}`;
      return [
        text,
        e.first_try_at === null
          ? [["Cancel", { act: "cancel", id }]]
          : [["Stop", { act: "stop", id }]],
      ];
    }
    case "sent":
      return ["Sent", []];
    case "proposed":
      return ["Proposed: the chat's owner decides", []];
    case "failed":
      return [
        `Refused (${s.code}): ${s.why}`,
        [
          ["Try again", { act: "retry", id }],
          ["Discard", { act: "cancel", id }],
        ],
      ];
    case "uncertain": {
      const actions: [string, OutboxAction][] = [["Send again", { act: "resend", id }]];
      if (!s.released) actions.push(["Stop", { act: "stop", id }]);
      return [`May have been sent: ${s.why}`, actions];
    }
  }
}

/** Whether outbox entry `e` was refused for a file the server no longer has. */
export const entryLostFiles = (e: Entry) =>
  e.state.state === "failed" && filesGone(e.state.code, e.state.why);

/** The chat entry `e` was written to, if it is listed. */
function chatOfEntry(d: Desk, e: Entry): ChatKey | undefined {
  const sb = d.sidebars.get(e.project);
  return sb && [...sb.groups, ...sb.direct].find((r) => sentTo(e, r, d.me))?.key;
}

/** Give entry `e`'s text and reply back to its chat's draft (once). */
export function backToDraft(d: Desk, e: Entry): void {
  if (d.attach.redrafted.has(e.id)) return;
  const key = chatOfEntry(d, e);
  if (key === undefined) {
    d.status = "Its chat is gone; the message stays in Unsent.";
    d.notify();
    return;
  }
  const body = (e.request as { body?: unknown } | null)?.body;
  const text = typeof body === "string" ? body : "";
  const join = (before: string) => (before.trim() === "" ? text : `${before}\n${text}`);
  const c = d.composers.get(k(key));
  if (c !== undefined) c.setText(join(c.text()));
  else d.restored.set(k(key), [key, join(d.restored.get(k(key))?.[1] ?? "")]);
  const reply = (e.request as { reply_to?: unknown } | null)?.reply_to;
  if (typeof reply === "string") replyToMessage(d, key, reply);
  else draftMoved(d, key);
  d.sendNotes.set(
    k(key),
    "Its files are no longer on the server: attach them again, then send. The old message stays in Unsent until you discard it.",
  );
  d.attach.redrafted.set(e.id, key);
  d.notify();
}

/** A submission of chat `key` was kept: the entries given back to its draft may be given back again. */
export function redraftKept(d: Desk, key: ChatKey): void {
  for (const [id, other] of [...d.attach.redrafted])
    if (sameKey(other, key)) d.attach.redrafted.delete(id);
}
