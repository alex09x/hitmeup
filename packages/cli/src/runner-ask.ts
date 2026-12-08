/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The part of a hand-off about an ask between projects (no Rust reference):
// where the Request came from, or how the Ticket's ask ended, and the whole
// thread. All of it is data from people (and the other project).

import { at, list } from "./json.ts";
import { line } from "./msgfmt.ts";

const text = (v: unknown, k: string) => {
  const x = at(v, k);
  return typeof x === "string" ? x.trim() : "";
};

/** The thread of an ask as numbered lines, in order. */
function thread(ask: unknown): string {
  const msgs = list(ask, "thread");
  if (msgs.length === 0) return "The thread has no messages.\n";
  const lines = msgs.map((m, i) => {
    const n = at(m, "position");
    const who = `${text(m, "author")} (${text(m, "author_project")})`;
    return `${typeof n === "number" ? n : i + 1}. ${who}: ${text(m, "text")}`;
  });
  return `The thread between the two projects, in order:\n${lines.join("\n")}\n`;
}

/** The section of the ask in hand-off `h`; empty when the hand-off has none. */
export function askPrompt(h: unknown): string {
  return [at(h, "ask"), at(h, "ask_out")]
    .map((a) => list(a, "earlier").map(askSection).join("") + askSection(a))
    .join("");
}

function askSection(ask: unknown): string {
  if (ask === null || typeof ask !== "object" || Array.isArray(ask)) return "";
  if (at(ask, "direction") === "in") {
    const o = at(ask, "origin");
    return (
      `\n# This Request was asked for by another project\n<<<\n` +
      `Project: ${line(text(o, "project"), 100)}\n` +
      `Its Ticket: ${line(text(o, "ticket"), 40)}: ${line(text(o, "title"), 200)}\n` +
      `Asked by: ${line(text(o, "asked_by"), 100)}\n` +
      `${thread(ask)}>>>\n`
    );
  }
  const outcome = text(ask, "outcome");
  let out = `\n# This Ticket asked another project, and the ask ended (${line(outcome, 40)})\n<<<\n`;
  const request = text(ask, "request");
  if (request !== "") out += `The Request there: ${line(request, 40)}\n`;
  const commits = list(ask, "commits").map(
    (c) => `- ${line(text(c, "title"), 200)} (${text(c, "sha")})`,
  );
  if (commits.length > 0) out += `Landed commits:\n${commits.join("\n")}\n`;
  const note = text(ask, "note");
  if (note !== "") out += `Last note: ${note}\n`;
  const answer = text(ask, "answer");
  if (answer !== "")
    out += `The answer of the other project's planner (no work was done):\n${answer}\n`;
  return `${out}${thread(ask)}>>>\n`;
}
