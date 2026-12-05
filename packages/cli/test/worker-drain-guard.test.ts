/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The worker's start and `hmu worker drain` happen one at a time, under the
// guard. The orders below are fixed by the times the tests give; none waits on
// a clock.

import { afterEach, expect, setSystemTime, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Env } from "../src/env.ts";
import { tryLock } from "../src/lock.ts";
import {
  clearLeftovers,
  drainRequested,
  REQUEST_FILE,
  requestDrain,
  STATUS_FILE,
  startWorker,
  takeWorkerLock,
  writeStatus,
} from "../src/worker-drain.ts";
import { workerDrain } from "../src/worker-drain-cmd.ts";
import { guarded } from "../src/worker-drain-guard.ts";
import { lockWorker, persist, prepare, stateDir } from "../src/worker-state.ts";

const made: string[] = [];
afterEach(() => {
  setSystemTime();
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});

function config(): string {
  const c = mkdtempSync(join(tmpdir(), "hmu-drain-guard-"));
  made.push(c);
  return c;
}

const OLD_START = "2026-06-01T00:00:00.000Z"; // the killed worker's start
const OLD_REQUEST = "2026-06-01T00:00:05.000Z"; // made while that worker held the lock
const SINCE = new Date("2026-06-01T00:00:10.000Z"); // the new worker's time before its lock
const AFTER = new Date("2026-06-01T00:00:11.000Z");

const file = (c: string, name: string) => join(stateDir(c), name);

/** What a killed worker leaves: its snapshot, and a request made while it held the lock. */
function leaveOld(c: string): void {
  prepare(c);
  writeStatus(c, { pid: 999_999, draining: false, started: OLD_START, lanes: [] });
  persist(c, REQUEST_FILE, JSON.stringify({ pid: 999_999, requested: OLD_REQUEST }));
}

function env(c: string, out: string[], step: (n: number) => void): Env {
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

test("the guard is held inside a section, taken again inside it, and free after it", () => {
  const c = config();
  prepare(c);
  const path = join(stateDir(c), "guard");
  guarded(c, () => {
    expect(tryLock(path)).toBeUndefined();
    guarded(c, () => expect(tryLock(path)).toBeUndefined());
  });
  tryLock(path)?.close();
  expect(() =>
    guarded(c, () => {
      throw new Error("boom");
    }),
  ).toThrow("boom");
  const free = tryLock(path);
  expect(free).toBeDefined();
  free?.close();
});

test("the drain calls run inside one guarded section when the caller holds it", () => {
  const c = config();
  using _lock = lockWorker(c);
  const path = join(stateDir(c), "guard");
  guarded(c, () => {
    expect(requestDrain(c, AFTER)).toMatchObject({ state: "asked", already: false });
    clearLeftovers(c);
    expect(tryLock(path)).toBeUndefined(); // still held by the outer section
  });
  const free = tryLock(path);
  expect(free).toBeDefined();
  free?.close();
});

test("c3: an earlier worker's snapshot and request, then a new worker: its start clears both, a later request is for it", () => {
  const c = config();
  leaveOld(c);
  using _held = takeWorkerLock(c, SINCE);
  expect(existsSync(file(c, STATUS_FILE))).toBe(false);
  expect(existsSync(file(c, REQUEST_FILE))).toBe(false);
  // The command finds the lock held and no snapshot yet: it writes a request of its own.
  expect(requestDrain(c, AFTER)).toEqual({
    state: "asked",
    pid: undefined,
    already: false,
    requested: AFTER,
  });
  expect(drainRequested(c, SINCE)).toBe(true);
});

test("c1: a request made before the start is clear, at or after the worker's time, stays", () => {
  const c = config();
  prepare(c);
  persist(c, REQUEST_FILE, JSON.stringify({ pid: null, requested: SINCE.toISOString() }));
  using _held = takeWorkerLock(c, SINCE);
  expect(drainRequested(c, SINCE)).toBe(true);
});

test("c2: an older request, whatever pid it names, is gone after the start", () => {
  for (const pid of [null, 999_999, process.pid]) {
    const c = config();
    prepare(c);
    persist(c, REQUEST_FILE, JSON.stringify({ pid, requested: OLD_REQUEST }));
    using _held = takeWorkerLock(c, SINCE);
    expect(drainRequested(c, SINCE)).toBe(false);
    expect(existsSync(file(c, REQUEST_FILE))).toBe(false);
  }
});

test("a second worker cannot take the lock, and the first one's folder is left as it was", () => {
  const c = config();
  using _first = takeWorkerLock(c, SINCE);
  requestDrain(c, AFTER);
  expect(() => takeWorkerLock(c, new Date("2026-06-01T00:00:20.000Z"))).toThrow(/already/);
  expect(drainRequested(c, SINCE)).toBe(true);
});

test("c4: old snapshot and old request, then the new worker: the command waits for it, not 'ended'", async () => {
  const c = config();
  leaveOld(c);
  using _held = takeWorkerLock(c, SINCE);
  const out: string[] = [];
  const done = workerDrain(
    env(c, out, (n) => {
      // The new worker writes its own snapshot: another pid, its lock time before the request.
      if (n === 1) {
        writeStatus(c, {
          pid: process.pid,
          draining: true,
          started: SINCE.toISOString(),
          lanes: [],
        });
      }
    }),
    { wait: true, timeout: "4" },
    AFTER,
  );
  await expect(done).rejects.toThrow(/timeout/);
  expect(out.join("")).not.toContain("the worker has ended");
  const kept = JSON.parse(await Bun.file(file(c, REQUEST_FILE)).text()) as { requested: string };
  expect(kept.requested).toBe(AFTER.toISOString());
});

// The times below are read by the code itself, so the system clock is set
// (no sleep): each test says which instant it is when the call runs.
const at = (iso: string) => setSystemTime(new Date(iso));

test("c1: the start reads its time inside the call; a request at the next instant is for the worker", () => {
  const c = config();
  prepare(c);
  persist(c, REQUEST_FILE, JSON.stringify({ pid: null, requested: OLD_REQUEST }));
  at("2026-06-01T00:00:10.000Z");
  const { held, since } = startWorker(c);
  using _held = held;
  expect(since.toISOString()).toBe(SINCE.toISOString());
  expect(drainRequested(c, since)).toBe(false); // made to the earlier lock holder: removed
  at("2026-06-01T00:00:10.001Z");
  const asked = requestDrain(c);
  expect(asked).toMatchObject({ state: "asked", already: false });
  expect(asked.state === "asked" && asked.requested.toISOString()).toBe("2026-06-01T00:00:10.001Z");
  expect(drainRequested(c, since)).toBe(true);
});

test("c2: a request made to the earlier lock holder just before the new start is removed, a later one is kept", () => {
  const c = config();
  leaveOld(c);
  at("2026-06-01T00:00:09.999Z");
  persist(c, REQUEST_FILE, JSON.stringify({ pid: 999_999, requested: new Date().toISOString() }));
  at("2026-06-01T00:00:10.000Z");
  const { held, since } = startWorker(c);
  using _held = held;
  expect(drainRequested(c, since)).toBe(false);
  expect(existsSync(file(c, REQUEST_FILE))).toBe(false);
  at("2026-06-01T00:00:12.000Z");
  requestDrain(c);
  expect(drainRequested(c, since)).toBe(true);
});

test("c3/c4: the command reads its own time in the call, after the worker's start: the new worker is asked and awaited", async () => {
  const c = config();
  leaveOld(c);
  at("2026-06-01T00:00:10.000Z");
  const { held, since } = startWorker(c);
  using _held = held;
  at("2026-06-01T00:00:11.000Z");
  const out: string[] = [];
  const done = workerDrain(
    env(c, out, (n) => {
      if (n === 1) {
        writeStatus(c, {
          pid: process.pid,
          draining: true,
          started: since.toISOString(),
          lanes: [],
        });
      }
    }),
    { wait: true, timeout: "4" },
  );
  await expect(done).rejects.toThrow(/timeout/);
  expect(out.join("")).not.toContain("the worker has ended");
  expect(drainRequested(c, since)).toBe(true);
});
