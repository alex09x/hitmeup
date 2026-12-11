/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A Run stopped with its worker: its kept record and the copies it left, and
// the recovery of the next start (forget) with a log per Run, so a test can
// tell whose log a line went to.

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Stop } from "../src/host-stop.ts";
import type { Runner } from "../src/runner.ts";
import { RunnerConfig } from "../src/runner-config.ts";
import { indexPath, runDir } from "../src/runner-place.ts";
import { forget } from "../src/runner-settle.ts";
import * as kept from "../src/runner-state.ts";
import { inLane } from "../src/worker-lanes.ts";
import { fake, next } from "./runner-end-fake-support.ts";

/** Every kind of Run, with the copies it leaves when its worker stops (relative to its folder). */
export const STOPS = [
  { kind: "build", id: "stop-build", copies: ["agent/tree", "check-0/tree"] },
  { kind: "review", id: "stop-review", copies: ["review/tree"] },
  { kind: "shape", id: "stop-shape", copies: ["shape/tree"] },
  { kind: "candidate check", id: "stop-check", copies: ["check-0/tree", "check-1/tree"] },
  { kind: "Queue", id: "stop-queue", copies: ["check-0/tree"] },
  { kind: "coordinate", id: "stop-coord", copies: ["coordinate/tree"] },
];

/** The log lines said while a lane works on Run `id`, by the Run named at that moment. */
export type Logs = Record<string, string[]>;

export function stopped(base: string, id: string, copies: string[]) {
  const state = join(base, `state-stop${next()}`);
  const configDir = join(state, "config");
  const f = fake(base);
  mkdirSync(join(configDir, "worker"), { recursive: true });
  writeFileSync(
    join(configDir, "worker", "routing.json"),
    JSON.stringify({ end_of_run: f.setting }),
  );
  const logs: Logs = {};
  let current = "";
  const r = {
    env: { configDir },
    state,
    stop: new Stop(false),
    cfg: RunnerConfig.parse({
      agent_id: "A1",
      repos: { web: { url: "/tmp/web.git", base: "main" } },
    }),
    say: (t: string) => {
      const own = logs[current] ?? [];
      logs[current] = own;
      own.push(t);
    },
  } as unknown as Runner;
  const k: kept.Kept = {
    handoff: { run: { id, purpose: "build" }, repo: { name: "web" } },
    end_key: "k".repeat(32),
    end: null,
    push_refusals: 0,
    last_push_refusal: null,
  };
  kept.keep(state, k);
  const dir = runDir(state, "web", id);
  for (const c of copies) mkdirSync(join(dir, c), { recursive: true });
  return {
    f,
    state,
    dir,
    logs,
    k,
    ledger: indexPath(state, id, "ended"),
    /** The next start's recovery of the kept Run; another Run's log is the one named before it. */
    recover: () => {
      current = "another-run";
      const named = (n: string | undefined) => {
        current = n ?? "";
      };
      return inLane({ lane: 0, named }, () => forget(r, k));
    },
  };
}
