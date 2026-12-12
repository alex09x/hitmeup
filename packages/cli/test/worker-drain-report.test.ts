/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What a draining worker tells the server (worker-drain-report.ts): the last
// full report with `draining.holds` at the drain start and when the lanes
// change, a final one without it when they settled; best effort and bounded.

import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Env } from "../src/env.ts";
import { Stop } from "../src/host-stop.ts";
import { requestDrain, startWorker } from "../src/worker-drain.ts";
import { holdsOf } from "../src/worker-drain-report.ts";
import { Lanes, runWorker } from "../src/worker-schedule.ts";
import { newMachine, saveMachine } from "../src/worker-state.ts";

setDefaultTimeout(60_000);

type Body = {
  seq?: number;
  draining?: { holds: { lane: string; project?: string; id?: string }[] };
};

/** A server that signs in, has no grants, and keeps the reports and every path asked. */
function serve() {
  const reports: Body[] = [];
  const paths: string[] = [];
  const state: { hang: boolean; gate?: Promise<void> } = { hang: false };
  const kept: { seq?: number; body?: Body } = {};
  const server = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const path = new URL(req.url).pathname;
      paths.push(path);
      if (path.endsWith("/challenge"))
        return Response.json({ server_id: "S", challenge: "c", nonce: "n" });
      if (path.endsWith("/session")) return Response.json({ token: "tok" });
      if (path.endsWith("/grants")) return Response.json({ items: [] });
      if (path.endsWith("/report")) {
        if (state.hang) return new Promise<Response>(() => {});
        const body = (await req.json()) as Body;
        // A request that reaches the server late: the first draining one waits for the gate.
        if (state.gate !== undefined && body.draining !== undefined) {
          const gate = state.gate;
          delete state.gate;
          await gate;
        }
        reports.push(body);
        // The server's fence: only a report above the stored seq is kept.
        if (body.seq !== undefined && body.seq > (kept.seq ?? -1)) {
          kept.body = body;
          kept.seq = body.seq;
        }
        return Response.json({});
      }
      if (path.includes("agent-checks")) return Response.json({ check: null });
      return Response.json({ error: { code: "x", message: "no" } }, { status: 404 });
    },
  });
  return { server, reports, paths, state, kept };
}

function setup(port: number) {
  const config = join(mkdtempSync(join(tmpdir(), "hmu-drain-report-")), "config");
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
  return { env, config, out };
}

async function until(what: string, cond: () => boolean, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}`);
    await Bun.sleep(10);
  }
}

/** A lane that runs until `release`, named like the release lane names its group. */
function hold(lanes: Lanes, key: string, name: string | undefined) {
  let release: () => void = () => {};
  const ended = new Promise<void>((r) => {
    release = r;
  });
  lanes.spawn(key, undefined, () => ended);
  if (name !== undefined) lanes.name(key, name);
  return release;
}

const lanesOf = (r: Body) => (r.draining?.holds ?? []).map((h) => `${h.lane}|${h.project}|${h.id}`);

async function start(reporting: { intervalMs: number; timeoutMs: number }) {
  const s = serve();
  const t = setup(s.server.port as number);
  const stop = new Stop(false);
  const lanes = new Lanes();
  const { held, since } = startWorker(t.config);
  const done = runWorker(t.env, false, false, stop, lanes, since, reporting);
  await until("the first report", () => s.reports.length >= 1);
  const end = async () => {
    stop.trigger();
    await done.catch(() => {});
    held.close();
    s.server.stop(true);
  };
  return { ...s, ...t, stop, lanes, done, end };
}

test("c1/c3/c5: the last full report goes with the holds at the drain start and on a change, then a final one without; nothing else is asked", async () => {
  const w = await start({ intervalMs: 60_000, timeoutMs: 2000 });
  try {
    const release = hold(w.lanes, "shop/releaser\u00000", "group-releases shop G1");
    const second = hold(w.lanes, "shop/other\u00000", undefined);
    // Not draining: no report carries `draining`.
    expect(w.reports.every((r) => r.draining === undefined)).toBe(true);
    requestDrain(w.config);
    await until("the drain line", () => w.out.join("").includes("draining:"));
    await Bun.sleep(300);
    const before = w.paths.length;
    await until("the drain report", () => w.reports.some((r) => r.draining !== undefined));
    const first = w.reports.find((r) => r.draining !== undefined) as Body;
    expect(lanesOf(first)).toContain("group-releases|shop|G1");
    expect(first).toMatchObject({ recipes: expect.any(Array) });
    // A lane ending changes the set: one more report with the remaining hold only.
    second();
    await until("the changed set", () =>
      w.reports.some((r) => r.draining !== undefined && lanesOf(r).length === 1),
    );
    const n = w.reports.length;
    await Bun.sleep(200);
    expect(w.reports.length).toBe(n);
    // The last lane ends: the worker exits after one final report without `draining`.
    release();
    await Promise.race([w.done, Bun.sleep(8000)]);
    const last = w.reports[w.reports.length - 1] as Body;
    expect(last.draining).toBeUndefined();
    expect(last).toMatchObject({ recipes: expect.any(Array) });
    // c5: after the drain began, only sign-in and reports were asked.
    const after = w.paths.slice(before).filter((p) => !/\/(challenge|session|report)$/.test(p));
    expect(after).toEqual([]);
  } finally {
    await w.end();
  }
});

test("the holds are resent at the interval while a lane remains", async () => {
  const w = await start({ intervalMs: 50, timeoutMs: 2000 });
  try {
    const release = hold(w.lanes, "shop/releaser\u00000", "group-releases shop G1");
    requestDrain(w.config);
    await until("three drain reports", () => w.reports.filter((r) => r.draining).length >= 3);
    release();
    await Promise.race([w.done, Bun.sleep(8000)]);
    expect((w.reports[w.reports.length - 1] as Body).draining).toBeUndefined();
  } finally {
    await w.end();
  }
});

test("c4: a server that never answers does not hold the exit beyond the bound, and the output is the same", async () => {
  const w = await start({ intervalMs: 60_000, timeoutMs: 400 });
  try {
    const release = hold(w.lanes, "shop/releaser\u00000", "group-releases shop G1");
    w.state.hang = true;
    requestDrain(w.config);
    await until("the drain line", () => w.out.join("").includes("draining:"));
    await Bun.sleep(100);
    const at = Date.now();
    release();
    await Promise.race([w.done, Bun.sleep(8000)]);
    expect(Date.now() - at).toBeLessThan(400 + 1500);
    const said = w.out.join("");
    expect(said.split("\n").filter((l) => l.startsWith("draining ended:"))).toHaveLength(1);
    expect(said).toContain("draining: 0 Runs in flight");
  } finally {
    await w.end();
  }
});

test("a draining report that reaches the server after the final one cannot restore the hold: the reports carry a rising seq", async () => {
  const w = await start({ intervalMs: 60_000, timeoutMs: 3000 });
  try {
    let open: () => void = () => {};
    w.state.gate = new Promise<void>((r) => {
      open = r;
    });
    const release = hold(w.lanes, "shop/releaser\u00000", "group-releases shop G1");
    requestDrain(w.config);
    await until("the drain line", () => w.out.join("").includes("draining:"));
    // The holds report is on its way and held up; the lane ends, the final report is made.
    release();
    await until("the final report", () => w.reports.some((r) => r.seq !== undefined));
    const last = w.reports[w.reports.length - 1] as Body;
    expect(last.draining).toBeUndefined();
    // Now the old request is processed, after the final one.
    open();
    await Promise.race([w.done, Bun.sleep(8000)]);
    await until("the late report", () => w.reports.some((r) => r.draining !== undefined));
    // The reports of the pass have no seq; every drain report has one.
    const seqs = w.reports
      .filter((r) => r.draining !== undefined || r === last)
      .map((r) => r.seq as number);
    const late = w.reports.find((r) => r.draining !== undefined) as Body;
    expect((late.seq as number) < (last.seq as number)).toBe(true);
    expect(seqs.every((n) => Number.isInteger(n) && n > 0)).toBe(true);
    expect(w.kept.body?.draining).toBeUndefined();
    expect(w.kept.body?.seq).toBe(last.seq as number);
  } finally {
    await w.end();
  }
});

test("holdsOf names a lane by its name, or by its lane and role", () => {
  const lanes = new Lanes();
  lanes.roles.set("shop/builder", "build");
  hold(lanes, "group-releases\0", "group-releases shop G1");
  hold(lanes, "shop/builder\u00000", undefined);
  hold(lanes, "checks\0", undefined);
  expect(holdsOf(lanes)).toEqual([
    { lane: "group-releases", project: "shop", id: "G1" },
    { lane: "build", id: "shop/builder" },
    { lane: "checks" },
  ]);
});
