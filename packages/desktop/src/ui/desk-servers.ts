/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Settings › Servers (crates/hitmeup-desktop src/desk_servers.rs): the
// server this desk is signed in to and the CA file it trusts besides the
// system's. "Use this CA file" asks the root (`d.onUseCa`) to check the
// file, save it with the sign-in and start the desk again with it (no new
// sign-in: the same device, its drafts handed over); a file that can't be
// used is said here.

import type { Desk } from "./desk.ts";
import { h } from "./dom.ts";

export class ServersState {
  /**
   * The CA file field, made when Servers is shown and kept across drawings
   * (as Rust keeps its input entity): a redraw never loses what is typed.
   */
  input: HTMLInputElement | undefined;
  /** Why the last file could not be used. */
  note: string | undefined;
  /** A file saved for the next start but not in use now: said again whenever Servers is shown. */
  kept: string | undefined;
  /**
   * A file is on its way to the root (checked, saved, the desk swapped):
   * no other is asked meanwhile, so the file saved and the one in use never
   * disagree. A refusal ends it; a success replaces this desk.
   */
  using = false;
}

/** Open Settings › Servers: the field shows the CA file trusted now. */
export function showServers(d: Desk): void {
  const s = d.boards.servers;
  // A file on its way to the root: shown as asked, the same field.
  if (s.using && s.input !== undefined) {
    d.pane = { pane: "servers" };
    d.notify();
    return;
  }
  s.input = h(d.doc, "input", {
    class: "field",
    test: "ca-path",
    placeholder: "/path/to/ca.pem (empty: the system's only)",
  });
  s.input.value = d.ca ?? "";
  // What is saved differs from what runs until the app restarts: always said.
  s.note = s.kept;
  d.pane = { pane: "servers" };
  d.notify();
}

/** The field's file, asked to be used (empty: the system's only). */
export function useCa(d: Desk): void {
  const s = d.boards.servers;
  if (s.using) return;
  const typed = (s.input?.value ?? "").trim();
  // A file kept for the next start stays said while another is tried.
  s.note = s.kept;
  s.using = true;
  // The file asked is the one shown until the root answers.
  if (s.input !== undefined) s.input.readOnly = true;
  // The root may answer by failing (a throw, a rejected promise): said as a refusal, so the button works again.
  const fail = (e: unknown) => caRefused(d, e instanceof Error ? e.message : String(e));
  try {
    const r: unknown = d.onUseCa(typed === "" ? undefined : typed);
    if (r instanceof Promise) r.catch(fail);
  } catch (e) {
    fail(e);
  }
  d.notify();
}

/**
 * The root could not use the file: why. `kept`: it is saved for the next
 * start all the same (the desk to use it now could not start), as `saved`
 * (the CA file, or none: the system's roots only); said with every later
 * note until a file is put in use.
 */
export function caRefused(
  d: Desk,
  why: string,
  kept: { saved: string | undefined } | undefined = undefined,
): void {
  const s = d.boards.servers;
  s.using = false;
  if (s.input !== undefined) s.input.readOnly = false;
  if (kept !== undefined) {
    const what = kept.saved === undefined ? "No CA file (the system's roots only)" : kept.saved;
    s.kept = `${what} is saved for the next start, but not in use yet: ${why}. Restart hitmeup to use it.`;
    s.note = s.kept;
  } else s.note = s.kept === undefined ? `Not used: ${why}` : `Not used: ${why}. ${s.kept}`;
  d.notify();
}
