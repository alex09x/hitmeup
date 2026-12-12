/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A rollout with `hmu worker drain --full` while two build Runs are in flight
// (stream-json agents of the catalog) and well within the limit: the worker
// waits for both and delivers them, never hands them over; the first one's
// Ticket, waiting for review once it is built, gets a review Run (a plain
// claim after the request) whose verdict is sent while the other build still
// runs; a Ticket Ready to build, a Request waiting to be shaped, and a lead
// Run and a plan lead Run waiting to be claimed (the sniffer answers their
// claims with work) start no agent, and the lead work is not even claimed;
// once the last build ends the worker exits.

import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { planLeadHandoff } from "./full-drain-support.ts";
import { Harness } from "./harness.ts";
import { ok } from "./hosting.ts";
import { leadHandoff } from "./runner-lead-support.ts";
import { alive } from "./runner-preserve-support.ts";
import { endsOf } from "./runner-resume-support.ts";
import { agent } from "./runner-support.ts";
import { sniffer } from "./sniffer-support.ts";
import {
  accept,
  claims,
  drafted,
  type Json,
  linesOf,
  pointWorker,
  requestDrain,
  until,
  worker,
} from "./worker-drain-support.ts";
import { setup, show, team, total } from "./worker-team-support.ts";

setDefaultTimeout(400_000);

const pids: number[] = [];
afterEach(() => {
  for (const p of pids.splice(0)) {
    try {
      process.kill(p, "SIGKILL");
    } catch {
      // Gone already.
    }
  }
});

const state = async (h: Harness, ticket: string) =>
  String((await show(h, "shop", "ticket", ticket)).state);

/**
 * The agents, each noting its starts: the first build waits for `fast-go`,
 * the next ones for `go`; a plan review (run by the build script) does what it
 * did before; a review and a shape do their work at once.
 */
function agents(h: Harness): void {
  const d = h.dir;
  agent(
    d,
    "build",
    [
      `if [ -n "$HMU_PLAN_REVIEW_RESULT" ]; then printf 'worker acceptance\\n' > delivered.txt; exit 0; fi`,
      `echo start >> '${d}/builds.log'`,
      // The first build is the one that makes this folder first (mkdir is atomic).
      `if mkdir '${d}/first-build' 2>/dev/null; then n=1; else n=2; fi`,
      `echo $$ > '${d}/build-'$n'.pid'`,
      `gate='${d}/go'; [ "$n" = 1 ] && gate='${d}/fast-go'`,
      "i=0",
      `while [ ! -f "$gate" ] && [ $i -lt 1200 ]; do sleep 0.05; i=$((i+1)); done`,
      "printf 'worker acceptance\\n' > delivered.txt",
    ].join("\n"),
  );
  agent(
    d,
    "review",
    [
      `echo start >> '${d}/reviews.log'`,
      "test \"$(cat delivered.txt)\" = 'worker acceptance' || exit 31",
      `printf '%s' '{"criteria":[{"id":"c1","outcome":"met"}]}' > "$HMU_RUN_VERDICT"`,
    ].join("\n"),
  );
  agent(
    d,
    "shape",
    [
      `echo start >> '${d}/shapes.log'`,
      `printf '%s' '{"kind":"draft","spec":"Deliver one file.","assumptions":[],"tickets":[{"title":"Deliver file","criteria":["delivered.txt contains worker acceptance"],"profile":"web"}]}' > "$HMU_SHAPE_RESULT"`,
    ].join("\n"),
  );
}

/** The pid build number `n` noted. */
function buildPid(h: Harness, n: number): number {
  const pid = Number(readFileSync(join(h.dir, `build-${n}.pid`), "utf8").trim());
  pids.push(pid);
  return pid;
}

test("c1/c2/c9: a --full drain waits for its builds, a review runs and is delivered meanwhile, and no long agent starts", async () => {
  const h = await Harness.start();
  const origin = await setup(h, { stream: true });
  await team(h, "shop", origin, true);
  await total(h, 3);
  const revs = {
    zero: await drafted(h, "zero"),
    one: await drafted(h, "one"),
    three: await drafted(h, "three"),
  };
  agents(h);
  await accept(h, "zero", revs.zero);
  await accept(h, "one", revs.one);
  const s = sniffer(h.srv.url);
  const server = pointWorker(h, s.url);
  const w = worker(h);
  const builds = join(h.dir, "builds.log");
  try {
    await until("both builds", () => linesOf(builds).length === 2, 120_000);
    await until("their pids", () => existsSync(join(h.dir, "build-2.pid")));
    buildPid(h, 1);
    const second = buildPid(h, 2);
    const shapes = linesOf(join(h.dir, "shapes.log")).length;
    const asked = requestDrain(h, true);
    await until("the wait", () => w.said().includes("draining (--full):"), 10_000);
    // c9: while it waits, a Ticket becomes Ready and a Request waits to be shaped (so the
    // Coordinator's role is ready), and a lead Run and a plan lead Run wait to be claimed:
    // the server would answer their claims with work.
    s.answer("/lead-runs/claim", leadHandoff());
    s.answer("/plan-leads/claim", planLeadHandoff());
    await accept(h, "three", revs.three);
    await ok(h, ["-p", "shop", "request", "new", "#dev", "Deliver one file", "--code", "four"]);

    // c2: the first build ends; its Ticket waits for review and gets a review Run with a
    // plain claim made after the request, whose verdict is sent while the other build runs.
    writeFileSync(join(h.dir, "fast-go"), "");
    const reviewEnds = () =>
      endsOf(s.requests()).filter(([p, b]) => p.includes("/runs/") && b.review !== undefined);
    await until("the review's verdict", () => reviewEnds().length > 0, 120_000);
    const [, verdict] = reviewEnds()[0] as [string, Json];
    expect(JSON.stringify(verdict.review)).toContain('"met"');
    const after = claims(s.since(asked));
    expect(after.length).toBeGreaterThan(0);
    expect(after.filter((l) => l.includes("replay_only"))).toEqual([]);
    expect(alive(second)).toBe(true);
    expect(w.ended()).toBe(false);
    const buildEnds = () =>
      endsOf(s.requests()).filter(([p, b]) => p.includes("/runs/") && b.result !== undefined);
    expect(buildEnds()).toHaveLength(1);

    // c9: no agent of a build, a shape, a lead or a plan lead (the Coordinator's agent) started
    // during the wait, though work waits for each; the lead work was not even claimed.
    await Bun.sleep(1500);
    expect(linesOf(builds)).toEqual(["start", "start"]);
    expect(linesOf(join(h.dir, "shapes.log"))).toHaveLength(shapes);
    expect(await state(h, "three#1")).toBe("ready");
    expect(claims(s.since(asked)).filter((l) => /\/(lead-runs|plan-leads)\/claim/.test(l))).toEqual(
      [],
    );

    // c1: the second build ends; it is delivered, not handed over, and the worker exits.
    writeFileSync(join(h.dir, "go"), "");
    await until("the worker's end", () => w.ended(), 120_000);
    expect(w.said()).toContain("drain wait over: no long Run is left to wait for");
    expect(w.said()).not.toMatch(/^(handed over|preserved): \S+ \(build /m);
    expect(w.said()).not.toContain("drain limit reached");
    const ends = buildEnds();
    expect(ends).toHaveLength(2);
    for (const [, end] of ends) {
      expect(end.failed).toBeUndefined();
      expect(String((end.result as Json).head_sha)).toMatch(/^[0-9a-f]{40}$/);
    }
    expect(linesOf(builds)).toEqual(["start", "start"]);
  } finally {
    writeFileSync(join(h.dir, "fast-go"), "");
    writeFileSync(join(h.dir, "go"), "");
    w.stop.trigger();
    await w.done.catch(() => {});
    pointWorker(h, server);
    s.stop();
  }
});
