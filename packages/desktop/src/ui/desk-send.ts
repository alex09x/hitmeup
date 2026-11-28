/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Sending from the desk (crates/hitmeup-desktop src/desk_send.rs). Each chat
// has its own composer, so a draft never moves to another chat; a text goes
// to the chat whose composer held it. A submitted text stays (its composer
// locked) until the outbox says it is kept; refused, or with no word in time,
// it stays for the person with why.

import { type ChatRow, compose, placeholder } from "@hitmeup/desktop-core/src/present.ts";
import type { ChatKey } from "@hitmeup/desktop-core/src/view.ts";
import { ulid } from "@hitmeup/proto";
import { Composer } from "../composer.ts";
import type { Res } from "../protocol.ts";
import { type Desk, k } from "./desk.ts";
import { addFiles, filesSent, filesWait, keptShas } from "./desk-attach.ts";
import { redraftKept } from "./desk-outbox.ts";
import { replied, replyCtx, replyTo } from "./desk-reply.ts";

/** How long a submitted text waits for the outbox's word before its composer opens again (ms). */
export const KEEP_WAIT_MS = 10_000;

/** The revision of a submission handed over from the earlier sign-in that owns its chat's draft. */
const HANDED_OVER = Number.MAX_SAFE_INTEGER;
/** The revision of a submission that owns no draft: its word never empties a composer. */
export const NO_DRAFT = Number.MAX_SAFE_INTEGER - 1;

/** A submission handed over to the next sign-in: `draft` says whether its chat's draft is still the one it came from. */
export type Handed = {
  id: string;
  key: ChatKey;
  text: string;
  draft: boolean;
  /** The message it answers, if any: part of its identity. */
  reply?: string;
  /** The files it names (their hashes): part of its identity too. */
  files: string[];
};

/** A text submitted from a composer, waiting for the outbox's word. */
export type Waiting = {
  key: ChatKey;
  text: string;
  /** The draft's revision when it was submitted. */
  revision: number;
  reply?: string;
  /** The reply selection's number when it was submitted. */
  ctx: number;
  files: string[];
};

/** The hashes of the files `request` names. */
function shas(request: Record<string, unknown>): string[] {
  const files = request.attachments;
  return (Array.isArray(files) ? files : [])
    .map((f) => (f as { sha256?: unknown }).sha256)
    .filter((s): s is string => typeof s === "string");
}

/** The open chat's composer. */
export function composer(d: Desk): Composer | undefined {
  return d.pane.pane === "chat" ? d.composers.get(k(d.pane.row.key)) : undefined;
}

/** Chat `row`'s composer, made the first time. */
export function composerFor(d: Desk, row: ChatRow): Composer {
  const have = d.composers.get(k(row.key));
  if (have !== undefined) return have;
  const input = new Composer(d.doc, placeholder(row));
  // The chat a composer writes to is looked up when it sends: a new DM's composer moves to the real DM.
  input.onSubmit = (text) => {
    const target = d.targets.get(input);
    if (target !== undefined) submit(d, target, input, text);
  };
  d.targets.set(input, row);
  const restored = d.restored.get(k(row.key));
  if (restored !== undefined) {
    d.restored.delete(k(row.key));
    input.setText(restored[1]);
    // A submission handed over with this text belongs to this draft.
    for (const w of d.pending.values())
      if (k(w.key) === k(row.key) && w.revision === HANDED_OVER && w.text === restored[1])
        w.revision = input.revision();
  }
  d.composers.set(k(row.key), input);
  return input;
}

/** The submissions still waiting for the outbox's word, each saying whether its chat's draft is still its own. */
export function waiting(d: Desk): Handed[] {
  const owns = (w: Waiting) => {
    const c = d.composers.get(k(w.key));
    const text = c === undefined ? w.revision === HANDED_OVER : c.revision() === w.revision;
    return text && replyCtx(d, w.key) === w.ctx;
  };
  return [...d.pending].map(([id, w]) => {
    const h: Handed = { id, key: w.key, text: w.text, draft: owns(w), files: w.files };
    if (w.reply !== undefined) h.reply = w.reply;
    return h;
  });
}

/** Submissions of the earlier sign-in of the same account: the same draft sent again is the same submission. */
export function restoreWaiting(d: Desk, handed: Handed[]): void {
  const kept = d.attach.kept();
  for (const h of handed) {
    // It owns the restored draft only with the same reply and the same files too.
    const restored = keptShas(kept.get(k(h.key))?.[1] ?? []);
    const sameFiles =
      restored.length === h.files.length && restored.every((s, i) => s === h.files[i]);
    const owns = h.draft && replyTo(d, h.key) === h.reply && sameFiles;
    const w: Waiting = {
      key: h.key,
      text: h.text,
      revision: owns ? HANDED_OVER : NO_DRAFT,
      ctx: replyCtx(d, h.key),
      files: h.files,
    };
    if (h.reply !== undefined) w.reply = h.reply;
    d.pending.set(h.id, w);
  }
}

/** Every waiting submission the outbox now holds is kept (its word may have been lost with the earlier sign-in). */
export function keptInOutbox(d: Desk): void {
  if (!d.outbox.ok) return;
  const ids = new Set(d.outbox.value.map((e) => e.id));
  for (const id of [...d.pending.keys()]) if (ids.has(id)) kept(d, id, { ok: true, value: id });
}

/** Every draft not yet sent, by chat. */
export function drafts(d: Desk): Map<string, [ChatKey, string]> {
  const out = new Map(d.restored);
  for (const [key, c] of d.composers) {
    const row = d.targets.get(c);
    if (row !== undefined && c.text().trim() !== "") out.set(key, [row.key, c.text()]);
  }
  return out;
}

/** Drafts from the earlier sign-in of the same account: each goes in its chat's composer. */
export function restoreDrafts(d: Desk, given: Map<string, [ChatKey, string]>): void {
  for (const [key, v] of given) {
    const c = d.composers.get(key);
    if (c !== undefined) c.setText(v[1]);
    else d.restored.set(key, v);
  }
}

/** Keep `text` from chat `row`'s composer `input` in the outbox; the composer is emptied only once it is kept. */
export function submit(d: Desk, row: ChatRow, input: Composer, text: string): void {
  const base = compose(row.reference, text);
  if (base === undefined) return;
  const request: Record<string, unknown> = { ...base };
  const key = row.key;
  // Reply in thread: part of the identity.
  const reply = replyTo(d, key);
  if (reply !== undefined) request.reply_to = reply;
  // Files: only once every one arrived.
  const wait = filesWait(d, key);
  if (wait !== undefined) {
    d.sendNotes.set(k(key), wait);
    d.notify();
    return;
  }
  addFiles(d, key, request);
  const files = shas(request);
  if (!d.outbox.ok) {
    d.sendNotes.set(k(key), `Not sent: sending is off (${d.outbox.why}). The text stays.`);
    d.notify();
    return;
  }
  // The same draft submitted again (no word came in time) is the same submission: the outbox keeps it once.
  const revision = input.revision();
  const ctx = replyCtx(d, key);
  const again = [...d.pending].find(
    ([, w]) => k(w.key) === k(key) && w.text === text && w.revision === revision && w.ctx === ctx,
  );
  // A new submission's id is its outbox entry's id, as the outbox's own (a ULID).
  const id = again?.[0] ?? ulid();
  if (!d.ask({ c: "send", submission: id, project: key[0], request })) {
    d.sendNotes.set(k(key), "Not sent: the network side stopped. The text stays.");
    d.notify();
    return;
  }
  const w: Waiting = { key, text, revision, ctx, files };
  if (reply !== undefined) w.reply = reply;
  d.pending.set(id, w);
  d.lockedBy.set(k(key), id);
  d.sendNotes.delete(k(key));
  input.setLocked(true);
  setTimeout(() => noWord(d, id), d.keepWaitMs);
  d.notify();
}

/** Unlock chat `key`'s composer if submission `id` holds its lock. */
function release(d: Desk, key: ChatKey, id: string): boolean {
  if (d.lockedBy.get(k(key)) !== id) return false;
  d.lockedBy.delete(k(key));
  d.composers.get(k(key))?.setLocked(false);
  return true;
}

/** No word on submission `id` in time: its composer opens again with the text. */
function noWord(d: Desk, id: string): void {
  const w = d.pending.get(id);
  if (w === undefined) return;
  if (release(d, w.key, id))
    d.sendNotes.set(
      k(w.key),
      "Not confirmed yet: the text stays; Enter tries the same message again, never a second one.",
    );
  d.notify();
}

/**
 * The outbox's word on submission `id`: it empties the composer only if the
 * draft did not change since, and unlocks it only if this submission holds the lock.
 */
export function kept(d: Desk, id: string, result: Res<string>): void {
  const w = d.pending.get(id);
  if (w === undefined) return;
  d.pending.delete(id);
  const owner = release(d, w.key, id);
  // The draft is its text AND its reply selection: a receipt clears either only if both are still the ones submitted.
  const sameReply = replyCtx(d, w.key) === w.ctx;
  const c = d.composers.get(k(w.key));
  if (c === undefined) {
    // Its chat not opened since the hand-over: the handed-over draft of the kept text is no draft any more.
    const owned = w.revision === HANDED_OVER && sameReply;
    if (result.ok && owned && d.restored.get(k(w.key))?.[1] === w.text) {
      d.restored.delete(k(w.key));
      replied(d, w.key);
      filesSent(d, w.key);
    }
    return;
  }
  if (result.ok && c.revision() === w.revision && sameReply) {
    c.setText("");
    replied(d, w.key);
    filesSent(d, w.key);
    // Entries given back to it may be given back again.
    redraftKept(d, w.key);
    d.sendNotes.delete(k(w.key));
  } else if (result.ok) d.sendNotes.set(k(w.key), "An earlier text was kept and will be sent.");
  else if (owner || !d.lockedBy.has(k(w.key)))
    d.sendNotes.set(k(w.key), `Not sent: ${result.why}. The text stays.`);
}

/** The Send button: the same path as Enter in the open composer. */
export function sendOpen(d: Desk): void {
  composer(d)?.submitNow();
}
