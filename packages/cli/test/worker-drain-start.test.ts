/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A drain request and a worker that is starting. A request is for the worker
// that held the lock when it was made: the worker gets the time it read before
// it took the lock (`since`), keeps a request made at or after it, removes an
// older one, and drains on the first. Every order below is fixed by the times
// the tests give, not by a sleep.

import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Stop } from "../src/host-stop.ts";
import type { Env } from "../src/index.ts";
import { REQUEST_FILE, requestDrain, STATUS_FILE, writeStatus } from "../src/worker-drain.ts";
import { Lanes, runWorker } from "../src/worker-schedule.ts";
import { lockWorker, newMachine, persist, saveMachine, stateDir } from "../src/worker-state.ts";

const SINCE = new Date("2026-06-01T00:00:10.000Z"); // the time the worker read before its lock
const BEFORE = "2026-06-01T00:00:09.000Z";
const AFTER = "2026-06-01T00:00:11.000Z";

function setup(port: number) {
  const config = join(mkdtempSync(join(tmpdir(), "hmu-drain-start-")), "config");
  mkdirSync(config, { recursive: true, mode: 0o700 });
  const m = newMachine(`http://127.0.0.1:${port}`, "box", null);
  m.server_id = "S";
  m.worker_id = "W1";
  saveMachine(config, m);
  const out: string[] = [];
  const env: Env = {
    configDir: config,
    out: (t) => out.push(t),
    err: (t) => out.push(t),
    write: () => {},
    var: (k) => (k === "HMU_WORKER_ANY_OS" ? "1" : undefined),
    openUrl: () => false,
    sleep: (ms) => Bun.sleep(Math.min(ms, 5)),
    hostname: "box",
    prompt: () => undefined,
    now: () => Date.now(),
  };
  return { env, out, config };
}

/** A server that signs in, has no work, and counts the connection checks the worker asks for. */
function serve() {
  const hits = { checks: 0 };
  const server = Bun.serve({
    port: 0,
    fetch: (req) => {
      const path = new URL(req.url).pathname;
      if (path.endsWith("/challenge"))
        return Response.json({ server_id: "S", challenge: "c", nonce: "n" });
      if (path.endsWith("/session")) return Response.json({ token: "tok" });
      if (path.endsWith("/grants")) return Response.json({ items: [] });
      if (path.endsWith("/report")) return Response.json({});
      if (path.includes("agent-checks")) {
        hits.checks += 1;
        return Response.json({ check: null });
      }
      return Response.json({ error: { code: "x", message: "no" } }, { status: 404 });
    },
  });
  return { server, hits };
}

const request = (config: string, requested: string, pid: number | null) =>
  persist(config, REQUEST_FILE, JSON.stringify({ pid, requested }));

const lines = (out: string[], word: string) =>
  out
    .join("")
    .split("\n")
    .filter((l) => l.startsWith(word));

/** Wait for a condition with a bound; fail the test when it never holds. */
async function until(what: string, cond: () => boolean, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}`);
    await Bun.sleep(10);
  }
}

const bounded = (done: Promise<void>) =>
  Promise.race([
    done,
    Bun.sleep(8000).then(() => {
      throw new Error("runWorker did not return");
    }),
  ]);

test("c1: a request made after the lock and before the start's clearing stays, and the worker drains", async () => {
  const { server } = serve();
  const t = setup(server.port as number);
  using _lock = lockWorker(t.config);
  try {
    // The earlier worker's snapshot is still there; the request has no pid to name.
    writeStatus(t.config, {
      pid: 999_999,
      draining: false,
      started: BEFORE,
      lanes: [],
    });
    request(t.config, AFTER, null);
    const done = runWorker(t.env, false, false, new Stop(false), new Lanes(), SINCE);
    // The start has cleared its leftovers; the request, made after `since`, is kept.
    expect(existsSync(join(stateDir(t.config), REQUEST_FILE))).toBe(true);
    await bounded(done);
    expect(lines(t.out, "draining:")).toHaveLength(1);
    expect(lines(t.out, "draining ended:")).toHaveLength(1);
  } finally {
    server.stop(true);
  }
});

test("c1: a request made at the very time the worker read stays too", async () => {
  const { server } = serve();
  const t = setup(server.port as number);
  using _lock = lockWorker(t.config);
  try {
    request(t.config, SINCE.toISOString(), null);
    const done = runWorker(t.env, false, false, new Stop(false), new Lanes(), SINCE);
    expect(existsSync(join(stateDir(t.config), REQUEST_FILE))).toBe(true);
    await bounded(done);
    expect(lines(t.out, "draining ended:")).toHaveLength(1);
  } finally {
    server.stop(true);
  }
});

for (const [name, pid] of [
  ["no pid", null],
  ["another pid", 999_999],
  ["the same pid number", process.pid],
] as const) {
  test(`c2: a request made before the lock (${name}) is removed at the start and does not drain`, async () => {
    const { server, hits } = serve();
    const t = setup(server.port as number);
    using _lock = lockWorker(t.config);
    const stop = new Stop(false);
    request(t.config, BEFORE, pid);
    const done = runWorker(t.env, false, false, stop, new Lanes(), SINCE);
    try {
      expect(existsSync(join(stateDir(t.config), REQUEST_FILE))).toBe(false);
      // The first pass asked for its checks after it looked for a request: none was there.
      await until("the first pass", () => hits.checks >= 1);
      expect(stop.isDraining).toBe(false);
      expect(lines(t.out, "draining:")).toHaveLength(0);
    } finally {
      stop.trigger();
      await done.catch(() => {});
      server.stop(true);
    }
    expect(lines(t.out, "draining ended:")).toHaveLength(0);
  });
}

test("c3: an old snapshot of an earlier worker does not make the new worker ignore a request made while it runs", async () => {
  const { server } = serve();
  const t = setup(server.port as number);
  using _lock = lockWorker(t.config); // the new worker holds the lock
  try {
    writeStatus(t.config, {
      pid: 999_999,
      draining: false,
      started: "2026-06-01T00:00:00.000Z",
      lanes: [],
    });
    // `hmu worker drain` reads that snapshot: the request names the old pid.
    const asked = requestDrain(t.config, new Date(AFTER));
    expect(asked).toMatchObject({ state: "asked", pid: 999_999, already: false });
    const done = runWorker(t.env, false, false, new Stop(false), new Lanes(), SINCE);
    // The old snapshot is gone, the request is not.
    expect(existsSync(join(stateDir(t.config), REQUEST_FILE))).toBe(true);
    await bounded(done);
    expect(lines(t.out, "draining:")).toHaveLength(1);
    expect(lines(t.out, "draining ended:")).toHaveLength(1);
  } finally {
    server.stop(true);
  }
});

test("the worker's end clears its request and snapshot, whatever time the request has", async () => {
  const { server } = serve();
  const t = setup(server.port as number);
  using _lock = lockWorker(t.config);
  try {
    request(t.config, AFTER, null);
    await bounded(runWorker(t.env, false, false, new Stop(false), new Lanes(), SINCE));
    expect(existsSync(join(stateDir(t.config), REQUEST_FILE))).toBe(false);
    expect(existsSync(join(stateDir(t.config), STATUS_FILE))).toBe(false);
  } finally {
    server.stop(true);
  }
});
