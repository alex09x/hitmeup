/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The parts of a Run and a Request as text (crates/hmu/src/work_fmt/ and
// reset_time.rs): its activity, its checks, its route, a delegation's marks,
// and the shaping questions and plan.

import { at, type Json, list, maybeStr, shown, str } from "./json.ts";
import { arg, line, pad, terminalText } from "./msgfmt.ts";

const s = (v: Json, k: string) => line(str(v, k), 200);
const num = (v: Json, k: string) => {
  const x = at(v, k);
  return typeof x === "number" ? x : undefined;
};

/**
 * When a weekly limit resets, as a person reads it: the local time in `zone`
 * (this machine's when undefined) with its numeric offset at that moment,
 * `2026-11-30 22:59 -08:00`.
 */
export function localTime(unixS: number, zone?: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    ...(zone === undefined ? {} : { timeZone: zone }),
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZoneName: "longOffset",
  }).formatToParts(new Date(unixS * 1000));
  const p = (t: string) => parts.find((x) => x.type === t)?.value ?? "";
  // "GMT-08:00", or "GMT" for UTC itself.
  const offset = p("timeZoneName").replace(/^GMT/, "") || "+00:00";
  return `${p("year")}-${p("month")}-${p("day")} ${p("hour")}:${p("minute")} ${offset}`;
}

/** `  model: …` for a Run that has a route; empty for one that has not. */
export function route(r: Json, zone?: string): string {
  const x = at(r, "route");
  const tool = maybeStr(x, "tool");
  const model = maybeStr(x, "model");
  if (tool === undefined || model === undefined) return "";
  let out = `  model: ${line(tool, 40)} ${line(model, 80)}`;
  const effort = maybeStr(x, "effort");
  if (effort !== undefined) out += `, effort ${line(effort, 20)}`;
  const jev = str(x, "source") === "jev";
  const confidence = num(x, "confidence");
  if (jev)
    out +=
      confidence === undefined
        ? "; chosen by Jev ("
        : `; chosen by Jev (confidence ${confidence.toFixed(2)}`;
  else out += "; recipe default";
  if (jev) {
    const second = at(x, "second");
    const m = maybeStr(second, "model");
    const p = num(second, "probability");
    if (m !== undefined && p !== undefined) out += `; next ${line(m, 80)} ${p.toFixed(2)}`;
    out += ")";
  }
  const why = maybeStr(x, "why");
  if (why !== undefined) out += `: ${line(why, 200)}`;
  const host = maybeStr(x, "sent_to");
  if (host !== undefined) out += `; the work text went to ${line(host, 80)}`;
  const quota = at(x, "quota");
  const left = num(quota, "weekly_left");
  if (left !== undefined) {
    out += `; weekly limit ${(left * 100).toFixed(0)} % left`;
    const reset = num(quota, "resets_at");
    if (reset !== undefined && Number.isInteger(reset)) out += ` until ${localTime(reset, zone)}`;
  }
  return `${out}\n`;
}

/** The checks of a Run: how each ended and the last three lines it said. */
export function checks(items: Json): string {
  let out = "";
  for (const c of Array.isArray(items) ? items : []) {
    const argv = list(c, "argv").map((a) => arg(typeof a === "string" ? a : ""));
    const exit = num(c, "exit");
    const skipped = at(c, "skipped") === true;
    out += `  ${checkHow(exit, skipped)}: ${line(argv.join(" "), 200)}\n`;
    if (skipped) continue;
    const said = str(c, "tail")
      .split("\n")
      .map((l) => l.replace(/\r$/, ""))
      .filter((l) => l.trim() !== "");
    // The candidate controls this text: one safe, indented line each.
    for (const l of said.slice(-3)) out += `    | ${line(l, 600)}\n`;
  }
  return out;
}

/** How one check command ended. */
function checkHow(exit: number | undefined, skipped: boolean): string {
  if (exit === 0 && !skipped) return "passed";
  if (exit !== undefined) return `failed (${exit})`;
  return skipped ? "not run" : "stopped";
}

/** What a returned delegated Ticket waits for here. */
function returnedPhase(t: Json): string {
  const candidate = at(t, "candidate");
  if (candidate === null || candidate === undefined) return "waits for the check here";
  if (str(t, "state") === "review" && (at(t, "waits") ?? null) === null) {
    return "waits for the review here";
  }
  return "waits for a decision here";
}

/** What the agent of a Run did: its last ten entries, and the newest command's last five lines. */
export function activity(r: Json): string {
  const a = at(r, "activity");
  if (a === null || a === undefined) return "";
  let out =
    str(a, "source") === "none" ? "  activity: none, its program gives no event stream\n" : "";
  const entries = list(a, "entries");
  const total = num(a, "total") ?? entries.length;
  if (total === 0) return out;
  const showing = entries.slice(-10);
  out +=
    total > showing.length
      ? `  activity, the last ${showing.length} of ${total}:\n`
      : "  activity:\n";
  for (const e of showing) {
    const state = maybeStr(e, "state");
    const time = new Date(num(e, "at") ?? 0).toISOString().slice(11, 19);
    out += `    ${time} ${pad(line(str(e, "kind"), 10), 7)} ${line(str(e, "title"), 160)}${state === undefined ? "" : ` (${state})`}\n`;
  }
  const said = [...entries].reverse().find((e) => at(e, "kind") === "command");
  const output = maybeStr(said, "output");
  if (output !== undefined) {
    const lines = output.split("\n");
    if (lines.at(-1) === "") lines.pop();
    out += "  output:\n";
    for (const l of lines.slice(-5)) out += `    | ${line(l, 200)}\n`;
  }
  return out;
}

/** A delegation's marks of a Ticket. */
export function delegationMarks(t: Json, out: string[]): void {
  const d = at(t, "delegation");
  const state = str(d, "state");
  if (
    str(d, "direction") === "out" &&
    ["offered", "admitted", "building", "blocked"].includes(state)
  ) {
    out.push(`delegated to ${s(d, "peer")} (${s(d, "state")})`);
  }
  if (state === "returned") {
    out.push(`returned by ${s(d, "peer")}: ${returnedPhase(t)}`);
  }
  if (state === "refused") {
    if (at(t, "current_refusal") === true)
      out.push(`refused by ${s(d, "peer")}: ${s(d, "reason")}`);
  } else {
    const reason = maybeStr(d, "reason");
    if (reason !== undefined) out.push(`from ${s(d, "peer")}: ${line(reason, 500)}`);
  }
}

const whole = (v: Json) => line(typeof v === "string" ? v : "");
const letter = (i: number) => String.fromCharCode(97 + i);

/** The shaping questions of a round, with the answer once given. */
export function questions(shape: Json): string {
  const qs = list(shape, "questions");
  if (qs.length === 0) return "";
  const choices = list(shape, "answers")
    .map((n, i) =>
      typeof n === "number" && n >= 1 && n <= 26 ? `${i + 1}${letter(n - 1)}` : undefined,
    )
    .filter((c) => c !== undefined);
  const answered = choices.length === 0 ? "" : ` (answered: ${choices.join(", ")})`;
  let out = `Question round ${shown(at(shape, "round"))}${answered}:\n`;
  qs.forEach((q, i) => {
    out += `  ${i + 1}. ${whole(at(q, "text"))}\n`;
    list(q, "options").forEach((v, j) => {
      const rec = num(q, "recommended") === j + 1 ? " (recommended)" : "";
      out += `    ${i + 1}${letter(j)}: ${whole(v)}${rec}\n`;
    });
  });
  return out;
}

/** A Request's shaping: its questions, why, and the draft Ticket plan. */
export function shapeText(shape: Json): string {
  let out = questions(shape);
  const why = maybeStr(shape, "why");
  if (why !== undefined) out += `Shape: ${line(why, 300)}\n`;
  const plan = list(shape, "plan");
  if (plan.length > 0) out += "Draft Ticket plan:\n";
  plan.forEach((t, i) => {
    out += `  ${i + 1}. ${whole(at(t, "title"))} (profile ${whole(at(t, "profile"))})\n`;
    const text = maybeStr(t, "text");
    if (text) for (const l of text.split("\n")) out += `  ${terminalText(l.replace(/\r$/, ""))}\n`;
    list(t, "criteria").forEach((c, n) => {
      out += `    c${n + 1}: ${whole(c)}\n`;
    });
    const blocks = list(t, "blocked_by").map((b) => shown(b));
    if (blocks.length > 0) out += `    Waits for planned Tickets ${blocks.join(", ")}.\n`;
  });
  return out;
}
