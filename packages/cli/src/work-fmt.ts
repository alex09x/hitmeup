/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The board as text (crates/hmu/src/work_fmt.rs). Every string from the
// server is made safe for a terminal first.

import { work } from "@hitmeup/proto";
import { at, type Json, list, maybeStr, shown, str } from "./json.ts";
import { line, pad, terminalText } from "./msgfmt.ts";
import { askText, originText, stopText, threadBlock } from "./work-fmt-ask.ts";
import { blockerMark, blockerText } from "./work-fmt-blocker.ts";
import { checks, conflicts, refusal } from "./work-fmt-checks.ts";
import { activity, delegationMarks, questions, route, shapeText } from "./work-fmt-parts.ts";
import { usageLine } from "./work-fmt-usage.ts";

const s = (v: Json, k: string) => line(str(v, k), 200);

/** `ready` as `Ready`. */
export const cap = (state: string) => state.charAt(0).toUpperCase() + state.slice(1);

/** A text of several lines, each made safe and indented. */
function block(text: string): string {
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines.map((l) => `  ${line(l.replace(/\r$/, ""), 400)}\n`).join("");
}

const QUEUE: Record<string, string> = {
  waiting: "waiting its turn",
  checking: "being checked",
  landing: "landing",
  unknown: "landing, result unknown",
  unknown_person: "landing, result unknown",
  refused_person: "landing refused three times, waits for a person",
  base_red: "paused, the base branch is red",
  base_rerun: "paused, the failed jobs of the base head are being rerun",
  no_device: "no Queue device for this repository",
  no_group_device: "no Queue device may act in this group",
  no_profile: "no Queue device allows the pinned check profile",
  binding_changed: "the repository binding changed",
  withdrawn: "taken out of the Queue",
};

/** What a Ticket waits for or is held by, in brackets; empty when nothing. */
function marks(t: Json): string {
  const out: string[] = [];
  delegationMarks(t, out);
  const open = list(t, "blocked_by")
    .filter((b) => str(b, "state") !== "done")
    .map((b) => s(b, "name"));
  if (open.length > 0) out.push(`waits for ${open.join(", ")}`);
  // Tickets it waits for that this reader may not see: counted, with no word on their state.
  const hidden = at(t, "blocked_by_hidden");
  if (typeof hidden === "number" && hidden > 0)
    out.push(`also depends on ${hidden} not shown to you`);
  const waits = maybeStr(t, "waits");
  if (waits === "person") out.push("waits for a person");
  else if (waits === "lead") out.push("waits for the lead");
  else if (waits === "no_runner") out.push("no Runner may take it");
  else if (waits !== undefined) out.push(`waits: ${line(waits, 40)}`);
  if (at(t, "no_profile") === true) out.push("waits: no check profile");
  const holder = maybeStr(t, "holder");
  if (holder !== undefined) out.push(`held by @${line(holder, 64)}`);
  const q = maybeStr(t, "queue");
  const blocked = blockerMark(at(t, "queue_blocker"));
  if (blocked !== undefined) out.push(blocked);
  else if (q !== undefined && Object.hasOwn(QUEUE, q)) out.push(QUEUE[q] as string);
  if (str(t, "purpose") === "fix" && ["ready", "running"].includes(str(t, "state"))) {
    const round = at(t, "fix_round");
    out.push(typeof round === "number" && round > 0 ? `fix round ${round}` : "fix");
  }
  return out.length === 0 ? "" : `  (${out.join("; ")})`;
}

const ticketLine = (t: Json) => {
  const fix = at(t, "no_profile") === true ? maybeStr(t, "no_profile_do") : undefined;
  const cmd = fix === undefined ? "" : `    ${line(fix, 200)}\n`;
  return `  ${pad(s(t, "name"), 10)} ${pad(cap(s(t, "state")), 9)} ${s(t, "title")}${marks(t)}\n${cmd}`;
};

/** The journal entries of plan approval, said in words; the note says who and why. */
const PLAN_OPS: Record<string, string | undefined> = {
  plan_approved: "plan approved by the reviewer",
  plan_review_return: "plan returned by the reviewer",
  plan_person_call: "reviewer asks a person to decide",
  plan_decided: "plan decided by a person",
  plan_decision_return: "plan returned by a person",
  plan_review_person: "plan sent to a person",
  plan_review_lead: "plan sent to the lead",
  plan_lead_edited: "lead edited and accepted the plan",
  plan_lead_approved: "plan approved by the lead",
  plan_lead_person_call: "lead asks a person to decide",
};

function journal(v: Json): string {
  let out = "Journal:\n";
  for (const e of list(v, "log")) {
    const from = maybeStr(e, "from");
    const to = maybeStr(e, "to");
    // A move between states, a Ticket made in one, else the operation's name.
    let moved = s(e, "op");
    if (to !== undefined && from === undefined) moved = `made, in ${cap(to)}`;
    if (to !== undefined && from !== undefined && from !== to) {
      moved = `${cap(from)} → ${cap(to)}`;
    }
    const plan = PLAN_OPS[s(e, "op")];
    if (plan !== undefined)
      moved = from !== undefined && to !== undefined && from !== to ? `${plan} (${moved})` : plan;
    const note = maybeStr(e, "note");
    const when = [...s(e, "at")].slice(0, 16).join("");
    out += `  rev ${pad(shown(at(e, "rev")), 3)} ${when}  ${moved}, by @${s(e, "by")}${note === undefined ? "" : `  "${line(note)}"`}\n`;
  }
  return out;
}

/** The mark of a Request that waits for approval: `  [external author, waits for approval]`, or nothing. */
function holdMark(v: Json): string {
  const hold = maybeStr(v, "hold");
  return hold === undefined ? "" : `  [${line(hold, 60)}]`;
}

/** The mark of a Request whose plan the reviewer sent to a person: `  [decision: the question]`, or nothing. */
function kindMark(v: Json): string {
  if (maybeStr(v, "card_kind") !== "decision") return "";
  const text = maybeStr(at(v, "plan_question"), "text");
  return text === undefined ? "  [decision]" : `  [decision: ${line(text, 100)}]`;
}

/** The question of a plan call in full: the options, the recommended one and its reason. */
function planQuestion(q: unknown): string {
  if (maybeStr(q, "text") === undefined) return "";
  const rec = at(q, "recommended");
  const options = list(q, "options")
    .map((o, i) => `  ${i + 1}) ${line(String(o), 150)}${rec === i + 1 ? "  (recommended)" : ""}\n`)
    .join("");
  return `Plan question: ${s(q as Json, "text")}\n${options}  why: ${s(q as Json, "why")}\n`;
}

/** One Request in full. */
export function request(v: Json): string {
  const pending =
    (at(v, "cancel_pending") === true ? "  (a cancel waits for a Ticket that is landing)" : "") +
    holdMark(v) +
    kindMark(v);
  let out = `${s(v, "code")}  ${cap(s(v, "state"))}  rev ${shown(at(v, "rev"))}  ${s(v, "chat")}${pending}\n${s(v, "title")}\nby @${s(v, "created_by")}, thread ${s(v, "thread_id")}\n`;
  out += originText(at(v, "origin"));
  const text = maybeStr(v, "text");
  if (text) out += block(text);
  const spec = maybeStr(v, "spec");
  if (spec === undefined) out += "Spec: none yet.\n";
  else {
    const accepted =
      shown(at(v, "accepted_spec_rev")) === shown(at(v, "spec_rev"))
        ? "accepted"
        : "not accepted yet";
    out += `Spec (revision ${shown(at(v, "spec_rev"))}, ${accepted}):\n${block(spec)}`;
  }
  out += shapeText(at(v, "shape"));
  out += planQuestion(at(v, "plan_question"));
  const tickets = list(v, "tickets");
  out +=
    tickets.length === 0 ? "Tickets: none yet.\n" : `Tickets:\n${tickets.map(ticketLine).join("")}`;
  if (at(v, "origin") !== null && at(v, "origin") !== undefined) {
    out += threadBlock("Thread with the asking project", list(v, "thread"));
  }
  return out + journal(v);
}

/** The Runs of a Ticket: their route, result, checks, activity, report and verdict. */
function runs(v: Json, zone?: string): string {
  let out = "";
  for (const r of list(v, "runs")) {
    const id = s(r, "id");
    const machine = maybeStr(r, "machine");
    const family = maybeStr(r, "family");
    out += `Run ${[...id].slice(0, 8).join("")} (${shown(at(r, "fence"))}): ${s(r, "state")} by @${s(r, "by")}${machine === undefined ? "" : ` on ${line(machine, 40)}`}${family === undefined ? "" : `, family ${line(family, 40)}`}\n`;
    out += route(r, zone);
    const head = maybeStr(r, "head_sha");
    if (head !== undefined) out += `  result ${line(head, 64)} at ${s(r, "ref")}\n`;
    out += checks(at(at(r, "facts"), "checks"));
    out += conflicts(at(at(r, "facts"), "conflicts"));
    const why = maybeStr(r, "why");
    if (why !== undefined) out += `  why: ${line(why, 300)}\n`;
    out += usageLine(r);
    out += activity(r);
    const report = maybeStr(r, "report");
    if (report !== undefined) out += `  its agent says: ${line(report, 600)}\n`;
    const verdict = at(r, "verdict");
    for (const c of list(verdict, "criteria")) {
      const reason = maybeStr(c, "reason");
      out += `  ${s(c, "id")} ${s(c, "outcome").replaceAll("_", " ")}${reason === undefined ? "" : ` — ${line(reason, 500)}`}\n`;
    }
    for (const f of list(verdict, "findings")) {
      const nonblocking = at(f, "blocking") === false ? " (nonblocking)" : "";
      out += `  ${terminalText(str(f, "path"))}:${shown(at(f, "line"))} ${line(str(f, "text"))}${nonblocking}\n`;
    }
  }
  return out;
}

/** One Ticket in full; `zone` is the time zone for limit resets. */
export function ticket(v: Json, zone?: string): string {
  let out = `${s(v, "name")}  ${cap(s(v, "state"))}  rev ${shown(at(v, "rev"))}${marks(v)}\n${s(v, "title")}\nthread ${s(v, "thread_id")}\n`;
  const text = maybeStr(v, "text");
  if (text) out += block(text);
  const criteria = list(v, "criteria");
  out +=
    criteria.length === 0
      ? "Criteria: none.\n"
      : `Criteria (revision ${shown(at(v, "criteria_rev"))}):\n${criteria.map((c) => `  ${s(c, "id")}  ${s(c, "text")}\n`).join("")}`;
  const profile = maybeStr(v, "profile");
  if (profile !== undefined) out += `Checked with profile: ${line(profile, 40)}\n`;
  const d = at(v, "delegation");
  const report = maybeStr(d, "report");
  if (report !== undefined) out += `Report from ${s(d, "peer")}: ${line(report, 500)}\n`;
  const wait = maybeStr(v, "wait_reason");
  if (wait !== undefined) out += `Wait: ${line(wait)}\n`;
  out += askText(at(v, "ask"));
  const note = maybeStr(v, "note");
  if (note !== undefined) out += `Last note: ${line(note)}\n`;
  const problem = maybeStr(v, "queue_problem");
  const blocker = blockerText(at(v, "queue_blocker"));
  if (blocker !== undefined) out += `Queue: ${blocker}\n`;
  else if (problem !== undefined) out += `Queue: ${line(problem, 1200)}\n`;
  out += refusal(at(v, "queue_refusal")) ?? "";
  if (at(v, "ask") !== null && at(v, "ask") !== undefined) {
    out += threadBlock("Ask thread", list(v, "thread"));
  }
  return out + runs(v, zone) + journal(v);
}

const ENDED = new Set(["done", "cancelled", "superseded"]);

function requestLine(r: Json): string {
  const ts = list(r, "tickets");
  const count =
    ts.length === 0
      ? "no tickets"
      : `${ts.filter((t) => ENDED.has(str(t, "state"))).length} of ${ts.length} tickets ended`;
  return `  ${pad(s(r, "code"), 12)} ${pad(cap(s(r, "state")), 9)} ${pad(s(r, "chat"), 8)} ${s(r, "title")}  (${count})${holdMark(r)}${kindMark(r)}\n`;
}

/** A list of Requests. */
export function requests(v: Json): string {
  const rs = list(v, "items");
  return rs.length === 0 ? "no requests\n" : rs.map(requestLine).join("");
}

/** The board: Requests by state (`withRequests`), then Tickets by state; `only`: one Request's. */
export function board(v: Json, only: string | undefined, withRequests: boolean): string {
  const lower = (x: string) => x.replace(/[A-Z]/g, (c) => c.toLowerCase());
  const rs = list(v, "requests").filter(
    (r) => only === undefined || lower(str(r, "code")) === lower(only),
  );
  if (rs.length === 0) return "the board is empty\n";
  let out = "";
  if (withRequests) {
    out += "REQUESTS\n";
    for (const st of work.RequestState.options) {
      out += rs
        .filter((r) => str(r, "state") === st)
        .map(requestLine)
        .join("");
    }
  }
  out += "TICKETS\n";
  const tickets = rs.flatMap((r) => list(r, "tickets"));
  let any = false;
  for (const st of work.TicketState.options) {
    for (const t of tickets.filter((t) => str(t, "state") === st)) {
      out += ticketLine(t);
      any = true;
    }
  }
  return any ? out : `${out}  none\n`;
}

/** What waits for the caller, with the commands that clear it. */
export function waiting(v: Json): string {
  const ws = list(v, "items");
  if (ws.length === 0) return "nothing waits for you\n";
  return ws
    .map((w) => {
      const run = list(w, "do")
        .filter((c) => typeof c === "string")
        .map((c) => `    ${line(c as string, 200)}\n`)
        .join("");
      // What the last review found not met, one line each.
      const open = list(w, "open")
        .map((c) => `  ${line(`not met ${s(c, "id")}: ${s(c, "reason")}`, 200)}\n`)
        .join("");
      const decision = maybeStr(w, "card_kind") === "decision" ? "[decision] " : "";
      return `${s(w, "name")}  ${decision}${s(w, "title")}\n  ${s(w, "why")}\n${planQuestion(at(w, "plan_question"))}${open}${questions(at(w, "shape"))}${stopText(at(w, "stop"))}${run}`;
    })
    .join("");
}
