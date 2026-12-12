/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What `hmu worker drain` and `hmu worker status` say of a handover drain,
// against a running test worker (`runWorker` under the worker lock): one line
// per Run the drain handed over, preserved or stopped, the same Runs in the
// status's drain object while the worker still hands over, and exit 0 once
// the worker has ended, even when it ended before the command looked again.

import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Stop } from "../src/host-stop.ts";
import { type Env, run } from "../src/index.ts";
import { drainView } from "../src/worker-drain.ts";
import { Lanes, runWorker } from "../src/worker-schedule.ts";
import { lockWorker, newMachine, saveMachine } from "../src/worker-state.ts";

type Json = Record<string, unknown>;

function setup(port: number) {
  const config = join(mkdtempSync(join(tmpdir(), "hmu-drain-output-")), "config");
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

/**
 * Three lanes as the drain finds them: a build Run whose agent it hands over,
 * one it preserves, and a Queue pass it stops. Each records what the drain did
 * as soon as the drain comes, then ends when `release` is called (at once
 * when `gate` is false).
 */
function inFlight(lanes: Lanes, stop: Stop, gate: boolean) {
  let release: () => void = () => {};
  const held = gate
    ? new Promise<void>((r) => {
        release = r;
      })
    : Promise.resolve();
  lanes.roles.set("shop/builder", "build");
  lanes.roles.set("shop/lander", "queue");
  const lane = (key: string, id: string, outcome: "handed over" | "preserved" | "stopped") =>
    lanes.spawn(key, outcome === "stopped" ? undefined : "*", async () => {
      lanes.name(key, id);
      await stop.draining();
      lanes.drained(key, outcome, id);
      await held;
    });
  lane("shop/builder\u00000", "run-1", "handed over");
  lane("shop/builder\u00001", "run-2", "preserved");
  lane("shop/lander\u00000", "T-3", "stopped");
  return { release };
}

/** A worker as `hmu worker run` starts it: the lock, then the loop, the lock freed when the loop returns. */
function startWorker(config: string, env: Env, lanes: Lanes, stop: Stop) {
  const lock = lockWorker(config);
  return runWorker(env, false, false, stop, lanes).finally(() => lock.close());
}

async function until(what: string, f: () => boolean, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (!f()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(10);
  }
}

const LINES = [
  "handed over: run-1 (build shop/builder)\n",
  "preserved: run-2 (build shop/builder)\n",
  "stopped: T-3 (queue shop/lander)\n",
];

test("drain prints a line per Run handed over, preserved or stopped, status lists them, and the command exits 0 once the worker ended", async () => {
  const server = serve();
  const t = setup(server.port as number);
  const lanes = new Lanes();
  const stop = new Stop(false);
  const work = inFlight(lanes, stop, true);
  const worker = startWorker(t.config, t.env, lanes, stop);
  const cmdOut: string[] = [];
  const cmdEnv: Env = { ...t.env, out: (x) => cmdOut.push(x), err: (x) => cmdOut.push(x) };
  try {
    const drain = run(["worker", "drain"], cmdEnv);
    // c15: one line per Run, while the worker still hands over (its lanes have not ended).
    await until("the three lines", () => LINES.every((l) => cmdOut.join("").includes(l)));
    expect(cmdOut.join("")).toContain("drain requested");
    // c17: `hmu worker status` during the drain lists the handed-over, preserved and stopped Runs.
    const view = drainView(t.config);
    expect(view?.handed_over.map((r) => r.id)).toEqual(["run-1"]);
    expect(view?.preserved.map((r) => r.id)).toEqual(["run-2"]);
    expect(view?.stopped.map((r) => r.id)).toEqual(["T-3"]);
    const statusOut: string[] = [];
    const code = await run(["worker", "status"], { ...t.env, out: (x) => statusOut.push(x) });
    expect(code).toBe(0);
    const status = JSON.parse(statusOut.join("")) as Json;
    expect(status.draining).toBe(true);
    const shown = status.drain as Json;
    expect(shown.handed_over).toEqual([
      { outcome: "handed over", id: "run-1", role: "build", address: "shop/builder" },
    ]);
    expect((shown.preserved as Json[]).map((r) => r.id)).toEqual(["run-2"]);
    expect((shown.stopped as Json[]).map((r) => r.id)).toEqual(["T-3"]);
    const text: string[] = [];
    await run(["worker", "status", "--text"], { ...t.env, out: (x) => text.push(x) });
    for (const l of LINES) expect(text.join("")).toContain(l);
    // c16: the command ends with 0 once the worker has ended, each Run said once.
    work.release();
    expect(await drain).toBe(0);
    await worker;
    const said = cmdOut.join("");
    for (const l of LINES) expect(said.split(l).length - 1).toBe(1);
    expect(said.endsWith("the worker has ended\n")).toBe(true);
    // The worker's own log: the drain's start and its end with the count of Runs.
    expect(t.out.join("")).toContain("draining ended: 3 Runs handed over, preserved or stopped");
  } finally {
    work.release();
    await worker.catch(() => {});
    server.stop(true);
  }
});

test("a worker that ended before the command looked again: its Runs are still printed", async () => {
  const server = serve();
  const t = setup(server.port as number);
  const lanes = new Lanes();
  const stop = new Stop(false);
  inFlight(lanes, stop, false);
  const worker = startWorker(t.config, t.env, lanes, stop);
  const cmdOut: string[] = [];
  let ended = false;
  void worker.then(() => {
    ended = true;
  });
  // The command's waits last until the worker is gone: it never sees the snapshot of the drain.
  const cmdEnv: Env = {
    ...t.env,
    out: (x) => cmdOut.push(x),
    err: (x) => cmdOut.push(x),
    sleep: async () => {
      await until("the worker's end", () => ended, 10_000);
    },
  };
  try {
    expect(await run(["worker", "drain"], cmdEnv)).toBe(0);
    const said = cmdOut.join("");
    for (const l of LINES) expect(said.split(l).length - 1).toBe(1);
    expect(said.endsWith("the worker has ended\n")).toBe(true);
  } finally {
    await worker.catch(() => {});
    server.stop(true);
  }
});
