/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
// The read-only parts of the project Rules page: the named entry keys, each of
// which opens, and the list of revisions.
import {el} from "./worker-ui.mjs";
import {journalTime} from "./ui.mjs";

export interface RulesRevision {revision: number; author: string; at: string; text: string; keys: string[]}

/// The keys of a text field: separated by commas or white space, none empty.
export function parseKeys(text: string): string[] {
  return text.split(/[\s,]+/).filter(Boolean);
}

/// The named keys; each opens to say where the entry is read. The server
/// never holds the fetched text, so the page only says when it is fetched.
export function keyList(keys: string[]): HTMLElement {
  const root = el("div", "stack");
  root.dataset.key = "rules-keys";
  if (!keys.length) { root.append(el("p", "note", "No entry keys are named.")); return root; }
  for (const key of keys) {
    const item = el("details", "panel", el("summary", "mono", key),
      el("p", "note", "The knowledge-base entry is read on the machine by its configured rules source."),
      el("p", "note", "The machine fetches it fresh before each Run; the server does not keep the text."));
    item.dataset.key = "rules-key:" + key;
    root.append(item);
  }
  return root;
}

/// The revisions, newest first: who saved each, when, and what it said.
export function revisionList(revisions: RulesRevision[], current: number): HTMLElement {
  const root = el("div", "stack");
  root.dataset.key = "rules-revisions";
  if (!revisions.length) { root.append(el("p", "note", "No revisions yet.")); return root; }
  for (const r of revisions) {
    const keys = r.keys.length ? "Keys: " + r.keys.join(", ") : "No keys.";
    const item = el("details", "", el("summary", "", "Revision " + r.revision + (r.revision === current ? " (current)" : "") + " · " + r.author + " · ",
      journalTime(r.at)), el("pre", "work-text", r.text || "(no text)"), el("p", "note", keys));
    item.dataset.key = "rules-revision:" + r.revision;
    root.append(item);
  }
  return root;
}
