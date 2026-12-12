/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `hmu worker drain` against a running test worker: `runWorker` itself, under
// the worker lock, with a lane that stays busy until the test lets it end (a
// stand-in for a lane whose handover takes its time: the worker exits only once
// every lane has handed over, preserved or stopped its work).

import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EXIT_DRAIN_TIMEOUT } from "../src/env.ts";
import { Failure } from "../src/failure.ts";
import { Stop } from "../src/host-stop.ts";
import type { Env } from "../src/index.ts";
import { REQUEST_FILE } from "../src/worker-drain.ts";
import { workerDrain } from "../src/worker-drain-cmd.ts";
import { Lanes, runWorker } from "../src/worker-schedule.ts";
import { lockWorker, newMachine, saveMachine, stateDir } from "../src/worker-state.ts";

function setup(port: number) {
  const config = join(mkdtempSync(join(tmpdir(), "hmu-drain-live-")), "config");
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
    sleep: (ms) => Bun.sleep(Math.min(ms, 20)),
    hostname: "box",
    prompt: () => undefined,
    now: () => Date.now(),
  };
  return { env, out, config };
}

/** A server that signs the worker in and has no work. */
function serve() {
  return Bun.serve({
    port: 0,
    fetch: (req) => {
      const path = new URL(req.url).pathname;
      if (path.endsWith("/challenge"))
        return Response.json({ server_id: "S", challenge: "c", nonce: "n" });
      if (path.endsWith("/session")) return Response.json({ token: "tok" });
      if (path.endsWith("/grants")) return Response.json({ items: [] });
      if (path.endsWith("/report")) return Response.json({});
      if (path.includes("agent-checks")) return Response.json({ check: null });
      return Response.json({ error: { code: "x", message: "no" } }, { status: 404 });
    },
  });
}

/** A worker as `hmu worker run` starts it: the lock, then the loop, the lock freed when the loop returns. */
function startWorker(config: string, env: Env, lanes: Lanes) {
  const lock = lockWorker(config);
  const done = runWorker(env, false, false, new Stop(false), lanes).finally(() => lock.close());
  return { done };
}

function gated(lanes: Lanes) {
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => {
    release = r;
  });
  let finished = false;
  lanes.spawn("proj/build\u0000run-1", "*", async () => {
    await gate;
    finished = true;
  });
  return { release, finished: () => finished };
}

test("drain waits for the worker to hand over its lanes, shows the lane still running, and returns once the worker has ended", async () => {
  const server = serve();
  const t = setup(server.port as number);
  const lanes = new Lanes();
  const lane = gated(lanes);
  const worker = startWorker(t.config, t.env, lanes);
  const cmdOut: string[] = [];
  const cmdEnv: Env = { ...t.env, out: (x) => cmdOut.push(x) };
  try {
    const drain = workerDrain(cmdEnv, { wait: true, timeout: "20" });
    // The command is waiting: the worker is draining but its lane has not ended yet.
    const end = Date.now() + 8000;
    while (!cmdOut.join("").includes("still running") && Date.now() < end) await Bun.sleep(10);
    expect(cmdOut.join("")).toContain("drain requested");
    expect(cmdOut.join("")).toContain("still running:");
    expect(lane.finished()).toBe(false);
    lane.release();
    await drain;
    await worker.done;
    expect(lane.finished()).toBe(true);
    expect(cmdOut.join("").endsWith("the worker has ended\n")).toBe(true);
    expect(existsSync(join(stateDir(t.config), REQUEST_FILE))).toBe(false);
  } finally {
    lane.release();
    await worker.done.catch(() => {});
    server.stop(true);
  }
});

test("drain --timeout against the running worker: its own code, the Run named, the worker keeps draining", async () => {
  const server = serve();
  const t = setup(server.port as number);
  const lanes = new Lanes();
  const lane = gated(lanes);
  const worker = startWorker(t.config, t.env, lanes);
  try {
    const err = await workerDrain({ ...t.env, out: () => {} }, { wait: true, timeout: "1" }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(Failure);
    expect((err as Failure).code).toBe(EXIT_DRAIN_TIMEOUT);
    expect((err as Failure).message).toContain("still running");
    // Nothing was stopped: the lane is unfinished and the worker still runs.
    expect(lane.finished()).toBe(false);
    lane.release();
    await worker.done; // the worker drains by itself and returns normally
    expect(lane.finished()).toBe(true);
  } finally {
    lane.release();
    await worker.done.catch(() => {});
    server.stop(true);
  }
});
