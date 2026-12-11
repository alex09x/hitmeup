/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What the tests of the detached agent share: a Job in a fresh state folder, a
// released agent, and waiting for a condition.

import { existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseRunnerConfig } from "../src/runner-config.ts";
import {
  agentDir,
  type Handover,
  processStart,
  RECORD_FILE,
  readRecord,
} from "../src/runner-handover.ts";
import { Job } from "../src/runner-job.ts";

export const never = new Promise<string>(() => {});
/** Process groups the tests started: killed when the file ends. */
export const groups: number[] = [];

export const alive = (pid: number) => processStart(pid) !== undefined;
export async function until(what: string, cond: () => boolean, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(20);
  }
}
export const pidIn = (path: string) => Number.parseInt(readFileSync(path, "utf8").trim(), 10);

export function config(max?: number) {
  return parseRunnerConfig(
    "p",
    JSON.stringify({
      agent_id: "A",
      command: ["true"],
      git_env: ["PATH", "HOME"],
      ...(max !== undefined ? { max_output_bytes: max } : {}),
    }),
    "A",
    true,
  );
}

/** A Job in a fresh state folder, and where its agent runs. */
export function setup(over: { max?: number; cancel?: Promise<string>; state?: string } = {}) {
  const state = over.state ?? mkdtempSync(join(tmpdir(), "hmu-detach-"));
  const handoff = { run: { id: "R1", purpose: "build" }, repo: { name: "web" } };
  const make = (cancel: Promise<string> = over.cancel ?? never) =>
    new Job({
      cfg: config(over.max),
      state,
      addr: "a/b",
      handoff,
      argv: ["true"],
      managed: false,
      cancel,
    });
  const job = make();
  const cwd = join(job.folder, "s1", "tree");
  mkdirSync(cwd, { recursive: true });
  return { state, handoff, job, make, cwd, record: join(agentDir(cwd), RECORD_FILE) };
}

export const sh = (script: string, ...args: string[]) => ["sh", "-c", script, "x", ...args];

/** How a released agent is started and when it is released. */
export interface ReleaseOver {
  max?: number;
  /** Variables the agent gets. */
  env?: [string, string][];
  /** Released once this holds (after its record exists); by default at once. */
  ready?: (s: ReturnType<typeof setup>) => boolean;
}

/** Start `argv` in a fresh Job, wait for its record (and `ready`), release the waiter and return the record. */
export async function released(argv: string[], timeoutMs = 60_000, over: ReleaseOver = {}) {
  const s = setup(over);
  const run = s.job.agent(argv, s.cwd, undefined, timeoutMs, over.env ?? []);
  await until("the record", () => existsSync(s.record));
  if (over.ready !== undefined) await until("the agent to be ready", () => over.ready?.(s) ?? true);
  s.job.release();
  const gone = await run;
  const rec = readRecord(s.record) as Handover;
  groups.push(rec.pgid);
  return { ...s, gone, rec };
}
