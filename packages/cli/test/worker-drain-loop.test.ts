/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The worker loop under the default drain (no `--full`; the waiting one is
// full-drain-loop.test.ts): a lane in progress, the drain request
// arrives, nothing new is started (no pass: no connection check, no intake),
// the lane (a stand-in that takes its time to hand over) ends and its result
// is recorded, runWorker returns after one line at the start and one at the
// end. A second request changes nothing; a stop during the drain still stops
// at once.

import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Stop } from "../src/host-stop.ts";
import type { Env } from "../src/index.ts";
import { REQUEST_FILE } from "../src/worker-drain.ts";
import { Lanes, runWorker } from "../src/worker-schedule.ts";
import { newMachine, persist, saveMachine } from "../src/worker-state.ts";

function setup(port: number) {
  const config = join(mkdtempSync(join(tmpdir(), "hmu-drain-")), "config");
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

/** A server that signs in, has no grants, and counts the connection checks the worker asks for. */
function serve(slowReport = 0, onReport: () => void = () => {}) {
  const hits = { checks: 0, intakes: 0, reports: 0 };
  const server = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const path = new URL(req.url).pathname;
      if (path.endsWith("/challenge"))
        return Response.json({ server_id: "S", challenge: "c", nonce: "n" });
      if (path.endsWith("/session")) return Response.json({ token: "tok" });
      if (path.endsWith("/grants")) return Response.json({ items: [] });
      if (path.endsWith("/report")) {
        hits.reports += 1;
        onReport();
        if (slowReport > 0) await Bun.sleep(slowReport);
        return Response.json({});
      }
      if (path.includes("agent-checks")) {
        hits.checks += 1;
        return Response.json({ check: null });
      }
      if (path.includes("intake")) hits.intakes += 1;
      return Response.json({ error: { code: "x", message: "no" } }, { status: 404 });
    },
  });
  return { server, hits };
}

const request = (config: string) =>
  persist(
    config,
    REQUEST_FILE,
    JSON.stringify({ pid: process.pid, requested: new Date().toISOString() }),
  );

/** Wait for a condition with a bound; fail the test when it never holds. */
async function until(what: string, cond: () => boolean, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}`);
    await Bun.sleep(10);
  }
}

const lines = (out: string[], word: string) =>
  out
    .join("")
    .split("\n")
    .filter((l) => l.startsWith(word));

test("drain: the lane in progress ends, nothing new starts, the worker returns", async () => {
  const { server, hits } = serve();
  const t = setup(server.port as number);
  const stop = new Stop(false);
  const lanes = new Lanes();
  let result: string | undefined;
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => {
    release = r;
  });
  lanes.spawn("proj/build\u00000", "*", async () => {
    await gate;
    result = "recorded";
  });
  const done = runWorker(t.env, false, false, stop, lanes);
  try {
    // Let the first pass run (it asks for checks), then drain.
    await until("the first check", () => hits.checks >= 1);
    request(t.config);
    request(t.config); // a second request changes nothing
    await until("the drain is noticed", () => stop.isDraining);
    await until("the draining line", () => lines(t.out, "draining:").length > 0);
    // Read the count only now: a pass that began before the drain may still ask.
    await Bun.sleep(100);
    const before = hits.checks;
    expect(lines(t.out, "draining:")).toHaveLength(1);
    expect(lines(t.out, "draining:")[0]).toContain("1 Runs in flight are handed over");
    // A plain request does not wait: no `--full` wait begins.
    expect(t.out.join("")).not.toContain("draining (--full)");
    // c1: the lane is still running; no new check was taken after the drain.
    expect(lanes.empty).toBe(false);
    expect(result).toBeUndefined();
    await Bun.sleep(300); // absence: nothing new may arrive in this window
    expect(hits.checks).toBe(before);
    request(t.config); // and a third, during the drain
    release();
    await done;
    // c2, c5: the result was recorded, the worker returned, two lines in all.
    expect(result).toBe("recorded");
    expect(lines(t.out, "draining:")).toHaveLength(1);
    expect(lines(t.out, "draining ended:")).toHaveLength(1);
    expect(hits.checks).toBe(before);
  } finally {
    release();
    server.stop(true);
  }
});

test("drain in --once mode: a lane in progress ends and both lines are printed", async () => {
  const { server, hits } = serve(500);
  const t = setup(server.port as number);
  const lanes = new Lanes();
  let result: string | undefined;
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => {
    release = r;
  });
  lanes.spawn("proj/build\u00000", "*", async () => {
    await gate;
    result = "recorded";
  });
  const done = runWorker(t.env, true, false, new Stop(false), lanes);
  try {
    // The request arrives while the single pass still waits on the server.
    await until("the report call", () => hits.reports >= 1);
    request(t.config);
    await until("the draining line", () => lines(t.out, "draining:").length > 0);
    expect(result).toBeUndefined();
    release();
    await done;
    expect(result).toBe("recorded");
    expect(lines(t.out, "draining:")).toHaveLength(1);
    expect(lines(t.out, "draining ended:")).toHaveLength(1);
  } finally {
    release();
    server.stop(true);
  }
});

test("a drain set while the pass waits and no lane runs prints both lines in order", async () => {
  const stop = new Stop(false);
  let once = true;
  const { server } = serve(0, () => {
    if (once) stop.drain();
    once = false;
  });
  const t = setup(server.port as number);
  try {
    await Promise.race([
      runWorker(t.env, false, false, stop, new Lanes()),
      Bun.sleep(8000).then(() => {
        throw new Error("runWorker did not return");
      }),
    ]);
    const all = t.out.join("").split("\n");
    const start = all.filter((l) => l.startsWith("draining:"));
    expect(start).toHaveLength(1);
    expect(start[0]).toContain("0 Runs in flight");
    expect(lines(t.out, "draining ended:")).toHaveLength(1);
    expect(all.findIndex((l) => l.startsWith("draining:"))).toBeLessThan(
      all.findIndex((l) => l.startsWith("draining ended:")),
    );
  } finally {
    server.stop(true);
  }
});

test("drain: a stop during the drain still stops at once", async () => {
  const { server, hits } = serve();
  const t = setup(server.port as number);
  const stop = new Stop(false);
  const lanes = new Lanes();
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => {
    release = r;
  });
  lanes.spawn("proj/build\u00000", "*", () => gate);
  const done = runWorker(t.env, false, false, stop, lanes);
  try {
    await until("the first pass", () => hits.checks >= 1);
    stop.drain();
    await until("the draining line", () => lines(t.out, "draining:").length > 0);
    stop.trigger();
    release();
    await done;
    expect(lines(t.out, "draining ended:")).toHaveLength(0);
  } finally {
    release();
    server.stop(true);
  }
});
