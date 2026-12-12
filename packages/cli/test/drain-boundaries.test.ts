/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The drain's boundaries inside a lane: a Run released before its agent
// started starts none and is preserved as far as it got; a release after the
// start lets the agent run on; no claim of any kind (not even a replay) goes
// once a handover or a preserve was asked for; and the connection-check lane
// takes no check and starts no probe under a drain, and a probe that runs
// ends at once. A let-go agent's `after` hook is left for the next worker; an
// intake lane stops with the drain and hands back what it took; a wait the
// drain must not be held up by ends with it. A pass the worker stopped waiting
// for under a drain reports, leases, writes and starts nothing more.

import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Client } from "@hitmeup/client";
import { DRAINED, laneStop, Stop, untilDrain } from "../src/host-stop.ts";
import type { Env } from "../src/index.ts";
import { HANDED_OVER } from "../src/runner-detach.ts";
import { readRecord } from "../src/runner-handover.ts";
import { Job } from "../src/runner-job.ts";
import { Preserved } from "../src/runner-preserve.ts";
import { probe, serveChecks } from "../src/worker-chat.ts";
import type { InstallSlot } from "../src/worker-install.ts";
import { serveIntakes } from "../src/worker-intake.ts";
import { Managed } from "../src/worker-lanes-util.ts";
import { Lanes, pass } from "../src/worker-schedule.ts";
import { newMachine, saveMachine, stateDir } from "../src/worker-state.ts";
import { installSlots } from "../src/worker-supervisor.ts";
import { config, groups, never, setup, sh, until } from "./detach-helpers.ts";

afterAll(() => {
  for (const g of groups.splice(0)) {
    try {
      process.kill(-g, "SIGKILL");
    } catch {
      // Gone already.
    }
  }
});

test("a Run released before its agent started starts no agent and is preserved", async () => {
  const s = setup();
  expect(s.job.launched).toBe(false);
  expect(s.job.preserving).toBe(false);
  s.job.release();
  // The release came first: the Run is preserved as far as it got.
  expect(s.job.preserving).toBe(true);
  const ran = s.job.agent(sh("sleep 30"), s.cwd, undefined, 60_000, []);
  await expect(ran).rejects.toBeInstanceOf(Preserved);
  expect(s.job.launched).toBe(false);
  // No agent started: no handover record names one.
  expect(existsSync(s.record)).toBe(false);
});

test("a Run released after its agent started lets the agent run on, not preserved", async () => {
  const s = setup();
  const ran = s.job.agent(sh("sleep 30"), s.cwd, undefined, 60_000, []);
  expect(s.job.launched).toBe(true);
  await until("the record", () => existsSync(s.record));
  s.job.release();
  const done = await ran;
  expect(done.stopped).toBe(HANDED_OVER);
  expect(s.job.preserving).toBe(false);
  const rec = readRecord(s.record);
  if (rec !== undefined) groups.push(rec.pgid);
});

test("no claim goes once a lane hands over or preserves; a plain drain still allows a replay", () => {
  using worker = new Stop(false);
  const [handover, offH] = laneStop(worker, "handover");
  const [preserve, offP] = laneStop(worker, "preserve");
  const standalone = new Stop(false);
  expect(handover.claimsNothing).toBe(false);
  expect(preserve.claimsNothing).toBe(false);
  worker.drain();
  standalone.drain();
  // The worker's drain: a Runner lane hands over and a Queue lane preserves; neither claims.
  expect(handover.claimsNothing).toBe(true);
  expect(preserve.claimsNothing).toBe(true);
  // A Runner drained outside a worker keeps replaying the claim it made (recovery).
  expect(standalone.claimsNothing).toBe(false);
  standalone.trigger();
  expect(standalone.claimsNothing).toBe(true);
  offH();
  offP();
});

test("the connection-check lane takes no check under a drain", async () => {
  const calls: string[] = [];
  const c = {
    call: async (method: string, path: string) => {
      calls.push(`${method} ${path}`);
      return { check: null };
    },
  } as unknown as Client;
  const stop = new Stop(false);
  // Before the drain it asks the server for a check.
  expect(await serveChecks(c, "/nonexistent", stop)).toBe(0);
  expect(calls).toEqual(["POST /v1/worker/agent-checks/take"]);
  stop.drain();
  calls.length = 0;
  expect(await serveChecks(c, "/nonexistent", stop)).toBe(0);
  expect(calls).toEqual([]);
});

/** A managed Job in a fresh state folder whose `after` hook notes each program it is run for. */
function managed() {
  const s = setup();
  const seen: string[][] = [];
  const job = new Job({
    cfg: config(),
    state: s.state,
    addr: "a/b",
    handoff: s.handoff,
    argv: ["true"],
    managed: true,
    cancel: never,
    after: async (argv) => {
      seen.push(argv);
    },
  });
  return { ...s, job, seen };
}

test("a let-go agent's after hook is left for the worker that goes on with the Run", async () => {
  const s = managed();
  const ran = s.job.agent(sh("sleep 30"), s.cwd, undefined, 60_000, []);
  await until("the record", () => existsSync(s.record));
  s.job.release();
  expect((await ran).stopped).toBe(HANDED_OVER);
  const rec = readRecord(s.record);
  if (rec !== undefined) groups.push(rec.pgid);
  // No quota probe after the release: the lane's handover budget is not spent on it.
  expect(s.seen).toEqual([]);
  // An agent that ends of itself has its hook run, as before.
  const t = managed();
  expect((await t.job.agent(sh("true"), t.cwd, undefined, 60_000, [])).ok()).toBe(true);
  expect(t.seen).toEqual([sh("true")]);
});

test("a connection probe ends at once, not answered, when it is cancelled", async () => {
  const at = Date.now();
  const r = await probe(sh("sleep 30"), 60_000, Bun.sleep(100));
  expect(r.answered).toBe(false);
  expect(Date.now() - at).toBeLessThan(5_000);
});

test("the worker's drain ends an intake lane: the intake taken is handed back and no other taken", async () => {
  using worker = new Stop(false);
  const [own, unlink] = laneStop(worker, "stop");
  const calls: string[] = [];
  const c = {
    call: async (method: string, path: string) => {
      calls.push(`${method} ${path}`);
      if (path !== "/v1/worker/intakes/take") return {};
      // The drain comes while the take is answered.
      worker.drain();
      return { id: "i1", claim: "c1", source: "relative" };
    },
  } as unknown as Client;
  expect(await serveIntakes(c, "/nonexistent", () => undefined, own)).toBe(0);
  unlink();
  expect(calls).toEqual(["POST /v1/worker/intakes/take", "POST /v1/worker/intakes/i1/release"]);
});

/** An enrolled machine in a fresh config folder, and an Env of it that keeps what is said. */
function enrolled() {
  const dir = join(mkdtempSync(join(tmpdir(), "hmu-pass-")), "config");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const m = newMachine("http://127.0.0.1:9", "box", null);
  m.server_id = "S";
  m.worker_id = "W1";
  saveMachine(dir, m);
  const out: string[] = [];
  const env: Env = {
    configDir: dir,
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
  return { env, dir, out };
}

test("a pass the drain overtook while it read the catalog reports, leases and starts nothing more", async () => {
  const { env, dir } = enrolled();
  const stop = new Stop(false);
  const calls: string[] = [];
  const c = {
    call: async (method: string, path: string) => {
      calls.push(`${method} ${path}`);
      // The drain comes while the catalog is read; runWorker no longer waits for this pass.
      if (method === "GET" && path === "/v1/worker/agents") stop.drain();
      throw new Error("offline");
    },
  } as unknown as Client;
  using locks = new Managed();
  const lanes = new Lanes();
  expect(await pass(env, c, false, locks, lanes, stop)).toBe(0);
  expect(calls).toContain("GET /v1/worker/agents");
  // Nothing after the catalog: no report, no grants read, no lane, no role installed.
  expect(calls.slice(calls.indexOf("GET /v1/worker/agents") + 1)).toEqual([]);
  expect(lanes.busy.size).toBe(0);
  expect(existsSync(join(stateDir(dir), "installed.json"))).toBe(false);
});

test("installing the roles stops at a drain: no role leased, no installed.json written", async () => {
  const { env, dir } = enrolled();
  using locks = new Managed();
  const s = {
    grant: { project: "shop", project_id: "p1", repo: { name: "web", url: "u", base: "main" } },
    role: { role: "runner", agent: "builder", agent_id: "a1", device_id: "d1" },
  } as unknown as InstallSlot;
  const ready = await installSlots(
    env,
    {} as never,
    {} as never,
    locks,
    [s],
    undefined,
    () => true,
  );
  expect(ready).toEqual([]);
  expect(locks.unavailables()).toEqual([]);
  expect(existsSync(join(stateDir(dir), "installed.json"))).toBe(false);
});

test("a wait ends with the drain when the drain comes first", async () => {
  const stop = new Stop(false);
  setTimeout(() => stop.drain(), 50);
  expect(await untilDrain(new Promise<number>(() => {}), stop)).toBe(DRAINED);
  expect(await untilDrain(Promise.resolve(1), new Stop(false))).toBe(1);
  // Drained already: at once.
  expect(await untilDrain(new Promise<number>(() => {}), stop)).toBe(DRAINED);
});
