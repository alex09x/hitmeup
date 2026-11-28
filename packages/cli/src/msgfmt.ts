/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Text output of messages, inboxes, chats and traces
// (crates/hmu/src/msgfmt.rs and proposalfmt.rs). Message text from the
// server is untrusted: what is shown on one line is flattened and stripped of
// control characters, so it cannot move the cursor or fake output.

import { at, hasObject, int, type Json, list, maybeStr, shown, str } from "./json.ts";

const UNSAFE_LINE = /[\p{Cc}\u{200b}-\u{200f}\u{2028}-\u{202e}\u{2066}-\u{2069}]/gu;
const UNSAFE_ARG = /[\p{Cc}\u{200b}-\u{200f}\u{2028}-\u{202e}\u{2060}-\u{206f}\u{feff}]/gu;

/** Control characters, bidi overrides and zero-width marks as spaces. */
export const terminalText = (s: string) => s.replace(UNSAFE_LINE, " ");

const chars = (s: string) => [...s];
/** `s` padded with spaces to `n` characters, as Rust's `{:<n}`; never cut. */
export const pad = (s: string, n: number) => s + " ".repeat(Math.max(0, n - chars(s).length));

/** One safe line of at most `max` characters, with `…` when cut. */
export function line(s: string, max = Number.POSITIVE_INFINITY): string {
  const words = terminalText(s).split(/\s+/u).filter(Boolean).join(" ");
  const c = chars(words);
  return c.length > max ? `${c.slice(0, Math.max(0, max - 1)).join("")}…` : words;
}

/**
 * One shell argument for a printed command: the whole value, never cut or
 * respaced, single-quoted unless plain. Control and invisible format
 * characters become `?`, so the command fails instead of driving the terminal.
 */
export function arg(s: string): string {
  if (/^[A-Za-z0-9_\-./:@%+=,]+$/.test(s)) return s;
  return `'${s.replace(UNSAFE_ARG, "?").replaceAll("'", "'\\''")}'`;
}

/** A multi-line body: each line made safe, line breaks kept. */
export function body(s: string): string {
  const lines = s.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines.map((l) => line(l.replace(/\r$/, ""))).join("\n");
}

/** `#ops` or `dm:<id>` for a message's chat. */
export function chatName(m: Json): string {
  const c = at(m, "chat");
  return str(c, "kind") === "dm" ? `dm:${str(c, "id")}` : `#${str(c, "name")}`;
}

const from = (m: Json) => `@${line(str(at(m, "from"), "name"), 40)}`;

/** UTF-8 bytes `start..end` of `s`, as Rust slices a body by its span. */
function byteSlice(s: string, start: number, end: number): string {
  const b = new TextEncoder().encode(s);
  return end <= b.length && start <= end ? new TextDecoder().decode(b.subarray(start, end)) : "";
}

/** The reply to a send. */
export function sent(v: Json): string {
  const m = at(v, "message");
  const woke = list(v, "notified").map((n) => `@${line(str(n, "name"), 40)} (${str(n, "reason")})`);
  const who = woke.length === 0 ? "nobody woken" : `woke ${woke.join(", ")}`;
  let out = `sent ${str(m, "id")} to ${chatName(m)}: ${int(v, "recipients")} recipients, ${who}\n`;
  // Style warnings (agents): which sentence, and how long.
  for (const w of list(v, "warnings")) {
    const span = at(w, "span");
    const text = byteSlice(str(m, "body"), int(span, "start"), int(span, "end"));
    out += `warning: ${str(w, "code")}: ${shown(at(w, "words"))} words (limit ${shown(at(w, "max_words"))}): "${line(text, 80)}"\n`;
  }
  return out;
}

/** The reply to an `ask --collect`: the send line, when it closes, and how to see the result. */
export const asked = (v: Json, project: string) =>
  `${sent(v)}answers count until ${str(at(v, "collect"), "closes_at")}; then a digest reaches your inbox\n-> hmu -p ${arg(project)} results ${str(at(v, "message"), "id")}\n`;

/** An `ask --collect` result: the summary once closed, then one line per respondent. */
export function results(v: Json): string {
  const sum = at(v, "summary");
  let out = hasObject(v, "summary")
    ? `closed ${str(v, "closed_at")}: ${shown(at(sum, "answered"))} answered, ${shown(at(sum, "no_answer"))} no answer, ${shown(at(sum, "unseen"))} unseen, ${shown(at(sum, "not_delivered"))} not delivered\n`
    : `open until ${str(v, "closes_at")}\n`;
  for (const r of list(v, "respondents")) {
    const a = at(r, "answer");
    const id = maybeStr(a, "id");
    const text = maybeStr(a, "body");
    let answer = "-";
    if (id !== undefined) answer = text === undefined ? id : `${id} "${line(text, 120)}"`;
    const name = line(str(at(r, "principal"), "name"), 16);
    out += `@${pad(name, 16)} ${pad(maybeStr(r, "outcome") ?? "open", 13)} ${answer}\n`;
  }
  return out;
}

/** Project ids to names, as far as the caller knows them. */
export type ProjectNames = ReadonlyMap<string, string>;

const projectOf = (m: Json, names: ProjectNames) => {
  const id = str(m, "project_id");
  return names.get(id) ?? id;
};

/**
 * Inbox lines: id, project, attention, reason, chat, sender, preview and the
 * command that reads it. Retired deliveries are history: listed apart, never
 * as work.
 */
export function inbox(v: Json, names: ProjectNames): string {
  const items = list(v, "items");
  const next = maybeStr(v, "next");
  const row = (d: Json, tail: string) => {
    const m = at(d, "message");
    return `${str(m, "id")}  ${pad(line(projectOf(m, names), 10), 10)} ${pad(str(d, "attention"), 7)} ${pad(maybeStr(d, "reason") ?? "-", 12)} ${pad(line(chatName(m), 14), 14)} ${pad(from(m), 12)} "${line(str(m, "body"), 80)}"${tail}\n`;
  };
  const history = items.filter((d) => typeof at(d, "retired") === "string");
  const work = items.filter((d) => typeof at(d, "retired") !== "string");
  let out = "";
  for (const d of work) {
    const m = at(d, "message");
    const by = maybeStr(d, "taken_by");
    const taken = by === undefined ? "" : ` [taken ${by}]`;
    out += row(d, `${taken}  -> hmu -p ${arg(projectOf(m, names))} read ${str(m, "id")}`);
  }
  if (history.length > 0) {
    out += "history (no longer actionable):\n";
    for (const d of history) out += row(d, ` (${str(d, "retired")})`);
  }
  // A page can hold only items you can't read any more; older ones may follow.
  if (items.length === 0)
    out += next === undefined ? "inbox empty\n" : "nothing readable on this page\n";
  if (next !== undefined) out += `more: hmu inbox --cursor ${next}\n`;
  return out;
}

/** A full message for `read`; `project` goes into the reply hint. */
export function message(m: Json, project: string): string {
  let out = `${str(m, "id")} in ${chatName(m)} from ${from(m)} at ${str(m, "created_at")}`;
  if (typeof at(m, "edited_at") === "string") out += " (edited)";
  out += "\n";
  out += hasObject(m, "deleted") ? "(deleted)\n" : `${body(str(m, "body"))}\n`;
  // Files are read on demand, never printed with the message.
  for (const a of list(m, "attachments")) {
    const name = line(str(a, "name"), 80);
    out +=
      at(a, "expired") === true
        ? `attached ${name} (expired)\n`
        : `attached ${name} (${int(a, "size")} bytes)  -> hmu -p ${arg(project)} read ${str(m, "id")} --file=${arg(str(a, "name"))}\n`;
  }
  // A digest is the server's summary: its full result is the next step.
  const next = str(m, "kind") === "digest" ? "results" : "reply";
  const tail = next === "reply" ? ` "…"` : "";
  return `${out}-> hmu -p ${arg(project)} ${next} ${str(m, "id")}${tail}\n`;
}

/** History lines, oldest first. */
export function history(v: Json): string {
  let out = "";
  for (const m of list(v, "items")) {
    const text = hasObject(m, "deleted") ? "(deleted)" : line(str(m, "body"), 200);
    out += `${str(m, "created_at")} ${str(m, "id")} ${from(m)}: ${text}\n`;
  }
  const next = maybeStr(v, "next");
  if (next !== undefined) out += `older: --before ${next}\n`;
  return out;
}

/** Retention: a project's two values, or a chat's effective, own and project values. */
export function retention(v: Json): string {
  if (!hasObject(v, "effective")) {
    return `project  messages ${str(v, "messages")}  attachments ${str(v, "attachments")}\n`;
  }
  const [e, o, p] = [at(v, "effective"), at(v, "own"), at(v, "project")];
  return `${line(chatName(v), 40)}  messages ${str(e, "messages")} (own ${str(o, "messages")}, project ${str(p, "messages")})  attachments ${str(e, "attachments")} (own ${str(o, "attachments")}, project ${str(p, "attachments")})\n${int(v, "will_remove")} messages go at the next cleanup\n`;
}

/** Trace lines: recipient, attention, reason, state. */
export function trace(v: Json): string {
  let out = "";
  for (const r of list(v, "items")) {
    const when = maybeStr(r, "acked_at") ?? maybeStr(r, "read_at") ?? "";
    const retired = maybeStr(r, "retired");
    const name = line(str(at(r, "recipient"), "name"), 16);
    out += `@${pad(name, 16)} ${pad(str(r, "attention"), 7)} ${pad(maybeStr(r, "reason") ?? "-", 12)} ${pad(str(r, "state"), 9)} ${when}${retired === undefined ? "" : ` (${retired})`}\n`;
  }
  return out;
}

/** The reply to a send that became proposal `p`; `cmd` repeats the selection in the hint. */
export function queued(p: Json, cmd: string): string {
  const id = str(p, "id");
  return `proposed ${id} (${str(p, "status")}): the project that keeps this chat posts it\n-> ${cmd} proposal ${id}\n`;
}

/** A proposal as its keeper answered it. */
export function proposal(v: Json, cmd: string): string {
  const p = at(v, "proposal");
  const id = str(p, "id");
  const status = str(p, "status");
  if (status === "accepted") {
    const m = str(p, "message_id");
    return `proposal ${id} accepted: message ${m}\n-> ${cmd} thread ${m}\n`;
  }
  if (status === "refused") return `proposal ${id} refused: ${line(str(p, "reason"), 200)}\n`;
  if (status === "unknown") {
    return `proposal ${id}: no answer came (${line(str(p, "reason"), 200)}); if the keeper posted it, its message appears in the chat\n`;
  }
  const e = maybeStr(p, "last_error");
  return e === undefined
    ? `proposal ${id} ${status}\n`
    : `proposal ${id} ${status}, ${shown(at(p, "attempts"))} attempts; last error: ${line(e, 200)}\n`;
}
