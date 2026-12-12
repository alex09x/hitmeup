/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `hmu worker drain --full` against a test worker (a lock held in this process
// and the snapshot it keeps, moved forward by the command's own sleeps): the
// request says `full`, the short lanes are listed as running, the worker's line
// about the limit is printed once, from the snapshot or from `drained.json`
// when the worker went before the command looked, and the command returns
// (exit 0) once the worker has ended. Its `--timeout` keeps its meaning.

import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Env, EXIT_DRAIN_TIMEOUT } from "../src/env.ts";
import { Failure } from "../src/failure.ts";
import {
  DRAINED_FILE,
  type LaneInfo,
  REQUEST_FILE,
  type Status,
  writeStatus,
} from "../src/worker-drain.ts";
import { workerDrain } from "../src/worker-drain-cmd.ts";
import { limitLine } from "../src/worker-full-drain.ts";
import { lockWorker, persist, stateDir } from "../src/worker-state.ts";

const made: string[] = [];
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});

function config(): string {
  const c = mkdtempSync(join(tmpdir(), "hmu-full-drain-cmd-"));
  made.push(c);
  return c;
}

const STARTED = "2026-01-01T00:00:00.000Z";
const LIMIT = limitLine(10, 2);

const build: LaneInfo = { role: "build", address: "shop/builder", id: "run-1" };
const review: LaneInfo = { role: "review", address: "shop/reviewer", id: "run-2" };
const queue: LaneInfo = { role: "queue", address: "shop/lander", id: "T-3" };

const snapshot = (lanes: LaneInfo[], more: Partial<Status> = {}): Status => ({
  pid: process.pid,
  draining: true,
  started: STARTED,
  lanes,
  ...more,
});

/** An env whose clock moves 1 s per sleep; `step` runs on each sleep (the test worker's life). */
function env(c: string, out: string[], step: (n: number) => void = () => {}): Env {
  let t = 0;
  let n = 0;
  return {
    configDir: c,
    out: (x) => out.push(x),
    err: (x) => out.push(x),
    write: () => {},
    var: () => undefined,
    openUrl: () => false,
    sleep: async () => {
      t += 1000;
      step(++n);
    },
    hostname: "box",
    prompt: () => undefined,
    now: () => t,
  };
}

const request = (c: string) =>
  JSON.parse(readFileSync(join(stateDir(c), REQUEST_FILE), "utf8")) as Record<string, unknown>;

test("--full: the request says so, reviews and the Queue are listed as running, and the limit line is printed once before the worker ends", async () => {
  const c = config();
  const lock = lockWorker(c);
  writeStatus(c, snapshot([build, review, queue], { draining: false }));
  const out: string[] = [];
  await workerDrain(
    env(c, out, (n) => {
      if (n === 1) expect(request(c).full).toBe(true);
      if (n === 2) writeStatus(c, snapshot([build, review]));
      // The limit: the worker says it, hands over, and its lanes go.
      if (n === 3)
        writeStatus(
          c,
          snapshot([build], {
            limit: LIMIT,
            runs: [
              { outcome: "handed over", id: "run-2", role: "review", address: "shop/reviewer" },
            ],
          }),
        );
      if (n === 4) writeStatus(c, snapshot([], { limit: LIMIT }));
      if (n === 6) lock.close();
    }),
    { wait: true, full: true },
  );
  const text = out.join("");
  expect(text).toContain("drain requested (--full)");
  expect(text).toContain(
    "still running: build shop/builder run-1; review shop/reviewer run-2; queue shop/lander T-3\n",
  );
  expect(text).toContain("handed over: run-2 (review shop/reviewer)\n");
  expect(text.split("\n").filter((l) => l === LIMIT)).toHaveLength(1);
  expect(text.endsWith("the worker has ended\n")).toBe(true);
});

test("--full: a worker gone before the command looked still has its limit line printed, from drained.json", async () => {
  const c = config();
  const lock = lockWorker(c);
  writeStatus(c, snapshot([build], { draining: false }));
  const out: string[] = [];
  await workerDrain(
    env(c, out, (n) => {
      if (n !== 1) return;
      const r = request(c);
      persist(
        c,
        DRAINED_FILE,
        JSON.stringify({
          requested: r.requested,
          runs: [{ outcome: "preserved", id: "run-1", role: "build", address: "shop/builder" }],
          limit: LIMIT,
        }),
      );
      lock.close();
    }),
    { wait: true, full: true },
  );
  const text = out.join("");
  expect(text).toContain("preserved: run-1 (build shop/builder)\n");
  expect(text).toContain(`${LIMIT}\n`);
  expect(text.endsWith("the worker has ended\n")).toBe(true);
});

test("--full --timeout: the command's own wait still ends with exit 6 while the worker waits", async () => {
  const c = config();
  using _lock = lockWorker(c);
  writeStatus(c, snapshot([build, review], { draining: false }));
  let failure: unknown;
  try {
    await workerDrain(env(c, []), { wait: true, timeout: "3", full: true });
  } catch (e) {
    failure = e;
  }
  expect(failure).toBeInstanceOf(Failure);
  expect((failure as Failure).code).toBe(EXIT_DRAIN_TIMEOUT);
  expect((failure as Failure).message).toContain("review shop/reviewer run-2");
  // The request stays for the worker.
  expect(request(c).full).toBe(true);
});
