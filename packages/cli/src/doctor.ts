/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `hmu --as project/agent doctor` (crates/hmu/src/doctor.rs): what an agent
// on this machine can and cannot do now, from facts only: enrolled, signed
// in, what waits, whose messages may wake it, and per harness conversation
// whether a live waiter that looked recently will wake it, or it is down to
// T1; the last wake attempted and the last that reached the harness.

import { clientAs } from "./agent.ts";
import type { Env } from "./env.ts";
import { api } from "./failure.ts";
import { Ledger, type State } from "./hook-ledger.ts";
import { loadPolicy, type Policy } from "./hook-policy.ts";
import { alive } from "./hook-runtime.ts";
import { pending } from "./hook-scan.ts";
import { HEARTBEAT_MS } from "./hook-wait.ts";
import { printJson } from "./io.ts";

/** Unix ms as `YYYY-MM-DDTHH:MM:SSZ` (UTC). */
export const rfc3339 = (ms: number) => `${new Date(ms).toISOString().slice(0, 19)}Z`;

/** A waiter that has not looked for this long is stuck. */
export const STALE_MS = 4 * HEARTBEAT_MS;

/**
 * One binding's tier now (`armed`, `gone`, `stuck` or `t1`) and its line.
 * Armed only if the deadline is ahead and the waiter's process lives and it
 * looked recently: a recorded deadline alone proves nothing.
 */
export function tier(s: State, now: number, isAlive: (pid: number) => boolean): [string, string] {
  const t1 = "degraded to T1 (no waiter armed: new messages wait for the next turn)";
  const until = s.armed_until;
  if (until === null || until <= now) return ["t1", t1];
  const pid = s.waiter_pid;
  const looked = s.looked_at;
  if (pid !== null && !isAlive(pid)) return ["gone", `${t1}; its waiter (pid ${pid}) is gone`];
  if (pid !== null && looked !== null && now - looked <= STALE_MS) {
    return [
      "armed",
      `armed until ${rfc3339(until)} (waiter pid ${pid}, looked at ${rfc3339(looked)})`,
    ];
  }
  return [
    "stuck",
    `${t1}; a waiter armed until ${rfc3339(until)} has not looked since ${looked === null ? "it started" : rfc3339(looked)}`,
  ];
}

const whoWakes = (p: Policy) =>
  p.wake_from === undefined
    ? "anyone"
    : p.wake_from.length === 0
      ? "nobody (digests only)"
      : p.wake_from.map((x) => `@${x}`).join(", ");

/** Run the checks; with `json`, one JSON object. */
export async function doctor(env: Env, addr: string, json: boolean): Promise<void> {
  const { client: c, key: k } = await clientAs(env, addr);
  const now = env.now();
  let waiting: number;
  try {
    waiting = (await pending(c, k.project_id)).items.length;
  } catch (e) {
    throw api(e);
  }
  let policy: Policy | undefined;
  let policyError: string | undefined;
  try {
    policy = loadPolicy(env.configDir, k.agent_id);
  } catch (e) {
    policyError = (e as Error).message;
  }
  const binds = Ledger.sessions(env.configDir, k.agent_id)
    .sort()
    .map((s): [string, State] => [s, Ledger.open(env.configDir, k.agent_id, s).load()]);
  const at = (t: number | null) => (t === null ? null : rfc3339(t));
  if (json) {
    printJson(env, {
      agent: addr,
      server: k.server,
      device: k.device_id,
      signed_in: true,
      waiting,
      wake_from: policy ? (policy.wake_from ?? null) : null,
      wake_policy_error: policyError ?? null,
      bindings: binds.map(([s, st]) => ({
        session: s,
        tier: tier(st, now, alive)[0],
        armed_until:
          st.armed_until !== null && st.armed_until > now ? rfc3339(st.armed_until) : null,
        waiter_pid: st.waiter_pid,
        looked_at: at(st.looked_at),
        holder: st.holder,
        last_attempt_at: at(st.last_attempt_at),
        last_wake_at: at(st.last_wake_at),
        offered: st.offered.length,
        generation: st.generation,
      })),
    });
    return;
  }
  let t = `${addr}: enrolled (device ${k.device_id}) on ${k.server}; signed in\n${waiting} wake message(s) wait\nwake from: ${policy ? whoWakes(policy) : `nobody: ${policyError}`}\n`;
  if (binds.length === 0) t += "no harness conversation has run hooks yet (see `hmu attach`)\n";
  for (const [s, st] of binds) {
    t += `conversation ${s}: ${tier(st, now, alive)[1]}; last wake ${at(st.last_wake_at) ?? "never"} (last attempt ${at(st.last_attempt_at) ?? "never"}); ${st.offered.length} offered\n`;
  }
  env.out(
    `${t}A wake that reached the harness is not proof that a model turn ran; the agent's reply is.\n`,
  );
}
