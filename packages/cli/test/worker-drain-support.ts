/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What the rollout tests of the worker share: project shop's team on this
// machine (worker-team-support.ts), Requests drafted and accepted, a worker
// run in this process with its own output, a drain request as `hmu worker
// drain` leaves it, and the Run records the worker keeps in its state folder.

import { expect } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Stop } from "../src/host-stop.ts";
import type { Env } from "../src/index.ts";
import { RECORD_FILE } from "../src/runner-handover.ts";
import { REQUEST_FILE } from "../src/worker-drain.ts";
import { runWorker } from "../src/worker-schedule.ts";
import { persist } from "../src/worker-state.ts";
import type { Harness } from "./harness.ts";
import { ok } from "./hosting.ts";
import { show, step } from "./worker-team-support.ts";

export type Json = Record<string, unknown>;

export const runsOf = (t: Json) => (t.runs as Json[] | undefined) ?? [];

/** A Request planned by the worker (`hmu worker run --once` until its draft is there); its draft's rev. */
export async function drafted(h: Harness, code: string): Promise<string> {
  await ok(h, ["-p", "shop", "request", "new", "#dev", "Deliver one file", "--code", code]);
  let draft: Json = {};
  for (let i = 0; i < 30; i++) {
    await step(h);
    draft = await show(h, "shop", "request", code);
    if ((draft.shape as Json | undefined)?.status === "draft") break;
  }
  expect((draft.shape as Json).status).toBe("draft");
  return String(draft.rev);
}

/** Accept the draft of Request `code`: its Ticket becomes Ready. */
export const accept = (h: Harness, code: string, rev: string) =>
  ok(h, ["-p", "shop", "request", "move", code, "building", "--if-rev", rev]);

/**
 * Wait for `f`; fail the test with `what` when it never holds within `ms`. An
 * asynchronous `f` is awaited each time, so no request of it is left in flight.
 */
export async function until(
  what: string,
  f: () => boolean | Promise<boolean>,
  ms = 60_000,
): Promise<void> {
  const end = Date.now() + ms;
  while (!(await f())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(50);
  }
}

/** The lines of file `path`, none when it is not there. */
export const linesOf = (path: string): string[] =>
  existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean) : [];

/**
 * A worker of `h` run in this process with its own output, until it returns;
 * `ahead` moves its own clock (not the server's) forward by that many ms.
 */
export function worker(h: Harness, stop = new Stop(false), ahead?: { ms: number }) {
  const said: string[] = [];
  const base = h.env(h.vars);
  const env: Env = {
    ...base,
    out: (s) => said.push(s),
    err: (s) => said.push(s),
    sleep: (ms) => Bun.sleep(Math.min(ms, 200)),
    ...(ahead === undefined ? {} : { now: () => base.now() + ahead.ms }),
  };
  let ended = false;
  const done = runWorker(env, false, false, stop).finally(() => {
    ended = true;
  });
  return { done, stop, said: () => said.join(""), ended: () => ended };
}

/** Leave a drain request for the running worker, as `hmu worker drain [--full]` does; the time it was made. */
export function requestDrain(h: Harness, full = false): number {
  const at = Date.now();
  persist(
    h.configDir(),
    REQUEST_FILE,
    JSON.stringify({
      pid: process.pid,
      requested: new Date(at).toISOString(),
      ...(full ? { full: true } : {}),
    }),
  );
  return at;
}

/** Every file under `dir` (links not followed). */
function walk(dir: string): string[] {
  const out: string[] = [];
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return out;
  }
  for (const n of names) {
    const p = join(dir, n);
    let s: ReturnType<typeof statSync>;
    try {
      s = statSync(p);
    } catch {
      continue;
    }
    if (s.isDirectory()) out.push(...walk(p));
    else out.push(p);
  }
  return out;
}

/** The kept Run records of the worker's roles (`<state>/runs/<id>.json`), by Run id. */
export function keptRuns(h: Harness): Map<string, Json> {
  const out = new Map<string, Json>();
  for (const f of walk(h.configDir())) {
    if (!f.endsWith(".json") || !f.includes("/runs/")) continue;
    let v: Json;
    try {
      v = JSON.parse(readFileSync(f, "utf8")) as Json;
    } catch {
      continue;
    }
    const id = ((v.handoff as Json | undefined)?.run as Json | undefined)?.id;
    if (typeof v.end_key === "string" && typeof id === "string") out.set(id, v);
  }
  return out;
}

/** The handover records under the worker's state, with their path. */
export const handoverRecords = (h: Harness): [string, Json][] =>
  walk(h.configDir())
    .filter((f) => f.endsWith(`/agent/${RECORD_FILE}`))
    .map((f) => [f, JSON.parse(readFileSync(f, "utf8")) as Json]);

/** The files named `name` under the worker's state. */
export const filesNamed = (h: Harness, name: string): string[] =>
  walk(h.configDir()).filter((f) => f.endsWith(`/${name}`));

/** Point every server address the worker's files keep at `url` (a sniffer); where they pointed. */
export function pointWorker(h: Harness, url: string): string {
  let was = "";
  for (const f of walk(h.configDir())) {
    if (!f.endsWith(".json")) continue;
    let v: Json;
    try {
      v = JSON.parse(readFileSync(f, "utf8")) as Json;
    } catch {
      continue;
    }
    if (typeof v.server !== "string" || !v.server.startsWith("http")) continue;
    was = v.server;
    v.server = url;
    writeFileSync(f, JSON.stringify(v));
  }
  return was;
}

/** The claim calls among request lines `METHOD path HTTP/1.1` (any role, any kind: Runs, shape Runs, reviews, the Queue). */
export const claims = (lines: string[]) =>
  lines.filter((l) => /^POST \S*\/claim(\?\S*)? HTTP\//.test(l));

/** The Run id a worker log line `<outcome>: RUN (role address)` names for `role`. */
export function drainedId(said: string, outcome: string, role: string): string {
  const m = new RegExp(`^${outcome}: (\\S+) \\(${role} `, "m").exec(said);
  if (m === null) throw new Error(`no "${outcome}" line of a ${role} Run in:\n${said}`);
  return m[1] as string;
}
