/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Attaching files on the desk (crates/hitmeup-desktop src/desk_attach.rs and
// desk_chooser.rs, the Interactions board): per chat, the draft's files.
// Chosen files are checked against the limits (a refused one is listed with
// why, nothing sent), each uploads on its own with how far it is; Cancel stops
// one, Retry tries an interrupted one again, ✕ takes one away. Adding or
// taking away a file is a new draft. The message goes only when every file
// arrived. A chooser's choice lands on the chat it was opened on, or the real
// DM it became; it is retired when that chat is refused or its project is no
// longer listed.

import {
  allArrived,
  type File,
  named,
  nameRefused,
  refuse,
} from "@hitmeup/desktop-core/src/attach.ts";
import type { ChatKey } from "@hitmeup/desktop-core/src/view.ts";
import { DEFAULT_LIMITS } from "@hitmeup/proto";
import { type Desk, k, sameKey } from "./desk.ts";
import { draftMoved } from "./desk-reply.ts";

export type { File } from "@hitmeup/desktop-core/src/attach.ts";

/** A file the person chose: where it is, its name, its size. */
export type Picked = { path: string; name: string; size: number };

/** What the network side stopping says. */
export const STOPPED = "The network side stopped: restart the app.";

const isRefused = (f: File) => f.state.kind === "refused";

export class AttachState {
  files = new Map<string, [ChatKey, File[]]>();
  seq = 0;
  /** New DMs that became real (`new:` key -> the real one). */
  promoted = new Map<string, ChatKey>();
  /** Chats refused for good (until they load again). */
  gone = new Set<string>();
  /** The choosers open: number -> the chat it was opened on. */
  choosers = new Map<number, ChatKey>();
  chooserSeq = 0;
  /** Outbox entries given back to a draft: entry id -> its chat. */
  redrafted = new Map<string, ChatKey>();

  /** The arrived files of every draft (handed over with the drafts: their content is on the server). */
  kept(): Map<string, [ChatKey, File[]]> {
    const out = new Map<string, [ChatKey, File[]]>();
    for (const [s, [key, l]] of this.files) {
      const ok = l.filter((f) => f.state.kind === "arrived");
      if (ok.length > 0) out.set(s, [key, ok]);
    }
    return out;
  }

  /** Every draft's files for a change of the connection: ones on their way as interrupted (Retry sends them again). */
  forChange(): Map<string, [ChatKey, File[]]> {
    const out = new Map<string, [ChatKey, File[]]>();
    for (const [s, [key, l]] of this.files) {
      const carried = l.map((f): File => {
        const st = f.state.kind;
        return st === "reading" || st === "sending"
          ? { ...f, state: { kind: "interrupted", why: "The connection changed; Retry sends it." } }
          : f;
      });
      if (carried.length > 0) out.set(s, [key, carried]);
    }
    return out;
  }

  /** Files from the earlier sign-in of the same account. */
  restore(d: Desk, given: Map<string, [ChatKey, File[]]>): void {
    for (const [s, [key, l]] of given) {
      const files = l.map((f) => {
        this.seq += 1;
        return { ...f, id: this.seq };
      });
      this.files.set(s, [key, files]);
      draftMoved(d, key);
    }
  }

  /** The desk is gone. */
  close(): void {
    this.choosers.clear();
  }
}

/** The open chat's draft files. */
export function files(d: Desk): File[] {
  const key = d.openKey();
  return key === undefined ? [] : (d.attach.files.get(k(key))?.[1] ?? []);
}

/** A chooser opened on chat `key`: its number. */
export function openChooser(d: Desk, key: ChatKey): number {
  d.attach.chooserSeq += 1;
  d.attach.choosers.set(d.attach.chooserSeq, key);
  return d.attach.chooserSeq;
}

/** Choose files for the open chat's draft: the choice goes to THAT draft whatever is open when it comes. */
export async function chooseFiles(d: Desk): Promise<void> {
  const key = d.openKey();
  if (key === undefined || d.shell.pickFile === undefined) return;
  const token = openChooser(d, key);
  let chosen: Picked | undefined;
  try {
    chosen = await d.shell.pickFile();
  } catch {
    chosen = undefined;
  }
  // Every outcome closes the chooser: files chosen, cancelled, or the prompt failed.
  if (chosen === undefined) d.attach.choosers.delete(token);
  else attachWith(d, key, token, [chosen]);
}

/** Where chat `key`'s draft is now: itself, or the real DM it became. */
export function resolved(d: Desk, key: ChatKey): ChatKey {
  let at = key;
  for (
    let real = d.attach.promoted.get(k(at));
    real !== undefined;
    real = d.attach.promoted.get(k(at))
  )
    at = real;
  return at;
}

/** Retire every chooser whose chat (as it is now) is `out`. */
export function retireChoosers(d: Desk, out: (key: ChatKey) => boolean): void {
  for (const [n, key] of [...d.attach.choosers])
    if (out(resolved(d, key))) d.attach.choosers.delete(n);
}

/** Chat `key` was refused for good: every chooser leading to it is retired. */
export function fenceChat(d: Desk, key: ChatKey): void {
  d.attach.gone.add(k(key));
  retireChoosers(d, (x) => sameKey(x, key));
}

/** Chat `key` loaded again: it is readable again. */
export const unfenceChat = (d: Desk, key: ChatKey) => d.attach.gone.delete(k(key));

/** Where the draft of chooser `token` (opened on `key`) is now; none when retired, or its project or chat is gone. */
function draftOf(d: Desk, key: ChatKey, token: number): ChatKey | undefined {
  const opened = d.attach.choosers.get(token);
  if (opened === undefined || !sameKey(opened, key)) return undefined;
  const at = resolved(d, key);
  const listed = d.projects.some(([id]) => id === at[0]);
  const open = !d.attach.gone.has(k(at)) && d.composers.has(k(at));
  return listed && open ? at : undefined;
}

/** Attach `picked` to the open chat's draft. */
export function attachPaths(d: Desk, picked: Picked[]): void {
  const key = d.openKey();
  if (key !== undefined) attachTo(d, key, picked);
}

/** Attach `paths` to chat `key`'s draft now (dropped if it is gone). */
export function attachTo(d: Desk, key: ChatKey, picked: Picked[]): void {
  attachWith(d, key, openChooser(d, key), picked);
}

/** Attach `picked` chosen with `token` to chat `key`'s draft (dropped if it is gone, or refused since). */
export function attachWith(d: Desk, key: ChatKey, token: number, picked: Picked[]): void {
  const found = draftOf(d, key, token);
  d.attach.choosers.delete(token);
  if (found === undefined) {
    d.status = "The chat the files were chosen for is gone; they were not attached.";
    d.notify();
    return;
  }
  const entry = d.attach.files.get(k(found)) ?? [found, []];
  d.attach.files.set(k(found), entry);
  for (const p of picked) {
    const live = entry[1].filter((f) => !isRefused(f));
    const why =
      refuse(live.length, p.size, DEFAULT_LIMITS) ??
      nameRefused(
        live.map((f) => f.name),
        p.name,
      );
    d.attach.seq += 1;
    const id = d.attach.seq;
    entry[1].push({
      id,
      path: p.path,
      name: p.name,
      size: p.size,
      state: why === undefined ? { kind: "reading" } : { kind: "refused", why },
    });
    if (why === undefined) startUpload(d, found, id, p.path, p.size);
  }
  draftMoved(d, found);
  d.notify();
}

function startUpload(d: Desk, key: ChatKey, file: number, path: string, size: number): void {
  if (!d.ask({ c: "upload", project: key[0], file, path, size }))
    setFile(d, file, { kind: "refused", why: STOPPED });
}

function setFile(d: Desk, file: number, state: File["state"]): void {
  for (const [, l] of d.attach.files.values()) {
    const f = l.find((x) => x.id === file);
    if (f !== undefined) f.state = state;
  }
}

/** What became of uploading `file` (one taken away: nothing; one refused here stays refused). */
export function onUpload(d: Desk, file: number, state: unknown): void {
  for (const [, l] of d.attach.files.values())
    if (l.some((f) => f.id === file && isRefused(f))) return;
  setFile(d, file, state as File["state"]);
}

/** Stop `file` and take it away from its draft. */
export function cancelFile(d: Desk, file: number): void {
  d.ask({ c: "cancel_upload", file });
  for (const [s, [key, l]] of d.attach.files) {
    const left = l.filter((f) => f.id !== file);
    if (left.length !== l.length) {
      d.attach.files.set(s, [key, left]);
      draftMoved(d, key);
    }
  }
  d.notify();
}

/** Try an interrupted `file` again. */
export function retryFile(d: Desk, file: number): void {
  for (const [key, l] of d.attach.files.values()) {
    const f = l.find((x) => x.id === file && x.state.kind === "interrupted");
    if (f !== undefined) {
      f.state = { kind: "reading" };
      startUpload(d, key, file, f.path, f.size);
    }
  }
  d.notify();
}

const CANT = "Take away the files that can't be sent first.";

/** Why chat `key`'s draft can't go yet, if so. */
export function filesWait(d: Desk, key: ChatKey): string | undefined {
  const l = d.attach.files.get(k(key))?.[1];
  if (l === undefined) return undefined;
  if (l.some(isRefused)) return CANT;
  // Checked together once more as the message goes.
  const names: string[] = [];
  for (const f of l) {
    if ((refuse(names.length, f.size, DEFAULT_LIMITS) ?? nameRefused(names, f.name)) !== undefined)
      return CANT;
    names.push(f.name);
  }
  return allArrived(l) ? undefined : "The message is sent only when every file has arrived.";
}

/** New DM `old` became `to`: its files and reply go with its draft; merged into a draft `to` had: a new draft. */
export function moveDraftParts(d: Desk, old: ChatKey, to: ChatKey, merged: boolean): void {
  d.attach.promoted.set(k(old), to);
  const moved = d.attach.files.get(k(old));
  if (moved !== undefined) {
    d.attach.files.delete(k(old));
    const into = d.attach.files.get(k(to)) ?? [to, []];
    into[1].push(...moved[1]);
    d.attach.files.set(k(to), into);
    // Two drafts, each fine alone, may not be fine together.
    recheckFiles(d, to);
  }
  const r = d.menu.replying.get(k(old));
  if (r !== undefined) {
    d.menu.replying.delete(k(old));
    if (!d.menu.replying.has(k(to))) d.menu.replying.set(k(to), [to, r[1]]);
  }
  const ctx = d.menu.replyCtx.get(k(old));
  d.menu.replyCtx.delete(k(old));
  if (merged) draftMoved(d, to);
  else if (ctx !== undefined) d.menu.replyCtx.set(k(to), ctx);
  else d.menu.replyCtx.delete(k(to));
}

/** Chat `key`'s arrived files as the send names them (none: nothing). */
export function addFiles(d: Desk, key: ChatKey, request: Record<string, unknown>): void {
  const l = d.attach.files.get(k(key))?.[1];
  const n = l === undefined ? undefined : named(l);
  if (n !== undefined && n.length > 0) request.attachments = n;
}

/** The hashes of the arrived files in `l`. */
export const keptShas = (l: readonly File[]) =>
  l.flatMap((f) => (f.state.kind === "arrived" ? [f.state.sha256] : []));

/** Check chat `key`'s files together again (after two drafts merged). */
function recheckFiles(d: Desk, key: ChatKey): void {
  const l = d.attach.files.get(k(key))?.[1];
  if (l === undefined) return;
  const names: string[] = [];
  for (const f of l) {
    if (isRefused(f)) continue;
    const why = refuse(names.length, f.size, DEFAULT_LIMITS) ?? nameRefused(names, f.name);
    if (why === undefined) names.push(f.name);
    else {
      if (f.state.kind === "reading" || f.state.kind === "sending")
        d.ask({ c: "cancel_upload", file: f.id });
      f.state = { kind: "refused", why };
    }
  }
}

/** Chat `key`'s draft was kept: its files are done. */
export const filesSent = (d: Desk, key: ChatKey) => d.attach.files.delete(k(key));

/** The projects now, or a chat no longer readable: their files go and their uploads stop. */
export function retainFiles(d: Desk, gone?: ChatKey): void {
  const ids = new Set(d.projects.map(([id]) => id));
  retireChoosers(d, (x) => !ids.has(x[0]));
  for (const [s, [key, l]] of [...d.attach.files])
    if (!ids.has(key[0]) || (gone !== undefined && sameKey(gone, key))) {
      d.attach.files.delete(s);
      for (const f of l) d.ask({ c: "cancel_upload", file: f.id });
      draftMoved(d, key);
    }
}
