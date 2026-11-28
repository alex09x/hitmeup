/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A request's results on the desk (crates/hitmeup-desktop src/desk_results.rs,
// the Interactions board): offered by the menu of a digest, or of a question an
// answer in the open chat names; read a page at a time, each page its own
// generation. The card keeps ids only: its heading is read from the chat as
// checked now; it is shown only while this connection checked its chat; its
// pages are read again from the first whenever the chat is loaded again or the
// projects are found again; a chat no longer readable or a project left drops
// it. A collection that closed between two pages is read again from the first.

import { replyLine } from "@hitmeup/desktop-core/src/message-menu.ts";
import {
  collectionOf as coreCollectionOf,
  type Results,
  results,
} from "@hitmeup/desktop-core/src/results.ts";
import type { ChatKey } from "@hitmeup/desktop-core/src/view.ts";
import { NOT_YOURS } from "../net/menu.ts";
import type { Res } from "../protocol.ts";
import { type Desk, sameKey } from "./desk.ts";
import { STOPPED } from "./desk-attach.ts";

/** The results shown from a menu. */
export type ResultsView = {
  key: ChatKey;
  /** The collection's key, and the message the menu was opened on. */
  collection: string;
  message: string;
  asked: number;
  pending: boolean;
  /** The cursor of the read on its way, and the messages edited or deleted since it was asked. */
  after?: string;
  since: string[];
  /** A shown message changed while a read was on its way: its answer is dropped and the first page read once. */
  restart: boolean;
  /** The pages read, in order. */
  pages: unknown[];
  /** Why the newest read failed. */
  unread?: string;
};

/** The collection message `id` of the open chat opens, if any. */
export function collectionOf(d: Desk, id: string): string | undefined {
  if (d.pane.pane !== "chat") return undefined;
  const chat = d.live.chat(d.pane.row.key);
  const m = chat?.find((x) => x.id === id);
  return m === undefined || chat === undefined ? undefined : coreCollectionOf(m, chat);
}

function ask(d: Desk, after: string | undefined): void {
  const v = d.results;
  if (v === undefined) return;
  const g = d.generation();
  v.asked = g;
  v.pending = true;
  v.since = [];
  v.restart = false;
  if (after === undefined) delete v.after;
  else v.after = after;
  const c = { c: "results" as const, project: v.key[0], key: v.collection, generation: g };
  if (!d.ask(after === undefined ? c : { ...c, after })) {
    v.pending = false;
    v.unread = STOPPED;
  }
}

/** Read the results again from the first page (nothing older stays beside the new). */
function reread(d: Desk): void {
  if (d.results !== undefined) {
    d.results.pages = [];
    delete d.results.unread;
  }
  ask(d, undefined);
}

/** Show the results of `collection`, from message `message` of `key`. */
export function showResults(d: Desk, key: ChatKey, collection: string, message: string): void {
  d.results = {
    key,
    collection,
    message,
    asked: 0,
    pending: false,
    since: [],
    restart: false,
    pages: [],
  };
  ask(d, undefined);
}

/** The next page (once the shown pages say there is one). */
export function moreResults(d: Desk): void {
  const next = resultsCard(d)?.next;
  if (next !== undefined && next !== null && d.results?.pending === false) ask(d, next);
  d.notify();
}

const pageIds = (p: unknown): string[] => {
  const rows = (p as { respondents?: unknown } | null)?.respondents;
  return (Array.isArray(rows) ? rows : []).flatMap((r) => {
    const id = (r as { answer?: { id?: unknown } } | null)?.answer?.id;
    return typeof id === "string" ? [id] : [];
  });
};

/** A page came: taken if it is the newest asked. A page of another state than the pages shown starts over. */
export function onResults(d: Desk, generation: number, r: Res<unknown>): void {
  const v = d.results;
  if (v === undefined || v.asked !== generation) return;
  v.pending = false;
  if (v.restart) {
    reread(d);
    return;
  }
  if (r.ok) {
    const closed = (p: unknown) => (p as { closed_at?: unknown } | null)?.closed_at ?? null;
    if (v.pages.length > 0 && closed(v.pages[0]) !== closed(r.value)) {
      reread(d);
      return;
    }
    // Read before a change of a message it names: the same page again, the pages shown kept.
    if (pageIds(r.value).some((id) => v.since.includes(id))) {
      ask(d, v.after);
      return;
    }
    v.pages.push(r.value);
    delete v.unread;
  } else {
    // A definite refusal: nothing read before stays; a passing failure keeps the pages.
    const definite =
      r.why === NOT_YOURS ||
      r.why.startsWith("address.not_found") ||
      r.why.startsWith("message.deleted");
    if (definite) v.pages = [];
    v.unread = r.why;
  }
}

/** Message `id` of `project` was edited or deleted: one the card shows is read again at once; another, noted. */
export function resultsChanged(d: Desk, project: string, id: string): void {
  const v = d.results;
  if (v === undefined || v.key[0] !== project) return;
  const onPages = v.pages.flatMap(pageIds).includes(id);
  if (v.message === id || v.collection === id || onPages) {
    // Nothing old stays shown; a read already on its way is not doubled.
    if (v.pending) {
      v.pages = [];
      delete v.unread;
      v.restart = true;
      return;
    }
    reread(d);
    return;
  }
  if (v.pending && !v.since.includes(id)) v.since.push(id);
}

/** Chat `key` was loaded again: its results are read again. */
export function resultsChatLoaded(d: Desk, key: ChatKey): void {
  if (d.results !== undefined && sameKey(d.results.key, key)) reread(d);
}

/** The projects were found again, or a chat can no longer be read. */
export function retainResults(d: Desk, gone?: ChatKey): void {
  const v = d.results;
  if (v === undefined) return;
  const listed = d.projects.some(([id]) => id === v.key[0]);
  if (!listed || (gone !== undefined && sameKey(gone, v.key))) d.results = undefined;
  else if (gone === undefined) reread(d);
}

/** The results shown: of the open chat, while this connection checked it. */
export function resultsView(d: Desk): ResultsView | undefined {
  const v = d.results;
  const open = d.openKey();
  if (v === undefined || open === undefined) return undefined;
  return d.live.chat(v.key) !== undefined && sameKey(open, v.key) ? v : undefined;
}

/** The heading's question, read from the chat as checked now. */
export function resultsHeading(d: Desk): string | undefined {
  const v = resultsView(d);
  if (v === undefined) return undefined;
  const m = d.rows().find((r) => r.id === v.message);
  return m === undefined ? "a request not shown now" : replyLine(m);
}

/** The card's text, from the pages read. */
export function resultsCard(d: Desk): Results | undefined {
  const v = resultsView(d);
  return v === undefined ? undefined : results(v.pages, d.offsetMin);
}

export function closeResults(d: Desk): void {
  d.results = undefined;
  d.notify();
}
