/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The drain request and the status snapshot in the worker's state folder:
// round trips, owner-only files, leftovers with a free lock, and "running"
// decided by the worker lock alone.

import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Env } from "../src/env.ts";
import { workerStatus } from "../src/worker-cmd.ts";
import {
  drainRequested,
  drainView,
  inspect,
  laneList,
  REQUEST_FILE,
  requestDrain,
  STATUS_FILE,
  type Status,
  snapshotter,
  workerRunning,
  writeStatus,
} from "../src/worker-drain.ts";
import { Lanes } from "../src/worker-schedule.ts";
import { lockWorker, prepare, stateDir } from "../src/worker-state.ts";

const made: string[] = [];
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});

function config(): string {
  const c = mkdtempSync(join(tmpdir(), "hmu-drain-"));
  made.push(c);
  return c;
}

const status = (over: Partial<Status> = {}): Status => ({
  pid: process.pid,
  draining: false,
  started: "2026-12-04T10:00:00.000Z",
  lanes: [],
  ...over,
});

const file = (c: string, name: string) => join(stateDir(c), name);

describe("worker state files", () => {
  test("the snapshot round-trips and is owner-only", () => {
    const c = config();
    using _lock = lockWorker(c);
    const s = status({
      draining: true,
      lanes: [
        { role: "build", address: "shop/builder", id: "run-1" },
        { role: "sweep", address: "" },
      ],
    });
    writeStatus(c, s);
    expect(statSync(file(c, STATUS_FILE)).mode & 0o777).toBe(0o600);
    const seen = inspect(c);
    expect(seen).toEqual({ running: true, status: s });
  });

  test("the request is bound to the worker's pid, owner-only, and a second one changes nothing", () => {
    const c = config();
    using _lock = lockWorker(c);
    writeStatus(c, status());
    expect(requestDrain(c)).toEqual({ state: "asked", pid: process.pid, already: false });
    expect(statSync(file(c, REQUEST_FILE)).mode & 0o777).toBe(0o600);
    expect(drainRequested(c, process.pid)).toBe(true);
    expect(drainRequested(c, process.pid + 1)).toBe(false);
    expect(requestDrain(c)).toEqual({ state: "asked", pid: process.pid, already: true });
  });

  test("a worker with no snapshot yet is asked at once, with no pid", () => {
    const c = config();
    using _lock = lockWorker(c);
    expect(requestDrain(c)).toEqual({ state: "asked", pid: undefined, already: false });
    expect(existsSync(file(c, REQUEST_FILE))).toBe(true);
    expect(drainRequested(c, process.pid)).toBe(true);
    expect(requestDrain(c)).toEqual({ state: "asked", pid: undefined, already: true });
  });

  test("a file with broad permissions is refused", () => {
    const c = config();
    using _lock = lockWorker(c);
    writeFileSync(file(c, STATUS_FILE), JSON.stringify(status()), { mode: 0o644 });
    expect(() => inspect(c)).toThrow(/owner-only/);
  });
});

describe("running is the worker lock", () => {
  test("no folder, or a free lock: not running", () => {
    const c = config();
    expect(workerRunning(c)).toBe(false);
    expect(requestDrain(c)).toEqual({ state: "none" });
    prepare(c);
    expect(workerRunning(c)).toBe(false);
  });

  test("a held lock: running; released: not", () => {
    const c = config();
    const lock = lockWorker(c);
    expect(workerRunning(c)).toBe(true);
    lock.close();
    expect(workerRunning(c)).toBe(false);
  });

  test("a held lock is running whatever the status file is", () => {
    const c = config();
    using _lock = lockWorker(c);
    expect(workerRunning(c)).toBe(true);
    writeFileSync(file(c, STATUS_FILE), "{not json", { mode: 0o600 });
    expect(workerRunning(c)).toBe(true);
    writeFileSync(file(c, STATUS_FILE), JSON.stringify(status()), { mode: 0o644 });
    chmodSync(file(c, STATUS_FILE), 0o644);
    expect(workerRunning(c)).toBe(true);
    // The snapshot itself is still read strictly.
    expect(() => inspect(c)).toThrow(/owner-only/);
  });

  test("leftovers with a free lock are ignored and cleared", () => {
    const c = config();
    lockWorker(c).close();
    writeStatus(c, status({ pid: 999_999, draining: true }));
    writeFileSync(file(c, REQUEST_FILE), JSON.stringify({ pid: 999_999, requested: "x" }), {
      mode: 0o600,
    });
    expect(inspect(c)).toEqual({ running: false });
    expect(existsSync(file(c, STATUS_FILE))).toBe(false);
    expect(existsSync(file(c, REQUEST_FILE))).toBe(false);
    // The next worker does not start in drain.
    using _lock = lockWorker(c);
    expect(drainRequested(c, process.pid)).toBe(false);
  });

  test("a damaged leftover with a free lock is cleared too", () => {
    const c = config();
    lockWorker(c).close();
    writeFileSync(file(c, STATUS_FILE), "{not json", { mode: 0o600 });
    expect(workerRunning(c)).toBe(false);
    expect(existsSync(file(c, STATUS_FILE))).toBe(false);
  });
});

describe("the lanes in the snapshot", () => {
  test("each busy lane has its role and the Run or Ticket where one is known", async () => {
    const lanes = new Lanes();
    let release: () => void = () => {};
    const hold = new Promise<void>((r) => {
      release = r;
    });
    lanes.spawn("shop/builder\u00000", "*", () => hold);
    lanes.spawn("shop/queue\u00000", undefined, () => hold);
    lanes.spawn("shop/planner\u00001", "*", () => hold);
    lanes.spawn("sweep\u0000", undefined, () => hold);
    lanes.name("shop/builder\u00000", "run-7");
    lanes.name("shop/queue\u00000", "T-12");
    lanes.name("gone\u00000", "ignored");
    const roles: Record<string, string> = {
      "shop/builder": "build",
      "shop/queue": "queue",
      "shop/planner": "plan",
    };
    expect(laneList(lanes.busy.keys(), lanes.named, (a) => roles[a])).toEqual([
      { role: "build", address: "shop/builder", id: "run-7" },
      { role: "queue", address: "shop/queue", id: "T-12" },
      { role: "plan", address: "shop/planner" },
      { role: "sweep", address: "" },
    ]);
    release();
    await lanes.settleAll();
    expect(lanes.named.size).toBe(0);
    expect(laneList(lanes.busy.keys(), lanes.named, (a) => roles[a])).toEqual([]);
  });
});

async function statusJson(c: string): Promise<Record<string, unknown>> {
  const out: string[] = [];
  const env: Env = {
    configDir: c,
    out: (t) => out.push(t),
    err: (t) => out.push(t),
    write: () => {},
    var: () => undefined,
    openUrl: () => false,
    sleep: async () => {},
    hostname: "box",
    prompt: () => undefined,
    now: () => Date.now(),
  };
  await workerStatus(env);
  return JSON.parse(out.join("")) as Record<string, unknown>;
}

describe("hmu worker status during a drain", () => {
  test("no worker running: the output has no drain fields", async () => {
    const c = config();
    const plain = await statusJson(c);
    expect(plain).not.toHaveProperty("draining");
    expect(plain).not.toHaveProperty("drain");
    expect(drainView(c)).toBeUndefined();
  });

  test("a worker not draining: the same output as without a worker", async () => {
    const c = config();
    const plain = await statusJson(c);
    using _lock = lockWorker(c);
    writeStatus(c, status({ lanes: [{ role: "build", address: "shop/builder", id: "run-1" }] }));
    expect(await statusJson(c)).toEqual(plain);
  });

  test("draining: says so and counts only the Runs left", async () => {
    const c = config();
    const plain = await statusJson(c);
    using _lock = lockWorker(c);
    const lanes = [
      { role: "build", address: "shop/builder", id: "run-1" },
      { role: "review", address: "shop/reviewer", id: "run-2" },
      { role: "build", address: "shop/builder2" },
      { role: "queue", address: "shop/queue", id: "T-3" },
      { role: "checks", address: "" },
      { role: "sweep", address: "" },
    ];
    writeStatus(c, status({ draining: true, lanes }));
    const seen = await statusJson(c);
    expect(seen).toEqual({ ...plain, draining: true, drain: { runs_left: 2, lanes } });
    writeStatus(c, status({ draining: true, lanes: [{ role: "checks", address: "" }] }));
    expect((await statusJson(c)).drain).toEqual({
      runs_left: 0,
      lanes: [{ role: "checks", address: "" }],
    });
  });
});

describe("the worker keeps its snapshot current", () => {
  test("the snapshot follows the lanes as they start, name their work and end", async () => {
    const c = config();
    using _lock = lockWorker(c);
    const lanes = new Lanes();
    const said: string[] = [];
    lanes.changed = snapshotter(c, new Date("2026-12-04T10:00:00.000Z"), lanes, (l) =>
      said.push(l),
    );
    lanes.changed();
    const read = () => {
      const seen = inspect(c);
      if (!seen.running || seen.status === undefined) throw new Error("no snapshot");
      return seen.status;
    };
    expect(read()).toEqual(status());
    let release: () => void = () => {};
    const hold = new Promise<void>((r) => {
      release = r;
    });
    lanes.roles.set("shop/builder", "build");
    lanes.spawn("shop/builder\u00000", "*", () => hold);
    expect(read().lanes).toEqual([{ role: "build", address: "shop/builder" }]);
    lanes.name("shop/builder\u00000", "run-7");
    expect(read().lanes).toEqual([{ role: "build", address: "shop/builder", id: "run-7" }]);
    lanes.draining = true;
    lanes.name("shop/builder\u00000", undefined);
    expect(read()).toMatchObject({ draining: true, lanes: [{ role: "build" }] });
    release();
    await lanes.settleAll();
    expect(read().lanes).toEqual([]);
    expect(said).toEqual([]);
  });

  test("a snapshot that cannot be written is said once and does not throw", () => {
    const c = config();
    using _lock = lockWorker(c);
    chmodSync(stateDir(c), 0o755);
    const lanes = new Lanes();
    const said: string[] = [];
    const write = snapshotter(c, new Date(), lanes, (l) => said.push(l));
    write();
    write();
    expect(said).toHaveLength(1);
    expect(said[0]).toMatch(/not written.*owner-only/);
    chmodSync(stateDir(c), 0o700);
    write();
    expect(existsSync(file(c, STATUS_FILE))).toBe(true);
    chmodSync(stateDir(c), 0o755);
    write();
    expect(said).toHaveLength(2);
    chmodSync(stateDir(c), 0o700);
  });
});
