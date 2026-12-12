/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The replay of a review claim made before `hmu worker drain --full`, through
// the worker's scheduler: a Ticket review's claim gets no answer (the server
// cannot be reached), so the review lane keeps it and the scheduler starts the
// lane again in recovery mode (`replay_only` claims). During the wait, while a
// build Run is waited for, the scheduler starts that lane as a plain lane: its
// replay is a plain claim with the same key, the review Run is made and its
// verdict is sent while the build still runs.

import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Harness } from "./harness.ts";
import { alive } from "./runner-preserve-support.ts";
import { endsOf } from "./runner-resume-support.ts";
import { agent } from "./runner-support.ts";
import { sniffer } from "./sniffer-support.ts";
import {
  accept,
  drafted,
  type Json,
  linesOf,
  pointWorker,
  requestDrain,
  until,
  worker,
} from "./worker-drain-support.ts";
import { setup, team, total } from "./worker-team-support.ts";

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

/** The agents: the first build waits for `fast-go`, the next for `go`; a review does its work at once. */
function agents(h: Harness): void {
  const d = h.dir;
  agent(
    d,
    "build",
    [
      `if [ -n "$HMU_PLAN_REVIEW_RESULT" ]; then printf 'worker acceptance\\n' > delivered.txt; exit 0; fi`,
      `echo start >> '${d}/builds.log'`,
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
      `printf '%s' '{"criteria":[{"id":"c1","outcome":"met"}]}' > "$HMU_RUN_VERDICT"`,
    ].join("\n"),
  );
}

/** The Run claims (`/runs/claim`, builds and Ticket reviews) among the requests, with their time order kept. */
const runClaims = (lines: string[]) =>
  lines.filter((l) => /^POST \S*\/runs\/claim\S* HTTP\//.test(l));

/** The keys of the Run claims among `requests`, plain ones or `replay_only` ones. */
function claimKeys(requests: [string, string, string][], replay: boolean): unknown[] {
  return requests
    .filter(([m, p]) => m === "POST" && /\/runs\/claim/.test(p))
    .filter(([, p]) => p.includes("replay_only") === replay)
    .map(([, , b]) => (JSON.parse(b) as Json).key);
}

test("c5: during a --full wait the scheduler replays a review claim made before the request with a plain claim, and its verdict is sent", async () => {
  const h = await Harness.start();
  const origin = await setup(h, { stream: true });
  await team(h, "shop", origin, true);
  await total(h, 3);
  const revs = { zero: await drafted(h, "zero"), one: await drafted(h, "one") };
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
    for (const n of [1, 2])
      pids.push(Number(readFileSync(join(h.dir, `build-${n}.pid`), "utf8").trim()));
    const second = pids[1] as number;
    // The server cannot be reached for a Run claim: the first build's Ticket, once built,
    // waits for review, and its review claim gets no answer. The lane keeps the claim,
    // and the scheduler starts it again in recovery mode: its replays are `replay_only`.
    s.cut("/runs/claim");
    writeFileSync(join(h.dir, "fast-go"), "");
    await until(
      "a recovery replay of the review claim",
      () => runClaims(s.since(0)).some((l) => l.includes("replay_only")),
      120_000,
    );
    requestDrain(h, true);
    await until("the wait", () => w.said().includes("draining (--full):"), 10_000);
    const held = Date.now();
    // The claims kept before the request (one per lane of the reviewer that tried to claim
    // the review): the keys their recovery replays carry.
    const replayed = new Set(claimKeys(s.requests(), true));
    expect(replayed.size).toBeGreaterThan(0);
    const count = (key: unknown, replay: boolean) =>
      claimKeys(s.requests(), replay).filter((k) => k === key).length;
    const plainAtHeld = new Map([...replayed].map((k) => [k, count(k, false)]));
    // During the wait the scheduler starts the review lane as a plain lane: a plain claim.
    await until(
      "a plain replay during the wait",
      () => runClaims(s.since(held)).some((l) => !l.includes("replay_only")),
      120_000,
    );
    const from = Date.now();
    s.cut(undefined);
    const reviewEnds = () =>
      endsOf(s.requests()).filter(([p, b]) => p.includes("/runs/") && b.review !== undefined);
    await until("the review's verdict", () => reviewEnds().length > 0, 120_000);
    const [, verdict] = reviewEnds()[0] as [string, Json];
    expect(JSON.stringify(verdict.review)).toContain('"met"');
    // Every Run claim since then was plain. The replays during the wait are plain claims
    // with the keys of the claims kept before the request, and no new key was replayed.
    const after = runClaims(s.since(from));
    expect(after.length).toBeGreaterThan(0);
    expect(after.filter((l) => l.includes("replay_only"))).toEqual([]);
    const rose = [...replayed].filter((k) => count(k, false) > (plainAtHeld.get(k) ?? 0));
    expect(rose.length).toBeGreaterThan(0);
    expect(new Set(claimKeys(s.requests(), true))).toEqual(replayed);
    expect(linesOf(join(h.dir, "reviews.log"))).toEqual(["start"]);
    // The build is still waited for meanwhile.
    expect(alive(second)).toBe(true);
    expect(w.ended()).toBe(false);
    writeFileSync(join(h.dir, "go"), "");
    await until("the worker's end", () => w.ended(), 120_000);
    expect(w.said()).toContain("drain wait over: no long Run is left to wait for");
  } finally {
    s.cut(undefined);
    writeFileSync(join(h.dir, "fast-go"), "");
    writeFileSync(join(h.dir, "go"), "");
    w.stop.trigger();
    await w.done.catch(() => {});
    pointWorker(h, server);
    s.stop();
  }
});
