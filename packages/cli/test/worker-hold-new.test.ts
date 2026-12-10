/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The hold on new Runs (Lanes.holdNew), separate from a drain: with it set no
// new Run is claimed while the lanes going continue; clearing it lets work be
// claimed again; it does not end the worker and does not change a drain.

import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Stop } from "../src/host-stop.ts";
import type { Env } from "../src/index.ts";
import { REQUEST_FILE } from "../src/worker-drain.ts";
import { Lanes, runWorker } from "../src/worker-schedule.ts";
import { newMachine, persist, saveMachine } from "../src/worker-state.ts";
import { Harness } from "./harness.ts";
import { ok } from "./hosting.ts";
import { show, team, setup as teamSetup } from "./worker-team-support.ts";

setDefaultTimeout(240_000);

type Json = Record<string, unknown>;

test("with the hold set no new Run is claimed and the lanes going continue; clearing it lets work in", async () => {
  const h = await Harness.start();
  const origin = await teamSetup(h);
  await team(h, "shop", origin, true);
  await ok(h, ["-p", "shop", "request", "new", "#dev", "Deliver one file", "--code", "site"]);
  const lanes = new Lanes();
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => {
    release = r;
  });
  let finished = false;
  lanes.spawn("other/build\u00000", "*", async () => {
    await gate;
    finished = true;
  });
  lanes.holdNew = true;
  const env: Env = { ...h.env(h.vars), out: () => {}, err: () => {} };
  const shaped = async () =>
    ((await show(h, "shop", "request", "site")).shape as Json | undefined)?.status;
  const stop = new Stop(false);
  const done = runWorker(env, false, false, stop, lanes);
  try {
    // Held: over several passes the Request is not claimed, and the lane going is untouched.
    await Bun.sleep(3000);
    expect(await shaped()).toBeUndefined();
    expect(finished).toBe(false);
    expect(lanes.empty).toBe(false);
    // Cleared: work is claimed again, while the first lane is still going.
    lanes.holdNew = false;
    let status: unknown;
    for (let i = 0; i < 300 && status !== "draft"; i++) {
      await Bun.sleep(100);
      status = await shaped();
    }
    expect(status).toBe("draft");
    expect(finished).toBe(false);
    release();
    await until("the lane ended", () => finished);
  } finally {
    release();
    stop.trigger();
    await done.catch(() => {});
  }
});

function machine(port: number) {
  const config = join(mkdtempSync(join(tmpdir(), "hmu-hold-")), "config");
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

async function until(what: string, cond: () => boolean, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}`);
    await Bun.sleep(10);
  }
}

test("the hold does not end the worker, and a drain on top of it still ends it when the lanes are empty", async () => {
  const { server, hits } = serve();
  const t = machine(server.port as number);
  const stop = new Stop(false);
  const lanes = new Lanes();
  lanes.holdNew = true;
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => {
    release = r;
  });
  lanes.spawn("proj/build\u00000", "*", () => gate);
  let returned = false;
  const done = runWorker(t.env, false, false, stop, lanes).then(() => {
    returned = true;
  });
  try {
    await until("the first pass", () => hits.checks >= 1);
    // The lane ends while only the hold is set: the worker goes on.
    release();
    await until("the lane ended", () => lanes.empty);
    await Bun.sleep(300);
    expect(returned).toBe(false);
    expect(stop.isDraining).toBe(false);
    expect(t.out.join("")).not.toContain("draining");
    // A drain request still ends it, with the usual lines.
    persist(
      t.config,
      REQUEST_FILE,
      JSON.stringify({ pid: process.pid, requested: new Date().toISOString() }),
    );
    await Promise.race([
      done,
      Bun.sleep(8000).then(() => {
        throw new Error("runWorker did not return");
      }),
    ]);
    expect(returned).toBe(true);
    expect(t.out.join("")).toContain("draining ended:");
  } finally {
    release();
    server.stop(true);
  }
});

test("a drain with the hold set still stops new work at once and waits for the lane going", async () => {
  const { server, hits } = serve();
  const t = machine(server.port as number);
  const stop = new Stop(false);
  const lanes = new Lanes();
  lanes.holdNew = true;
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => {
    release = r;
  });
  lanes.spawn("proj/build\u00000", "*", () => gate);
  const done = runWorker(t.env, false, false, stop, lanes);
  try {
    await until("the first pass", () => hits.checks >= 1);
    stop.drain();
    await until("the draining line", () => t.out.join("").includes("draining:"));
    await Bun.sleep(100);
    const before = hits.checks;
    await Bun.sleep(300);
    expect(hits.checks).toBe(before);
    expect(lanes.empty).toBe(false);
    release();
    await done;
    expect(t.out.join("")).toContain("draining ended:");
    expect(hits.checks).toBe(before);
  } finally {
    release();
    server.stop(true);
  }
});
