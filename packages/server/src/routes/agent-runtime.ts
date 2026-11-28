/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// How an agent runs (hitmeup-server routes/agent_runtime.rs):
// - `PUT /v1/projects/{p}/agents/{a}/runtime`: the agent's own session says
//   how it runs: mode, machine, program (its name only, never its
//   arguments), the folder only if its owner chose to share it, limits,
//   state, last run. Only known fields, each bounded, are kept.
// - In the agent's view (`runtime`): whether it runs now (`present`), the
//   summary state of the present runners, each of them, and the last report
//   seen. Its owner sees whole reports; any other member the mode and state.
// A report, never a control: the owner's policy on the runner's machine
// decides what runs.

import { createHash } from "node:crypto";
import { ApiError, canonicalJson, Provider } from "@hitmeup/proto";
import { runtimes, setRuntime } from "@hitmeup/store/src/project/agent-runtime.ts";
import type { Context } from "hono";
import { z } from "zod";
import { jsonBody } from "../body.ts";
import { invalid } from "../errors.ts";
import type { InProject } from "../projects.ts";
import { rfc3339 } from "../secret.ts";
import { type AppState, now as stNow } from "../state.ts";
import { findAgent } from "./agent-views.ts";
import { inProjectAs } from "./reading.ts";

type Json = Record<string, unknown>;

/** The modes and states a report may say. */
const MODES = ["hosted", "attached"];
const STATES = ["idle", "running", "waiting", "stopped"];
/** The server's bounds on how long a report counts (seconds). */
const MAX_HEARTBEAT_S = 300;
const MAX_RUN_S = 3600;

function text(v: unknown, max: number): string | undefined {
  if (typeof v !== "string") return undefined;
  const s = v.trim();
  return s === "" ? undefined : [...s].slice(0, max).join("");
}

const oneOf = (v: unknown, allowed: readonly string[]) =>
  typeof v === "string" && allowed.includes(v) ? v : undefined;

/** A non-negative integer (Rust's `as_u64`), bounded. */
const number = (v: unknown, max: number) =>
  typeof v === "number" && Number.isInteger(v) && v >= 0 ? Math.min(v, max) : undefined;

/** Only the known fields of `r`, each bounded; null without a mode and a state (or with a bad provider). */
export function clean(r: unknown): Json | null {
  const src = (r !== null && typeof r === "object" && !Array.isArray(r) ? r : {}) as Json;
  const out: Json = {};
  const put = (k: string, v: unknown) => {
    if (v !== undefined) out[k] = v;
  };
  put("mode", oneOf(src.mode, MODES));
  put("state", oneOf(src.state, STATES));
  put("machine", text(src.machine, 64));
  // The program's name only: arguments may hold secrets.
  put("program", text(src.program, 64));
  if (src.provider !== undefined && src.provider !== null) {
    const p = Provider.safeParse(src.provider);
    if (!p.success) return null;
    put("provider", p.data);
  }
  put("cwd", text(src.cwd, 300));
  put("message_id", text(src.message_id, 40));
  // An empty list is nobody; a longer list than kept is marked partial.
  const w = src.wake_from;
  if (Array.isArray(w) && w.length === 0) put("wake_from", "nobody");
  else if (Array.isArray(w)) {
    const names = w
      .map((n) => text(n, 64))
      .filter((n) => n !== undefined)
      .slice(0, 33);
    if (names.length > 32) put("wake_from_partial", true);
    if (names.length > 0) put("wake_from", names.slice(0, 32));
  } else put("wake_from", oneOf(w, ["anyone", "nobody"]));
  put("timeout_s", number(src.timeout_s, 24 * 3600));
  put("runs_per_hour", number(src.runs_per_hour, 100_000));
  put("runs_last_hour", number(src.runs_last_hour, 100_000));
  put("heartbeat_s", number(src.heartbeat_s, MAX_HEARTBEAT_S));
  // Its number in its session and, while running, how long the run has run.
  put("seq", number(src.seq, Number.MAX_SAFE_INTEGER));
  put("run_s", number(src.run_s, 24 * 3600));
  // A last run with a duration and an outcome, or none.
  const last = (
    src.last_run !== null && typeof src.last_run === "object" ? src.last_run : {}
  ) as Json;
  const secs = number(last.secs, 24 * 3600);
  if (secs !== undefined && typeof last.ok === "boolean") {
    const l: Json = { secs, ok: last.ok };
    const note = text(last.note, 200);
    if (note !== undefined) l.note = note;
    put("last_run", l);
  }
  return "mode" in out && "state" in out ? out : null;
}

/** `PUT /v1/projects/{p}/agents/{a}/runtime`. */
export async function put(c: Context, st: AppState): Promise<Response> {
  const report = await jsonBody(c, z.unknown());
  const ip = inProjectAs(c, st);
  const agent = findAgent(ip, c.req.param("a") ?? "");
  // Only the agent's own session says how it runs.
  if (ip.session_id === null || ip.me.id !== agent.id) throw ApiError.scopeForbidden();
  const kept = clean(report);
  if (kept === null) throw invalid("a runtime report needs a mode (hosted, attached) and a state");
  // The time read here, next to the write.
  const now = stNow(st);
  // Checked again inside the write: a session revoked meanwhile keeps nothing.
  const ok = setRuntime(ip.db, agent.id, ip.session_id, canonicalJson(kept), now);
  return c.json({ kept: ok, reported_at: rfc3339(now) });
}

/** Whether report `r` said at `at` still counts at `now`. */
function fresh(r: Json, at: number, now: number): boolean {
  const beat = Math.min(
    MAX_HEARTBEAT_S,
    Math.max(1, number(r.heartbeat_s, Number.MAX_SAFE_INTEGER) ?? 60),
  );
  if (r.state === "stopped") return false;
  const window =
    r.state === "running"
      ? Math.min(number(r.timeout_s, Number.MAX_SAFE_INTEGER) ?? 600, MAX_RUN_S) + beat
      : 3 * beat;
  return now - at <= window * 1000;
}

/** One report as the viewer may see it. */
function shown(r: Json, at: number, owner: boolean): Json {
  let v: Json;
  if (owner) v = { ...r };
  else {
    v = { mode: r.mode ?? null, state: r.state ?? null, wake_from: r.wake_from ?? null };
    if ("provider" in r) v.provider = r.provider;
    // How long a run has run: its start is said to everyone.
    if (number(r.run_s, Number.MAX_SAFE_INTEGER) !== undefined) v.run_s = r.run_s;
    // A partial list is said partial to everyone.
    if (r.wake_from_partial === true) v.wake_from_partial = true;
  }
  v.seat_key = r.seat_key ?? null;
  v.reported_at = rfc3339(at);
  return v;
}

/** A viewer- and project-scoped key for one seat; credential and session ids stay private. */
export function seatKey(ip: InProject, agent: string, role: string, binding: string): string {
  const bytes = JSON.stringify(["team-seat-v1", ip.project.id, ip.me.id, agent, role, binding]);
  return createHash("sha256").update(bytes).digest("base64url");
}

/** Agent `agentId`'s runtime as viewer `ip` may see it at `now` (null: never reported). */
export function runtimeView(
  ip: InProject,
  agentId: string,
  ownerId: string | null,
  now: number,
): Json | null {
  // A stored report that does not read as one counts as none.
  const all = runtimes(ip.db, agentId, now - (MAX_RUN_S + MAX_HEARTBEAT_S) * 1000, now).flatMap(
    (r) => {
      let rep: unknown;
      try {
        rep = JSON.parse(r.report);
      } catch {
        return [];
      }
      if (rep === null || typeof rep !== "object" || Array.isArray(rep)) return [];
      const o: Json = { ...(rep as Json), seat_key: seatKey(ip, agentId, "chat", r.session_id) };
      return typeof o.state === "string" ? [{ rep: o, at: r.reported_at, live: r.live }] : [];
    },
  );
  const newest = all[0];
  if (newest === undefined) return null;
  const owner = ownerId === ip.me.id;
  const runners = all
    .filter((x) => x.live && fresh(x.rep, x.at, now))
    .map((x) => shown(x.rep, x.at, owner));
  // The summary: running over waiting over idle.
  const state =
    ["running", "waiting", "idle"].find((s) => runners.some((r) => r.state === s)) ?? null;
  return { present: runners.length > 0, state, runners, last: shown(newest.rep, newest.at, owner) };
}
