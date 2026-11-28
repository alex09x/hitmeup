/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Opening a chat, and DMs started from "jump anywhere"
// (crates/hitmeup-desktop src/desk.rs `open` and desk_newdm.rs). The DM with a
// person is the chat list's DM PROVEN one-to-one with them, never one whose
// label is their name. With none yet, a new DM (key `new:<their id>`) is sent
// to `dm:@name`; when the chat list names the real DM, every new DM of that
// project becomes it, open or not: its composer, its waiting texts, its notes
// and its draft move over; a draft already there is kept, the moved one
// appended. The outbox is told that the name and the id are one chat.

import type { Member } from "@hitmeup/desktop-core/src/jump.ts";
import type { ChatRow } from "@hitmeup/desktop-core/src/present.ts";
import type { ChatKey } from "@hitmeup/desktop-core/src/view.ts";
import { type Desk, k, sameKey } from "./desk.ts";
import { moveDraftParts } from "./desk-attach.ts";
import { watchGroup } from "./desk-group.ts";
import { composerFor, NO_DRAFT } from "./desk-send.ts";

/** Open chat `row`: loaded by the network side; its own composer, with its own draft, takes the keys. */
export function open(d: Desk, row: ChatRow): void {
  // A DM not started yet has nothing to load.
  if (!row.key[1].startsWith("new:")) d.ask({ c: "open", row });
  const c = composerFor(d, row);
  d.pane = { pane: "chat", row };
  d.focusNext = c.el;
  d.boards.watchAgent(row);
  watchGroup(d, row);
  d.notify();
}

/** Two drafts as one (either may be empty). */
const join = (a: string, b: string) => `${a.trim()} ${b.trim()}`.trim();

/** The DM with `m`: the one proven one-to-one with them, else a new one (the same new one again). */
export function openPerson(d: Desk, m: Member): void {
  d.current = m.project;
  const proven = d.sidebars.get(m.project)?.direct.find((r) => r.peer?.[0] === m.id);
  const row: ChatRow = proven ?? {
    key: [m.project, `new:${m.id}`],
    reference: `dm:@${m.name}`,
    label: m.name,
    kind: m.kind,
    for_you: 0,
    more: false,
    last: null,
    last_at: null,
    peer: [m.id, m.name],
    // A member of this project: its name is its address.
    address: m.name,
  };
  open(d, row);
}

/** Project `project`'s chat list came: tell the outbox each proven DM's name, and make every new DM whose real DM is listed that DM. */
export function reconcileNewDms(d: Desk, project: string): void {
  const sb = d.sidebars.get(project);
  if (sb === undefined) return;
  const proven = sb.direct.filter((r) => r.peer !== null);
  // By its address only: a DM with someone nothing reaches by name gets no `dm:@name` route.
  for (const r of proven)
    if (r.address !== null)
      d.ask({
        c: "outbox",
        action: { act: "alias", project, name: `dm:@${r.address}`, id: r.reference },
      });
  const news = new Map<string, ChatKey>();
  const add = (key: ChatKey) => {
    if (key[0] === project && key[1].startsWith("new:")) news.set(k(key), key);
  };
  for (const row of d.targets.values()) add(row.key);
  for (const [key] of d.restored.values()) add(key);
  for (const w of d.pending.values()) add(w.key);
  // A draft of files only (handed over, never opened) too.
  for (const [key] of d.attach.files.values()) add(key);
  for (const [key] of d.menu.replying.values()) add(key);
  if (d.pane.pane === "chat") add(d.pane.row.key);
  for (const [, old] of [...news].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const id = old[1].slice("new:".length);
    const real = proven.find((r) => r.peer?.[0] === id);
    if (real !== undefined) becomes(d, old, real);
  }
}

/** Append `more` to `to`'s draft (its composer's, else its handed-over one): no draft is ever dropped. */
function append(d: Desk, to: ChatKey, more: string): void {
  if (more.trim() === "") return;
  const c = d.composers.get(k(to));
  if (c !== undefined) c.setText(join(c.text(), more));
  else d.restored.set(k(to), [to, join(d.restored.get(k(to))?.[1] ?? "", more)]);
}

/** New DM `old` is `real` now. */
function becomes(d: Desk, old: ChatKey, real: ChatRow): void {
  const to = real.key;
  // A draft there already (open, handed over, or with files): the two are merged.
  const merged = d.composers.has(k(to)) || d.restored.has(k(to)) || d.attach.files.has(k(to));
  moveDraftParts(d, old, to, merged);
  const c = d.composers.get(k(old));
  if (c !== undefined) {
    d.composers.delete(k(old));
    d.targets.delete(c);
    const there = d.composers.get(k(to));
    if (there !== undefined) {
      // Both have a draft: merged, so neither is what a waiting submission was made from; the moved composer goes.
      for (const w of d.pending.values()) if (sameKey(w.key, old)) w.revision = NO_DRAFT;
      d.lockedBy.delete(k(old));
      append(d, to, c.text());
      // Typing goes on in the composer that stays, if it went to the one that goes.
      if (d.doc.activeElement === c.el) d.focusNext = there.el;
    } else {
      // Moved whole, rebound; a draft handed over for the real DM goes in front of it.
      d.targets.set(c, real);
      d.composers.set(k(to), c);
      const before = d.restored.get(k(to));
      if (before !== undefined) {
        d.restored.delete(k(to));
        c.setText(join(before[1], c.text()));
      }
    }
  }
  for (const w of d.pending.values()) if (sameKey(w.key, old)) w.key = to;
  const lock = d.lockedBy.get(k(old));
  if (lock !== undefined) {
    d.lockedBy.delete(k(old));
    if (!d.lockedBy.has(k(to))) d.lockedBy.set(k(to), lock);
  }
  const note = d.sendNotes.get(k(old));
  if (note !== undefined) {
    d.sendNotes.delete(k(old));
    d.sendNotes.set(k(to), note);
  }
  const t = d.restored.get(k(old));
  if (t !== undefined) {
    d.restored.delete(k(old));
    append(d, to, t[1]);
  }
  if (d.pane.pane === "chat" && sameKey(d.pane.row.key, old)) {
    d.ask({ c: "open", row: real });
    d.pane = { pane: "chat", row: real };
    // A first DM to an agent gets its panel now.
    d.boards.watchAgent(real);
  }
}
