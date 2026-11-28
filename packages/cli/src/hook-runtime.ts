/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Who holds a binding (crates/hmu/src/hook_runtime.rs). A binding is one
// harness conversation (its session id, one ledger); the runtime is the
// harness process that runs it now. One runtime holds a binding at a time,
// and a runtime holds one binding:
//
// - `startup`, `resume` and `clear` give the binding to this runtime and fence
//   every waiter armed before; `clear` also forgets the offers. The runtime's
//   other bindings are fenced and released. `compact` changes nothing.
// - A prompt in a runtime that does not hold the binding takes it over.
// - A waiter arms only in the runtime that holds the binding, or when its
//   holder is gone.
// - The MCP server of a runtime marks what its tools showed as offered in the
//   binding this runtime holds.
//
// The runtime is $HMU_HARNESS_PID (the hooks `hmu attach` writes set it to the
// harness), else this process's parent, as `pid@birth`, so a reused pid is
// never taken for the same harness.

import { existsSync, readFileSync } from "node:fs";
import type { Env } from "./env.ts";
import { Ledger } from "./hook-ledger.ts";

/** Whether process `pid` exists. */
export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM: it exists, under another user.
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * When process `pid` started, as the kernel records it (Linux: field 22 of
 * /proc/<pid>/stat; elsewhere `ps -o lstart=`).
 */
export function birth(pid: number): string | undefined {
  if (pid <= 1) return undefined;
  if (existsSync("/proc/self")) {
    try {
      const s = readFileSync(`/proc/${pid}/stat`, "utf8");
      // Fields after the `(comm)` start at field 3; starttime is 22.
      return s
        .slice(s.lastIndexOf(")") + 1)
        .trim()
        .split(/\s+/)[19];
    } catch {
      return undefined;
    }
  }
  const r = Bun.spawnSync(["ps", "-o", "lstart=", "-p", String(pid)], {
    stdin: "ignore",
    stderr: "ignore",
  });
  const t = r.stdout.toString().trim();
  return t === "" ? undefined : t;
}

/** A runtime's id: `pid@birth`, only `pid` when the birth cannot be read. */
export function runtimeId(pid: number): string {
  const b = birth(pid);
  return b === undefined ? String(pid) : `${pid}@${b}`;
}

/** The harness process this hook (or MCP server) runs for. */
export function harnessPid(env: Env): number {
  const v = env.var("HMU_HARNESS_PID");
  const n = v !== undefined && /^\s*[0-9]+\s*$/.test(v) ? Number(v) : 0;
  return n > 1 ? n : process.ppid;
}

/** The runtime this hook (or MCP server) runs for. */
export const harness = (env: Env) => runtimeId(harnessPid(env));

/** Whether runtime `id` still runs: its pid lives and was born then. */
export function runs(id: string): boolean {
  const at = id.indexOf("@");
  const pidText = at < 0 ? id : id.slice(0, at);
  if (!/^[0-9]+$/.test(pidText)) return false;
  const pid = Number(pidText);
  return at < 0 ? alive(pid) : birth(pid) === id.slice(at + 1);
}

/** SessionStart with `source` in runtime `me`. */
export async function start(
  configDir: string,
  agentId: string,
  session: string,
  ledger: Ledger,
  me: string,
  source: string,
) {
  if (source === "compact") {
    await ledger.update((s) => {
      if (!(s.holder !== null && (s.holder === me || runs(s.holder)))) s.holder = me;
    });
    return;
  }
  await ledger.update((s) => {
    s.fence();
    s.holder = me;
    if (source === "clear") {
      s.offered = [];
      s.wakes = Object.create(null);
    }
  });
  for (const other of Ledger.sessions(configDir, agentId)) {
    if (other === session) continue;
    await Ledger.open(configDir, agentId, other).update((s) => {
      if (s.holder === me) {
        s.fence();
        s.holder = null;
      }
    });
  }
}

/** A prompt in runtime `me`: it takes the binding over if another holds it. */
export const prompt = (ledger: Ledger, me: string) =>
  ledger.update((s) => {
    if (s.holder !== me) {
      if (s.holder !== null) s.fence();
      s.holder = me;
    }
  });

/** Whether runtime `me` may arm a waiter: it holds the binding, or nobody still running does. */
export const mayWait = (ledger: Ledger, me: string) =>
  ledger.update((s) => {
    if (s.holder !== null && s.holder !== me && runs(s.holder)) return false;
    s.holder = me;
    return true;
  });

/** The binding runtime `me` holds, if any. */
export function heldBy(configDir: string, agentId: string, me: string): Ledger | undefined {
  return Ledger.sessions(configDir, agentId)
    .map((s) => Ledger.open(configDir, agentId, s))
    .find((l) => l.load().holder === me);
}

/**
 * What the MCP tools of runtime `me` showed the agent (after the answer went
 * out) counts as read in the binding `me` holds: no digest or wake repeats it.
 */
export async function shown(
  configDir: string,
  agentId: string,
  me: string,
  ids: readonly string[],
) {
  if (ids.length === 0) return;
  await heldBy(configDir, agentId, me)?.update((s) => s.receipt(ids));
}
