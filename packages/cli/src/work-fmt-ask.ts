/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The cross-project ask as text (no Rust reference): the Ticket's ask with the
// state of B's Request and its outcome, the origin of a Request that came in
// by an ask, and a thread. Every string from the server is made safe first.

import { at, type Json, list, maybeStr, shown } from "./json.ts";
import { line } from "./msgfmt.ts";

const OUTCOME: Record<string, string> = {
  done: "done",
  cancelled: "cancelled",
  answered: "answered",
  withdrawn: "withdrawn",
  link_revoked: "link revoked",
};

/** The ask of a Ticket view (`ask`), for its page; empty when it asked none. */
export function askText(ask: unknown): string {
  if (ask === null || ask === undefined) return "";
  const project = line(maybeStr(ask, "project") ?? "?", 120);
  const target = maybeStr(ask, "waits_for");
  const who = target === undefined ? project : line(target, 160);
  const state = maybeStr(ask, "state");
  const outcome = maybeStr(ask, "outcome");
  let out: string;
  if (outcome === undefined) {
    const known = state === undefined ? ", its Request is not known yet" : ` (${line(state, 40)})`;
    out = `Ask: waits for ${who}${known}\n`;
  } else {
    out = `Ask: ${who} ended: ${OUTCOME[outcome] ?? line(outcome, 40)}\n`;
  }
  for (const c of list(ask, "commits")) {
    out += `  landed ${line(maybeStr(c, "sha") ?? "?", 64)}  ${line(maybeStr(c, "title") ?? "?", 200)}\n`;
  }
  const note = maybeStr(ask, "note");
  if (note !== undefined) out += `  last note: ${line(note, 500)}\n`;
  const answer = maybeStr(ask, "answer");
  if (answer !== undefined) out += `  answer: ${line(answer, 4000)}\n`;
  return out;
}

/** Where a Request came from (`origin`); empty for an ordinary Request. */
export function originText(origin: unknown): string {
  if (origin === null || origin === undefined) return "";
  const t = at(origin, "ticket");
  const project = line(maybeStr(origin, "project") ?? "?", 120);
  const name = line(maybeStr(t, "name") ?? "?", 120);
  const title = line(maybeStr(t, "title") ?? "?", 200);
  const by = line(maybeStr(origin, "asked_by") ?? "?", 120);
  let out = `From project ${project}: Ticket ${name} "${title}", asked by ${by}\n`;
  if (at(origin, "answer_lost") === true) {
    out += "  its answer has nowhere to go: the link is revoked\n";
  }
  return out;
}

/**
 * A conversation that stopped at the round limit (`stop` of a waiting item): the
 * rounds, the thread, what each side proposes and what is to decide.
 */
export function stopText(stop: unknown): string {
  if (stop === null || stop === undefined) return "";
  const rounds = `${shown(at(stop, "rounds"))} of ${shown(at(stop, "rounds_max"))} rounds`;
  let out = `  Stopped after ${rounds}: no plan and no agreement.\n`;
  for (const l of threadText(list(stop, "thread")).split("\n")) {
    if (l !== "") out += `    ${l}\n`;
  }
  for (const side of ["asking", "asked"]) {
    const p = at(at(stop, "positions"), side);
    out += `  ${line(maybeStr(p, "project") ?? "?", 120)} proposes: ${line(maybeStr(p, "text") ?? "", 1000)}\n`;
  }
  const decide = list(stop, "decide");
  out +=
    decide.length > 0
      ? "  To decide: accept the answer of the asked project, or order it to do the work.\n"
      : "  To decide: the asking project accepts the answer or orders the work.\n";
  return out;
}

/** A thread under a heading, indented, for a Ticket or Request page. */
export const threadBlock = (heading: string, messages: readonly Json[]): string =>
  `${heading}:\n${threadText(messages)
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => `  ${l}\n`)
    .join("")}`;

/** A thread, one message to a line in thread order; a message B has not numbered yet is pending. */
export function threadText(messages: readonly Json[]): string {
  if (messages.length === 0) return "No messages yet.\n";
  return messages
    .map((m) => {
      const a = at(m, "author");
      const pos = at(m, "pos");
      const n = typeof pos === "number" ? `#${shown(pos)}` : "pending";
      const who = `${line(maybeStr(a, "name") ?? "?", 120)} (${line(maybeStr(a, "project") ?? "?", 120)})`;
      return `${n}  ${who}: ${line(maybeStr(m, "body") ?? "", 4000)}\n`;
    })
    .join("");
}
