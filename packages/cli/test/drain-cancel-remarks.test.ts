/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What a drain does not wait for: a Git command that holds the preparation of a
// Run (the Run is kept to begin again), a connection check waiting for its take
// or for the catalog, an intake take (asked once more under the stop never; its
// key is kept for the next worker), and a group reviewer or grouper (its agent
// ends, none starts for the next attempt or batch, nothing is decided).

import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Client, ClientError } from "@hitmeup/client";
import { laneStop, Stop } from "../src/host-stop.ts";
import { serveChecks } from "../src/worker-chat.ts";
import { groupLane } from "../src/worker-group-lane.ts";
import { serveGroupReviews } from "../src/worker-group-review.ts";
import { runGroupReviews } from "../src/worker-group-review-run.ts";
import { serveGroupers } from "../src/worker-grouper.ts";
import { runGroupers } from "../src/worker-grouper-run.ts";
import { serveIntakes } from "../src/worker-intake.ts";
import { stateDir } from "../src/worker-state.ts";
import { handoffOf } from "./runner-end-kinds-support.ts";
import {
  alive,
  endsOf,
  keptOf,
  killAll,
  type Machine,
  machine,
  program,
  starts,
  until,
  worker,
} from "./runner-plan-recover-support.ts";

afterEach(killAll);

const HUNG = Symbol("hung");
/** What `p` gives, or HUNG when it is not done within `ms`: the thing the drain must not wait for. */
const within = <T>(p: Promise<T>, ms = 3000) => Promise.race([p, Bun.sleep(ms).then(() => HUNG)]);

const held = () => new Promise<never>(() => {});

type Call = [string, string];

/** A client whose every call is noted and never answered. */
function holding(calls: Call[]): Client {
  return {
    call: (method: string, path: string) => {
      calls.push([method, path]);
      return held();
    },
  } as unknown as Client;
}

/** A client whose calls are noted and answered by `answer`. */
function client(calls: Call[], answer: (method: string, path: string, body: unknown) => unknown) {
  return {
    call: (method: string, path: string, o?: { body?: unknown }) => {
      calls.push([method, path]);
      return Promise.resolve().then(() => answer(method, path, o?.body));
    },
  } as unknown as Client;
}

/**
 * A `git` first in PATH whose `command` (a Git subcommand) holds for minutes: it notes its pid
 * in `git-pid` and makes `git-held`. The function returned puts PATH back.
 */
function holdGit(m: Machine, command: string): () => void {
  const bin = join(m.dir, "bin");
  mkdirSync(bin);
  const real = Bun.which("git") as string;
  writeFileSync(
    join(bin, "git"),
    `#!/bin/sh\nfor a in "$@"; do\n  if [ "$a" = ${command} ]; then echo $$ > '${m.dir}/git-pid'; touch '${m.dir}/git-held'; exec sleep 300; fi\ndone\nexec '${real}' "$@"\n`,
    { mode: 0o755 },
  );
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path ?? ""}`;
  return () => {
    process.env.PATH = path;
  };
}

/** Take Run `h` on a worker whose Git `command` holds, and drain it: what the pass returned (or HUNG). */
async function drainedWhileHeld(m: Machine, h: Record<string, unknown>, command: string) {
  const restore = holdGit(m, command);
  try {
    const w = worker(m);
    const done = w.as(() => w.r.take(h, performance.now(), () => {}));
    await until(() => existsSync(join(m.dir, "git-held")));
    w.stop.handOver();
    // The worker does not wait for the command that holds.
    const out = await within(done);
    w.close();
    return out;
  } finally {
    restore();
  }
}

test("a drain while the Run's Git command holds ends that command and the Run at once: no agent starts, no end is sent, the Run is kept to begin again", async () => {
  const m = machine();
  program(m, "first", "exit 9");
  const h = {
    ...handoffOf("S1", "shape", []),
    request: { id: "R1", name: "web", code: "web", title: "Site", text: "a site" },
  };
  expect(await drainedWhileHeld(m, h, "rev-parse")).toBe("quit");
  const pid = Number(readFileSync(join(m.dir, "git-pid"), "utf8"));
  await until(() => !alive(pid));
  expect(starts(m)).toEqual([]);
  expect(endsOf(m)).toEqual([]);
  // The record stays, with no end, marked for the next worker to begin the Run again.
  const k = keptOf(m);
  expect(k?.end).toBeNull();
  expect(k?.restart).toBe(true);
});

// A build Run's preparation is its own: the checkout of its folder (`git init` of the copy of the
// base; a base that is no local repository is fetched first, by the same cancelled commands).
test("a drain while a build Run's checkout holds ends the command and the Run at once; the next worker begins the Run again", async () => {
  const m = machine();
  program(m, "first", "echo new > new.txt");
  const h = handoffOf("B1", "build", []);
  h.ticket = { ...(h.ticket as object), id: "T1" };
  expect(await drainedWhileHeld(m, h, "init")).toBe("quit");
  const pid = Number(readFileSync(join(m.dir, "git-pid"), "utf8"));
  await until(() => !alive(pid));
  // No agent started and no end was sent: the Run is kept, with no end, to begin again.
  expect(starts(m)).toEqual([]);
  expect(endsOf(m)).toEqual([]);
  const k = keptOf(m);
  expect(k?.end).toBeNull();
  expect(k?.restart).toBe(true);
  // The next worker (its Git is whole) takes the kept Run: its agent starts once, in one end.
  const w2 = worker(m);
  expect(await w2.as(() => w2.r.take(h, performance.now(), () => {}))).toBe("ran");
  w2.close();
  expect(starts(m)).toEqual(["first"]);
  expect(endsOf(m)).toHaveLength(1);
});

test("a drain ends a check lane that waits for its take", async () => {
  using worker = new Stop(false);
  const calls: Call[] = [];
  const c = holding(calls);
  const done = serveChecks(c, "/nonexistent", worker);
  await until(() => calls.length === 1);
  worker.drain();
  expect(await within(done)).toBe(0);
  expect(calls).toEqual([["POST", "/v1/worker/agent-checks/take"]]);
});

test("a drain ends a check lane that waits for the catalog after its take: no probe starts", async () => {
  using worker = new Stop(false);
  const calls: Call[] = [];
  const c = client(calls, (_m, path) =>
    path.endsWith("/take") ? { check: { id: "k1", agent: "a", digest: "d" } } : held(),
  );
  const done = serveChecks(c, "/nonexistent", worker);
  await until(() => calls.length === 2);
  worker.drain();
  expect(await within(done)).toBe(0);
  // Nothing was reported: the check is left to the server, which ends it unanswered.
  expect(calls.map(([m]) => m)).toEqual(["POST", "GET"]);
});

/** A config folder for the intake tests (its state folder keeps the take key). */
const configOf = () => mkdtempSync(join(tmpdir(), "hmu-intake-"));
const keyFile = (config: string) => join(stateDir(config), "intake-take.json");

test("a drain while an intake take holds ends the lane at once and keeps the take key for the next worker", async () => {
  const config = configOf();
  using w = new Stop(false);
  const [own, unlink] = laneStop(w, "stop");
  const keys: string[] = [];
  const calls: Call[] = [];
  const c = {
    call: (m: string, p: string, o?: { body?: { key?: string } }) => {
      calls.push([m, p]);
      keys.push(o?.body?.key ?? "");
      return held();
    },
  } as unknown as Client;
  const done = serveIntakes(c, config, () => undefined, own);
  await until(() => calls.length === 1);
  w.drain();
  expect(await within(done)).toBe(0);
  unlink();
  expect(calls).toHaveLength(1);
  // The key is in a file of the worker's state: the next worker asks under it and finds the take.
  expect((JSON.parse(readFileSync(keyFile(config), "utf8")) as { key: string }).key).toBe(
    keys[0] as string,
  );
  const next: string[] = [];
  const c2 = client([], (_m, _p, body) => {
    next.push((body as { key: string }).key);
    return null;
  });
  expect(await serveIntakes(c2, config, () => undefined)).toBe(0);
  expect(next).toEqual([keys[0] as string]);
  // Answered: the key is done.
  expect(existsSync(keyFile(config))).toBe(false);
});

test("an intake take whose reply fails as the stop is set is not sent again; its key stays", async () => {
  const config = configOf();
  using w = new Stop(false);
  const [own, unlink] = laneStop(w, "stop");
  const calls: Call[] = [];
  const c = client(calls, () => {
    w.drain();
    throw ClientError.transport("reset");
  });
  expect(await within(serveIntakes(c, config, () => undefined, own))).toBe(0);
  unlink();
  expect(calls).toEqual([["POST", "/v1/worker/intakes/take"]]);
  expect(existsSync(keyFile(config))).toBe(true);
});

const reviewJob = (code: string) => ({
  project: "shop",
  project_id: "p1",
  code,
  branch: "b",
  head: "h",
  diff: "d",
  requests: [],
  tickets: [],
});

test("a drain ends the agent of a group reviewer and starts no other: no attempt, no group, no verdict", async () => {
  using w = new Stop(false);
  const calls: Call[] = [];
  const c = client(calls, () => ({ items: [reviewJob("g1"), reviewJob("g2")] }));
  const lane = groupLane(w);
  let runs = 0;
  // An agent that holds until the lane's cancel ends it, as the chat agent does.
  const run = async () => {
    runs += 1;
    await lane.cancel;
    return { text: "", failed: "the worker stopped" };
  };
  const served = serveGroupReviews(c, run, () => {}, lane.stopped);
  await until(() => runs === 1);
  w.drain();
  expect(await within(lane.until(served))).toBeUndefined();
  expect(await served).toBe(0);
  lane.end();
  expect(runs).toBe(1);
  expect(calls).toEqual([["GET", "/v1/worker/group-review-jobs"]]);
});

test("a drain ends the agent of a grouper and starts no other: no attempt, no batch, no fallback", async () => {
  using w = new Stop(false);
  const calls: Call[] = [];
  const job = (batch: string) => ({
    project: "shop",
    project_id: "p1",
    batch,
    max_issues: 5,
    issues: [],
  });
  const c = client(calls, () => ({ items: [job("b1"), job("b2")] }));
  const lane = groupLane(w);
  let runs = 0;
  const run = async () => {
    runs += 1;
    await lane.cancel;
    return { text: "", failed: "the worker stopped" };
  };
  const served = serveGroupers(c, run, () => {}, lane.stopped);
  await until(() => runs === 1);
  w.drain();
  expect(await within(lane.until(served))).toBeUndefined();
  expect(await served).toBe(0);
  lane.end();
  expect(runs).toBe(1);
  expect(calls).toEqual([["GET", "/v1/worker/group-jobs"]]);
});

test("a drain ends the group lanes that wait for the server's list of jobs", async () => {
  using w = new Stop(false);
  const calls: Call[] = [];
  const c = holding(calls);
  const reviews = runGroupReviews(
    c,
    "/nonexistent",
    () => undefined,
    w,
    () => {},
  );
  const groupers = runGroupers(
    c,
    "/nonexistent",
    () => undefined,
    w,
    () => {},
  );
  await until(() => calls.length === 2);
  w.drain();
  expect(await within(reviews)).toBe(0);
  expect(await within(groupers)).toBe(0);
});
