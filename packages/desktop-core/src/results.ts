/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A request's results (crates/hitmeup-desktop-core/src/results.rs):
// `GET …/collections/{id}` as the card says it: the counts once closed, one
// line per respondent (its outcome, its answer where the viewer may read
// it), and what the numbers mean. Which messages offer it: a digest, and a
// question that a loaded answer names.

// The one file, not the package: the window bundles this (view.ts).
import { oneLine } from "@hitmeup/proto/src/preview.ts";
import { at, type Json, s } from "./live-rows.ts";
import { clock } from "./present.ts";

/** The card: the counts once closed, one line per respondent, what the outcomes mean, the next page's cursor. */
export interface Results {
  summary: string | null;
  rows: string[];
  footer: string;
  next: string | null;
}

const OUTCOMES: Record<string, string> = {
  answered: "answered",
  no_answer: "no answer",
  unseen: "unseen",
  not_delivered: "not delivered",
};

function outcome(o: unknown): string {
  if (typeof o !== "string") return "no answer yet";
  return Object.hasOwn(OUTCOMES, o) ? (OUTCOMES[o] as string) : o;
}

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

/** One respondent's line. */
function row(r: unknown, offsetMin: number): string {
  const who = str(at(at(r, "principal"), "name")) ?? "someone";
  const a = at(r, "answer");
  const id = str(at(a, "id"));
  // While open, no outcome is frozen yet: an answer that came is "answered".
  const said = at(r, "outcome");
  let o = outcome(said);
  if (typeof said !== "string" && id !== undefined) o = "answered";
  const t = str(at(a, "at"));
  const when = t === undefined ? "" : ` ${clock(t, offsetMin)}`;
  const body = str(at(a, "body"));
  if (body !== undefined)
    return `${who} — ${o}${when}: "${[...oneLine(body)].slice(0, 80).join("")}"`;
  if (id !== undefined) return `${who} — ${o} (you can't read the answer)`;
  return `${who} — ${o}`;
}

/** `pages` of one collection (in order), for a viewer `offsetMin` minutes east of UTC. */
export function results(pages: readonly unknown[], offsetMin: number): Results | undefined {
  const first = pages[0];
  const last = pages.at(-1);
  if (first === undefined || last === undefined) return undefined;
  const sum = at(first, "summary");
  let summary: string | null = null;
  if (sum !== null && typeof sum === "object" && !Array.isArray(sum)) {
    const n = (k: string) => (Number.isSafeInteger((sum as Json)[k]) ? (sum as Json)[k] : 0);
    summary = `${n("answered")} answered · ${n("no_answer")} no answer · ${n("unseen")} unseen · ${n("not_delivered")} not delivered`;
  }
  const rows = pages.flatMap((p) => {
    const rs = at(p, "respondents");
    return (Array.isArray(rs) ? rs : []).map((r) => row(r, offsetMin));
  });
  const when = (k: string) => {
    const t = str(at(first, k));
    return t === undefined ? undefined : clock(t, offsetMin);
  };
  const closed = when("closed_at");
  const state =
    closed === undefined
      ? `Open until ${when("closes_at") ?? ""}; outcomes may still change.`
      : `Closed ${closed}; each outcome is the one frozen at close.`;
  const next = str(at(last, "next")) ?? null;
  const footer =
    next === null
      ? `${state} Showing all ${rows.length}.`
      : `${state} Showing ${rows.length}; more on the next page.`;
  return { summary, rows, footer, next };
}

/**
 * The collection message `m` (a view) opens, given the messages loaded with
 * it (`chat`): a digest by its own id; a question that an answer in `chat`
 * names, by the question's id.
 */
export function collectionOf(m: Json, chat: readonly Json[]): string | undefined {
  const id = s(m.id);
  if (m.kind === "digest") return id;
  const answered = chat.some(
    (a) => a.reply_to === id && typeof at(a.answer, "collection") === "string",
  );
  return answered ? id : undefined;
}
