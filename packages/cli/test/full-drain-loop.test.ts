/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The worker loop under `hmu worker drain --full` (worker-full-drain.ts),
// with stand-in lanes run as the worker runs a role's lane (worker-lane-drain.ts)
// over a server with no grants: the build lane is held (it claims nothing)
// and waited for, the review lane is not; when the last long lane ends, the
// review still in flight is handed over and the worker exits at once; at the
// limit (a fake clock) every lane is handed over, no lane may claim, the worker
// logs one line about the limit and exits, and `hmu worker drain --full` prints
// that line and returns (exit 0) once the worker has ended. A plain drain
// during the wait ends it at once.

import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Env } from "../src/env.ts";
import { Stop } from "../src/host-stop.ts";
import { run } from "../src/index.ts";
import { requestDrain, startWorker } from "../src/worker-drain.ts";
import { spawnRoleLane } from "../src/worker-lane-drain.ts";
import { Lanes, runWorker } from "../src/worker-schedule.ts";
import { newMachine, saveMachine } from "../src/worker-state.ts";

const LIMIT_MS = 10 * 60_000;

/** A server that signs in, has no grants, and counts the connection checks the worker asks for. */
function serve() {
  const hits = { checks: 0 };
  const server = Bun.serve({
    port: 0,
    fetch: async (req) => {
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

/** A worker's config and env on `port`, with a clock the test moves; what it said. */
function setup(port: number) {
  const config = join(mkdtempSync(join(tmpdir(), "hmu-full-drain-")), "config");
  mkdirSync(config, { recursive: true, mode: 0o700 });
  const m = newMachine(`http://127.0.0.1:${port}`, "box", null);
  m.server_id = "S";
  m.worker_id = "W1";
  saveMachine(config, m);
  const out: string[] = [];
  const clock = { t: Date.now() };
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
    now: () => clock.t,
  };
  return { env, out, config, clock, said: () => out.join("") };
}

/** Wait for a condition with a bound; fail the test when it never holds. */
async function until(what: string, cond: () => boolean, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}`);
    await Bun.sleep(10);
  }
}

/**
 * A stand-in lane of `role` (agent `addr`) working on Run `id`: it ends when
 * `release` is called, or hands its Run over when its own Stop asks for it.
 */
function standIn(
  t: ReturnType<typeof setup>,
  lanes: Lanes,
  stop: Stop,
  addr: string,
  role: string,
  id: string,
) {
  const key = `${addr}\u00000`;
  lanes.roles.set(addr, role);
  const lane: { own?: Stop; release: () => void; outcome?: string } = { release: () => {} };
  const ended = new Promise<void>((r) => {
    lane.release = r;
  });
  spawnRoleLane(t.env, lanes, stop, key, role, "*", async (own, drained) => {
    lane.own = own;
    lanes.name(key, id);
    await Promise.race([ended, own.handingOver()]);
    if (own.isHandingOver) {
      lane.outcome = "handed over";
      drained("handed over", id);
    } else lane.outcome = "done";
  });
  return lane;
}

const linesOf = (said: string, start: string) =>
  said.split("\n").filter((l) => l.startsWith(start));

test("c10: when the last long lane ends, the review in flight is handed over and the worker exits at once", async () => {
  const { server, hits } = serve();
  const t = setup(server.port as number);
  const stop = new Stop(false);
  const lanes = new Lanes();
  const build = standIn(t, lanes, stop, "shop/builder", "build", "run-b");
  const review = standIn(t, lanes, stop, "shop/reviewer", "review", "run-r");
  const { held, since } = startWorker(t.config);
  const done = runWorker(t.env, false, false, stop, lanes, since);
  try {
    await until("the first pass", () => hits.checks >= 1);
    requestDrain(t.config, undefined, true);
    await until("the wait", () => t.said().includes("draining (--full):"));
    // The build lane claims nothing more (not even a replay); the review lane claims as always.
    expect(build.own?.claimsNothing).toBe(true);
    expect(review.own?.claimsNothing).toBe(false);
    const checks = hits.checks;
    await Bun.sleep(300);
    // Waiting: nothing handed over, the worker's own lanes start nothing new.
    expect(lanes.runs).toEqual([]);
    expect(stop.isDraining).toBe(false);
    expect(hits.checks).toBe(checks);
    const at = Date.now();
    build.release();
    await Promise.race([done, Bun.sleep(10_000)]);
    expect(Date.now() - at).toBeLessThan(10_000);
    expect(build.outcome).toBe("done");
    expect(review.outcome).toBe("handed over");
    expect(t.said()).toContain("drain wait over: no long Run is left to wait for\n");
    expect(t.said()).toContain("handed over: run-r (review shop/reviewer)\n");
    expect(t.said()).not.toContain("handed over: run-b");
    expect(t.said()).not.toContain("drain limit reached");
    expect(linesOf(t.said(), "draining ended:")).toHaveLength(1);
  } finally {
    build.release();
    review.release();
    stop.trigger();
    await done.catch(() => {});
    held.close();
    server.stop(true);
  }
});

test("c13/c16/c17/c18: at the limit every lane is handed over, nothing may claim, one line is logged, and `hmu worker drain --full` prints it and returns", async () => {
  const { server, hits } = serve();
  const t = setup(server.port as number);
  const stop = new Stop(false);
  const lanes = new Lanes();
  const build = standIn(t, lanes, stop, "shop/builder", "build", "run-b");
  const review = standIn(t, lanes, stop, "shop/reviewer", "review", "run-r");
  const { held, since } = startWorker(t.config);
  const done = runWorker(t.env, false, false, stop, lanes, since);
  // The command, as `hmu worker drain --full` runs it, with its own output and real time.
  const cmdOut: string[] = [];
  const cmdEnv: Env = {
    ...t.env,
    out: (s) => cmdOut.push(s),
    err: (s) => cmdOut.push(s),
    sleep: (ms) => Bun.sleep(Math.min(ms, 50)),
    now: () => Date.now(),
  };
  let cmdDone = false;
  let code: number | undefined;
  try {
    await until("the first pass", () => hits.checks >= 1);
    // The CLI entry point, with its exit code.
    const cmd = run(["worker", "drain", "--full"], cmdEnv).then((c) => {
      code = c;
      cmdDone = true;
    });
    await until("the wait", () => t.said().includes("draining (--full):"));
    // The command lists the review as running too.
    await until("the lanes listed", () => cmdOut.join("").includes("review shop/reviewer run-r"));
    expect(cmdOut.join("")).toContain("drain requested (--full)");
    // Just short of the limit nothing happens.
    t.clock.t += LIMIT_MS - 1000;
    await Bun.sleep(1500);
    expect(stop.isDraining).toBe(false);
    // The limit.
    t.clock.t += 1000;
    await Promise.race([done, Bun.sleep(10_000)]);
    // c13: the worker exits after handing over its lanes, the long one and the short one.
    expect([build.outcome, review.outcome]).toEqual(["handed over", "handed over"]);
    expect(t.said()).toContain("handed over: run-b (build shop/builder)\n");
    expect(t.said()).toContain("handed over: run-r (review shop/reviewer)\n");
    expect(linesOf(t.said(), "draining ended:")).toHaveLength(1);
    // c16: no lane may claim anything from the limit on.
    expect([build.own?.claimsNothing, review.own?.claimsNothing]).toEqual([true, true]);
    // c17: exactly one line about the limit, before the lanes were handed over.
    const limit = t
      .said()
      .split("\n")
      .filter((l) => l.includes("limit"));
    expect(limit).toEqual([
      "drain limit reached: 10 minutes (drain_timeout_minutes) passed; 2 Runs still in flight are handed over, preserved or stopped and the worker exits",
    ]);
    expect(t.said().indexOf("drain limit reached")).toBeLessThan(t.said().indexOf("handed over:"));
    // c18: `hmu worker drain --full` prints that line and exits 0 once the worker has ended
    // (its lock is free); not before.
    expect(cmdDone).toBe(false);
    held.close();
    await Promise.race([cmd, Bun.sleep(10_000)]);
    expect(cmdDone).toBe(true);
    expect(code).toBe(0);
    const said = cmdOut.join("");
    expect(said.split("\n").filter((l) => l.startsWith("drain limit reached"))).toEqual(limit);
    expect(said).toContain("handed over: run-b (build shop/builder)\n");
    expect(said.endsWith("the worker has ended\n")).toBe(true);
  } finally {
    build.release();
    review.release();
    stop.trigger();
    await done.catch(() => {});
    held.close();
    server.stop(true);
  }
});

test("a plain drain during a --full wait ends the wait at once: the long lane is handed over too", async () => {
  const { server, hits } = serve();
  const t = setup(server.port as number);
  const stop = new Stop(false);
  const lanes = new Lanes();
  const build = standIn(t, lanes, stop, "shop/builder", "build", "run-b");
  const { held, since } = startWorker(t.config);
  const done = runWorker(t.env, false, false, stop, lanes, since);
  try {
    await until("the first pass", () => hits.checks >= 1);
    expect(requestDrain(t.config, undefined, true)).toMatchObject({ already: false, full: true });
    await until("the wait", () => t.said().includes("draining (--full):"));
    // The plain request turns the one in force into the default drain, at its time.
    const hurried = requestDrain(t.config, undefined, false);
    expect(hurried).toMatchObject({ state: "asked", already: true });
    expect(hurried.state === "asked" && hurried.full).toBeFalsy();
    await Promise.race([done, Bun.sleep(10_000)]);
    expect(build.outcome).toBe("handed over");
    expect(t.said()).not.toContain("drain limit reached");
    expect(linesOf(t.said(), "draining ended:")).toHaveLength(1);
  } finally {
    build.release();
    stop.trigger();
    await done.catch(() => {});
    held.close();
    server.stop(true);
  }
});
