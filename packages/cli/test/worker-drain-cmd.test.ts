/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `hmu worker drain` against a test worker: a lock held in this process and a
// snapshot it keeps, moved forward by the command's own sleeps.

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Env, EXIT_DRAIN_TIMEOUT, EXIT_NO_WORKER, EXIT_USAGE } from "../src/env.ts";
import { Failure } from "../src/failure.ts";
import {
  type LaneInfo,
  REQUEST_FILE,
  STATUS_FILE,
  type Status,
  writeStatus,
} from "../src/worker-drain.ts";
import { workerDrain } from "../src/worker-drain-cmd.ts";
import { lockWorker, stateDir } from "../src/worker-state.ts";

const made: string[] = [];
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});

function config(): string {
  const c = mkdtempSync(join(tmpdir(), "hmu-drain-cmd-"));
  made.push(c);
  return c;
}

const STARTED = "2026-01-01T00:00:00.000Z";

const snapshot = (
  lanes: LaneInfo[],
  draining = false,
  started = STARTED,
  pid = process.pid,
): Status => ({
  pid,
  draining,
  started,
  lanes,
});

const build: LaneInfo = { role: "build", address: "shop/builder", id: "run-1" };
const queue: LaneInfo = { role: "queue", address: "shop/queue", id: "T-3" };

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

const file = (c: string, name: string) => join(stateDir(c), name);

async function failure(p: Promise<void>): Promise<Failure> {
  try {
    await p;
  } catch (e) {
    if (e instanceof Failure) return e;
    throw e;
  }
  throw new Error("expected a failure");
}

describe("hmu worker drain", () => {
  test("waits, prints what is still running when it changes, and returns when the worker is gone", async () => {
    const c = config();
    const lock = lockWorker(c);
    writeStatus(c, snapshot([build, queue]));
    const out: string[] = [];
    await workerDrain(
      env(c, out, (n) => {
        if (n === 1) writeStatus(c, snapshot([build, queue], true));
        if (n === 2) writeStatus(c, snapshot([queue], true));
        if (n === 4) lock.close(); // the worker leaves; its files stay until the next look
      }),
      { wait: true },
    );
    const text = out.join("");
    expect(text).toContain("drain requested");
    expect(text).toContain("still running: build shop/builder run-1; queue shop/queue T-3\n");
    expect(text).toContain("still running: queue shop/queue T-3\n");
    expect(text.endsWith("the worker has ended\n")).toBe(true);
    // The same list is not printed twice in a row.
    expect(text.split("still running: queue shop/queue T-3").length).toBe(2);
    expect(existsSync(file(c, REQUEST_FILE))).toBe(false);
  });

  test("--timeout: fails with its own code, names what runs, and leaves the worker draining", async () => {
    const c = config();
    using _lock = lockWorker(c);
    writeStatus(c, snapshot([build, queue]));
    const out: string[] = [];
    const f = await failure(workerDrain(env(c, out), { wait: true, timeout: "3" }));
    expect(f.code).toBe(EXIT_DRAIN_TIMEOUT);
    expect(f.message).toContain("build shop/builder run-1");
    expect(f.message).toContain("queue shop/queue T-3");
    // Nothing was killed or signalled: the request stays for the worker, and it still holds the lock.
    expect(existsSync(file(c, REQUEST_FILE))).toBe(true);
    expect(existsSync(file(c, STATUS_FILE))).toBe(true);
  });

  test("a worker with no snapshot is asked at once: --timeout leaves the request in place", async () => {
    const c = config();
    using _lock = lockWorker(c); // running, but it never writes a snapshot
    const f = await failure(workerDrain(env(c, []), { wait: true, timeout: "2" }));
    expect(f.code).toBe(EXIT_DRAIN_TIMEOUT);
    expect(f.message).toContain("timeout after 2 s");
    expect(existsSync(file(c, REQUEST_FILE))).toBe(true);
  });

  test("--no-wait on a worker with no snapshot writes the request and returns at once", async () => {
    const c = config();
    using _lock = lockWorker(c);
    let slept = 0;
    await workerDrain(
      env(c, [], () => {
        slept++;
      }),
      { wait: false },
    );
    expect(slept).toBe(0);
    expect(existsSync(file(c, REQUEST_FILE))).toBe(true);
  });

  test("waiting with no snapshot at first: the snapshot appears, then the worker leaves", async () => {
    const c = config();
    const lock = lockWorker(c);
    const out: string[] = [];
    await workerDrain(
      env(c, out, (n) => {
        if (n === 2) writeStatus(c, snapshot([build], true));
        if (n === 4) lock.close();
      }),
      { wait: true },
    );
    expect(out.join("")).toContain("still running: build shop/builder run-1");
    expect(out.join("").endsWith("the worker has ended\n")).toBe(true);
  });

  test("a bad --timeout is a usage error and writes no request", async () => {
    const c = config();
    using _lock = lockWorker(c);
    writeStatus(c, snapshot([]));
    for (const bad of ["0", "-1", "soon"]) {
      expect((await failure(workerDrain(env(c, []), { wait: true, timeout: bad }))).code).toBe(
        EXIT_USAGE,
      );
    }
    expect(existsSync(file(c, REQUEST_FILE))).toBe(false);
  });

  test("--no-wait writes the request and returns at once", async () => {
    const c = config();
    using _lock = lockWorker(c);
    writeStatus(c, snapshot([build]));
    const out: string[] = [];
    let slept = 0;
    await workerDrain(
      env(c, out, () => {
        slept++;
      }),
      { wait: false },
    );
    expect(slept).toBe(0);
    expect(existsSync(file(c, REQUEST_FILE))).toBe(true);
    expect(out.join("")).not.toContain("still running");
  });

  test("no worker running: says so, exits with its own code, leaves no request", async () => {
    const c = config();
    const out: string[] = [];
    const f = await failure(workerDrain(env(c, out), { wait: true }));
    expect(f.code).toBe(EXIT_NO_WORKER);
    expect(f.message).toContain("no worker is running");
    expect(existsSync(file(c, REQUEST_FILE))).toBe(false);
  });

  test("no worker, stale files from a crashed one: the same, and they are cleared", async () => {
    const c = config();
    {
      using _lock = lockWorker(c);
      writeStatus(c, snapshot([build], true));
    }
    const f = await failure(workerDrain(env(c, []), { wait: false }));
    expect(f.code).toBe(EXIT_NO_WORKER);
    expect(existsSync(file(c, STATUS_FILE))).toBe(false);
    expect(existsSync(file(c, REQUEST_FILE))).toBe(false);
  });

  test("an old snapshot of a killed worker: the command waits for the worker it asked, it does not say the worker has ended", async () => {
    const c = config();
    using _lock = lockWorker(c); // the new worker holds the lock
    writeStatus(c, snapshot([build], true, STARTED, 999_999)); // left by the killed one
    const at = new Date("2026-06-01T00:00:10.000Z"); // the command's own request
    const out: string[] = [];
    const f = await failure(
      workerDrain(
        env(c, out, (n) => {
          // The new worker replaces the snapshot: another pid, its lock time before the request.
          if (n === 1) writeStatus(c, snapshot([queue], false, "2026-06-01T00:00:09.000Z"));
        }),
        { wait: true, timeout: "4" },
        at,
      ),
    );
    expect(f.code).toBe(EXIT_DRAIN_TIMEOUT);
    expect(f.message).toContain("queue shop/queue T-3");
    expect(out.join("")).not.toContain("the worker has ended");
    // The request stays for the worker that holds the lock.
    const kept = JSON.parse(await Bun.file(file(c, REQUEST_FILE)).text()) as { requested: string };
    expect(kept.requested).toBe(at.toISOString());
  });

  test("a snapshot of a worker that started after the request is a later worker: the asked one has ended", async () => {
    const c = config();
    using _lock = lockWorker(c);
    writeStatus(c, snapshot([build], true));
    const at = new Date("2026-06-01T00:00:10.000Z");
    const out: string[] = [];
    await workerDrain(
      env(c, out, (n) => {
        if (n === 1) writeStatus(c, snapshot([], false, "2026-06-01T00:00:11.000Z", 999_999));
      }),
      { wait: true },
      at,
    );
    expect(out.join("").endsWith("the worker has ended\n")).toBe(true);
  });

  test("--no-wait with an old snapshot writes one request at the given time and returns without waiting", async () => {
    const c = config();
    using _lock = lockWorker(c);
    writeStatus(c, snapshot([build], true, STARTED, 999_999));
    let slept = 0;
    const at = new Date("2026-06-01T00:00:10.000Z");
    await workerDrain(
      env(c, [], () => {
        slept++;
      }),
      { wait: false },
      at,
    );
    expect(slept).toBe(0);
    const made = JSON.parse(await Bun.file(file(c, REQUEST_FILE)).text()) as {
      pid: number | null;
      requested: string;
    };
    expect(made).toEqual({ pid: 999_999, requested: at.toISOString() });
  });

  test("a second drain during a drain changes nothing and shows the current state", async () => {
    const c = config();
    using _lock = lockWorker(c);
    writeStatus(c, snapshot([build]));
    await workerDrain(env(c, []), { wait: false });
    const first = await Bun.file(file(c, REQUEST_FILE)).text();
    writeStatus(c, snapshot([build], true));
    const out: string[] = [];
    await workerDrain(env(c, out), { wait: true, timeout: "1" }).catch(() => {});
    expect(out.join("")).toContain("already draining");
    expect(out.join("")).toContain("still running: build shop/builder run-1");
    expect(await Bun.file(file(c, REQUEST_FILE)).text()).toBe(first);
  });
});
