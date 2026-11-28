/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// "How it runs" on an agent's profile (crates/hitmeup-desktop-core/src/
// agent_runtime.rs), without a window, from the agent view:
// - whether it runs now is the server's word (`runtime.present`); the
//   summary state of its runners (working over waiting over idle), each
//   runner's machine;
// - not running now: its last report and when; never reported: "No runtime
//   report" (an attached harness does not report yet);
// - for its owner: the program (never its arguments), the folder if shared,
//   its limits, its last run as published;
// - who may wake it: the server's rule AND its runner's rule (both must
//   allow): their overlap when both name people, else both said.

import { at, type Json, rfc3339Ms } from "./live-rows.ts";
import { clock, hhmm } from "./present.ts";

/** How an agent runs, as shown: one line, whether it runs now (the server's word), the owner's lines, who may wake it. */
export interface HowItRuns {
  state: string;
  live: boolean;
  details: [string, string][];
  wake: string;
}

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const int = (v: unknown): number | undefined =>
  Number.isSafeInteger(v) ? (v as number) : undefined;
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

function machines(runners: unknown[]): string {
  const m = runners.map((r) => str(at(r, "machine"))).filter((x): x is string => x !== undefined);
  if (m.length === 0) return "";
  return m.length === 1 ? ` on ${m[0]}` : ` (${m.length} runners: ${m.join(", ")})`;
}

/** Who may wake it across the live runners: one line if all say the same, else each runner's. */
function wakeOf(v: Json, runners: unknown[], main: unknown): string {
  if (runners.length === 0)
    return wakeLine(v, at(main, "wake_from"), at(main, "wake_from_partial") === true);
  // Numbered: a member sees no machine, and one machine may run two.
  const lines = runners.map((r, i): [string, string] => {
    const m = str(at(r, "machine"));
    const who = m === undefined ? `runner ${i + 1}` : `runner ${i + 1} (${m})`;
    return [who, wakeLine(v, at(r, "wake_from"), at(r, "wake_from_partial") === true)];
  });
  const first = lines[0]?.[1] ?? "";
  if (lines.every(([, l]) => l === first)) return first;
  return `Depends on the runner: ${lines.map(([m, l]) => `on ${m}: ${l}`).join("; ")}`;
}

/** The state line when it runs now (`present`) or else from its last report. */
function stateOf(rt: unknown, runners: unknown[], main: unknown, offsetMin: number): string {
  const on = machines(runners);
  if (at(rt, "present") === true) {
    const state = at(rt, "state");
    if (state === "running") {
      // The run's start: its last report less how long it had run.
      const run = Math.min(Math.max(int(at(main, "run_s")) ?? 0, 0), 86_400);
      const started = rfc3339Ms(str(at(main, "reported_at")) ?? "") - run * 1000;
      return `Working on a message since ${hhmm(started, offsetMin)}${on}.`;
    }
    if (state === "waiting") return `Waiting${on}: its hourly limit of runs is used.`;
    return `Idle${on}: it wakes when a message calls it.`;
  }
  const last = at(rt, "last");
  const when = clock(str(at(last, "reported_at")) ?? "", offsetMin);
  const machine = str(at(last, "machine"));
  const where = machine === undefined ? "" : ` on ${machine}`;
  const said = str(at(last, "state")) ?? "nothing";
  // An attached harness does not report: no claim it is stopped.
  return `No active reporting runner. Its last report, at ${when}${where}, said: ${said}.`;
}

/** Agent view `v` in a zone `offsetMin` east of UTC; `current`: read again successfully (else it is said as last known). */
export function howItRuns(v: Json, offsetMin: number, current: boolean): HowItRuns {
  const rt = v.runtime;
  const runners = list(at(rt, "runners"));
  // The runner the details are of: the one the summary says (working, then
  // waiting), else the first, else the last report seen.
  const main =
    runners.find((r) => at(r, "state") === "running") ??
    runners.find((r) => at(r, "state") === "waiting") ??
    runners[0] ??
    at(rt, "last");
  const wake = wakeOf(v, runners, main);
  const stale = (line: string) => (current ? line : `Last known, not up to date: ${line}`);
  if (rt === null || typeof rt !== "object" || Array.isArray(rt)) {
    const none =
      "No runtime report: no runner has said it runs this agent " +
      "(`hmu host` reports; an attached session does not yet).";
    return { state: stale(none), live: false, details: [], wake };
  }
  // A view not read again (the last read failed): last known, never live.
  return {
    state: stale(stateOf(rt, runners, main, offsetMin)),
    live: current && at(rt, "present") === true,
    details: details(main),
    wake,
  };
}

const MODES: Record<string, string> = {
  hosted: "Hosted: `hmu host` starts a run for each message that wakes it",
  attached: "Attached: an open harness session answers",
};

/** How a last run ended: answered, its note, or not. */
function lastRunHow(last: unknown): string {
  if (at(last, "ok") === true) return "answered";
  return str(at(last, "note")) ?? "did not answer";
}

/** The owner's lines (none in a view without them). */
function details(r: unknown): [string, string][] {
  const out: [string, string][] = [];
  const modeKey = str(at(r, "mode"));
  const mode = modeKey === undefined || !Object.hasOwn(MODES, modeKey) ? undefined : MODES[modeKey];
  if (mode === undefined) return out;
  out.push(["Runs", mode]);
  const program = str(at(r, "program"));
  if (program !== undefined) out.push(["Program", program]);
  const cwd = str(at(r, "cwd"));
  if (cwd !== undefined) out.push(["Folder", cwd]);
  const limits: string[] = [];
  const t = int(at(r, "timeout_s"));
  if (t !== undefined) limits.push(`${span(t)} per run`);
  const n = int(at(r, "runs_per_hour"));
  if (n !== undefined) limits.push(`${n} runs an hour (${int(at(r, "runs_last_hour")) ?? 0} used)`);
  if (limits.length > 0) out.push(["Limits", limits.join(" · ")]);
  const last = at(r, "last_run");
  if (last !== null && typeof last === "object" && !Array.isArray(last)) {
    out.push(["Last run", `${span(int(at(last, "secs")) ?? 0)} · ${lastRunHow(last)}`]);
  }
  return out;
}

/** `16 s`, `10 min`, `1 h 5 min`. */
export function span(secs: number): string {
  if (secs < 60) return `${secs} s`;
  if (secs < 3600) return `${Math.trunc(secs / 60)} min`;
  const m = Math.trunc((secs % 3600) / 60);
  const h = Math.trunc(secs / 3600);
  return m === 0 ? `${h} h` : `${h} h ${m} min`;
}

/** Whom the server's rules let wake it: undefined anyone; else the names (lower case, no `@`) and the groups. */
function serverNames(v: Json): [string[], string[]] | undefined {
  const rules = list(v.wake_from).filter((r): r is string => typeof r === "string");
  if (rules.length === 0 || rules.includes("project")) return undefined;
  const owner = str(at(v.owner, "name")) ?? "its owner";
  const names: string[] = [];
  const groups: string[] = [];
  for (const r of rules) {
    if (r === "owner") names.push(owner.toLowerCase());
    else if (r.startsWith("#")) groups.push(r);
    else names.push(r.replace(/^@+/, "").toLowerCase());
  }
  return [names, groups];
}

const said = (names: readonly string[]) => names.map((n) => `@${n}`).join(", ");
const serverSaid = ([names, groups]: [string[], string[]]) =>
  [...names.map((n) => `@${n}`), ...groups.map((g) => `members of ${g}`)].join(", ");

/** Who may wake it: the server's rule and its runner's (`local`), both; `partial`: the runner's list is longer than reported. */
function wakeLine(v: Json, local: unknown, partial: boolean): string {
  if (partial) {
    return "Both rules apply: the server's and its runner's long list (see its policy file)";
  }
  let mine: string[] | undefined;
  if (local === "nobody") mine = [];
  else if (Array.isArray(local)) {
    mine = local
      .filter((n): n is string => typeof n === "string")
      .map((n) => n.replace(/^@+/, "").toLowerCase());
  }
  if (mine !== undefined && mine.length === 0)
    return "Nobody: its runner starts no run for a message";
  const server = serverNames(v);
  if (server === undefined) return mine === undefined ? "Anyone in the project" : said(mine);
  if (mine === undefined) return serverSaid(server);
  const [names, groups] = server;
  if (groups.length > 0) {
    return `Only if both allow: the server's rule (${serverSaid(server)}) and its runner's (${said(mine)})`;
  }
  // Both name people: only those in both.
  const both = mine.filter((n) => names.includes(n));
  return both.length === 0 ? "Nobody: the server's rule and its runner's share no one" : said(both);
}
