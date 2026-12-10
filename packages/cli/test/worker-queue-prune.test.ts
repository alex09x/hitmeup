/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The worker's prune-only pass of a Queue role (no Rust counterpart): with no
// work for the Queue, the worker still deletes the Run branches of closed
// Requests at its first pass and then each `queue_prune_minutes`; not under a
// drain, not while the Queue lane runs; it claims no queue entry.

import { Database } from "bun:sqlite";
import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getProjectDb } from "@hitmeup/server/src/projects.ts";
import { Stop } from "../src/host-stop.ts";
import type { Env } from "../src/index.ts";
import { loadLimits } from "../src/route-config.ts";
import { Lanes, runWorker } from "../src/worker-schedule.ts";
import { Harness } from "./harness.ts";
import { ok } from "./hosting.ts";
import { projectId } from "./messaging-support.ts";
import { git } from "./runner-support.ts";
import { setup, show, step, team } from "./worker-team-support.ts";

setDefaultTimeout(480_000);

type Json = Record<string, unknown>;
const TALLY = "Run branches: removed";

/** Request `site` built, reviewed and landed through the worker; the branch of its Run and the head it landed. */
async function landed(h: Harness): Promise<{ branch: string; head: string }> {
  await ok(h, ["-p", "shop", "request", "new", "#dev", "Deliver one file", "--code", "site"]);
  let draft: Json = {};
  for (let i = 0; i < 30; i++) {
    await step(h);
    draft = await show(h, "shop", "request", "site");
    if ((draft.shape as Json | undefined)?.status === "draft") break;
  }
  const move = ["-p", "shop", "request", "move", "site", "building", "--if-rev", String(draft.rev)];
  await ok(h, move);
  let ticket: Json = {};
  for (let i = 0; i < 80; i++) {
    await step(h);
    ticket = await show(h, "shop", "ticket", "site#1");
    if (ticket.state === "done") break;
  }
  expect(ticket.state).toBe("done");
  const build = (ticket.runs as Json[]).find((r) => r.purpose === "build") as Json;
  return {
    branch: String(build.ref).replace("refs/heads/", ""),
    head: String(build.head_sha),
  };
}

function unclean(h: Harness): void {
  const c = new Database(getProjectDb(h.srv.state.projects, projectId(h, "shop")).path);
  try {
    c.run("DELETE FROM work_branches_cleaned");
  } finally {
    c.close();
  }
}

const cleaned = (h: Harness): number => {
  const c = new Database(getProjectDb(h.srv.state.projects, projectId(h, "shop")).path);
  try {
    return (
      c.query<{ n: number }, []>("SELECT count(*) AS n FROM work_branches_cleaned").get()?.n ?? 0
    );
  } finally {
    c.close();
  }
};

const queued = (h: Harness): number => {
  const c = new Database(getProjectDb(h.srv.state.projects, projectId(h, "shop")).path);
  try {
    return c.query<{ n: number }, []>("SELECT count(*) AS n FROM work_queue").get()?.n ?? 0;
  } finally {
    c.close();
  }
};

test("the worker prunes a closed Request's branches for a Queue role with no work, at start and each interval", async () => {
  const h = await Harness.start();
  const origin = await setup(h);
  await team(h, "shop", origin, true);
  const { branch, head } = await landed(h);
  const onRemote = () => git(h.dir, ["--git-dir", origin, "for-each-ref", `refs/heads/${branch}`]);
  // The Queue's own passes may have cleaned already; put the branch back and forget it.
  const restore = () => {
    git(h.dir, ["--git-dir", origin, "update-ref", `refs/heads/${branch}`, head]);
    unclean(h);
  };
  restore();
  expect(onRemote()).toContain(branch);
  const entries = queued(h);

  const said: string[] = [];
  const env: Env = {
    ...h.env(h.vars),
    out: (s) => said.push(s),
    err: (s) => said.push(s),
    sleep: (ms) => Bun.sleep(Math.min(ms, 50)),
  };
  const tallies = () =>
    said
      .join("")
      .split("\n")
      .filter((l) => l.includes(TALLY)).length;
  const lanes = new Lanes();

  // c1: the first pass of the worker prunes; no queue entry is claimed.
  await runWorker(env, true, false, new Stop(false), lanes);
  expect(onRemote()).toBe("");
  expect(cleaned(h)).toBe(1);
  expect(queued(h)).toBe(entries);
  expect(tallies()).toBe(1);

  // c2: before the interval has passed the pass is not repeated.
  restore();
  await runWorker(env, true, false, new Stop(false), lanes);
  expect(tallies()).toBe(1);
  expect(onRemote()).toContain(branch);

  // Under a drain, and while the Queue lane is busy, it does not run even when due.
  const old = () => {
    for (const k of lanes.pruned.keys()) lanes.pruned.set(k, Date.now() - 31 * 60_000);
  };
  old();
  const stop = new Stop(false);
  stop.drain();
  await runWorker(env, true, false, stop, lanes);
  expect(tallies()).toBe(1);
  lanes.busy.set("shop/lander\x000", undefined);
  await runWorker(env, true, false, new Stop(false), lanes);
  expect(tallies()).toBe(1);
  lanes.busy.delete("shop/lander\x000");
  expect(onRemote()).toContain(branch);

  // After the interval it runs again.
  await runWorker(env, true, false, new Stop(false), lanes);
  expect(tallies()).toBe(2);
  expect(onRemote()).toBe("");
});

test("queue_prune_minutes is 1..1440, 30 by default, and a value outside is a config error", () => {
  const dir = join(import.meta.dir, `.tmp-prune-${process.pid}`);
  const v = () => undefined;
  const write = (body: Json | undefined) => {
    mkdirSync(join(dir, "worker"), { recursive: true });
    writeFileSync(join(dir, "worker", "routing.json"), JSON.stringify(body ?? {}));
  };
  try {
    write(undefined);
    expect(loadLimits(dir, v).pruneMinutes).toBe(30);
    write({ queue_prune_minutes: 5 });
    expect(loadLimits(dir, v).pruneMinutes).toBe(5);
    write({ queue_prune_minutes: 1440 });
    expect(loadLimits(dir, v).pruneMinutes).toBe(1440);
    for (const bad of [0, 1441, -3]) {
      write({ queue_prune_minutes: bad });
      expect(() => loadLimits(dir, v)).toThrow(/queue_prune_minutes/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
