/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A rollout while a Ticket review runs (a stream-json agent of the catalog),
// another Ticket waits for its review and a third is Ready to build: the
// default drain (no `--full`) hands the review over instead of waiting for it,
// the worker makes no claim call of any kind after the request and starts no
// agent, and a second worker adopts the review and delivers its verdict with
// the kept end key. Under `--full` reviews go on claiming during the wait
// (full-drain-wait-e2e.test.ts).

import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Harness } from "./harness.ts";
import { alive } from "./runner-preserve-support.ts";
import { endsOf } from "./runner-resume-support.ts";
import { agent } from "./runner-support.ts";
import { sniffer } from "./sniffer-support.ts";
import {
  accept,
  claims,
  drafted,
  drainedId,
  type Json,
  keptRuns,
  linesOf,
  pointWorker,
  requestDrain,
  runsOf,
  until,
  worker,
} from "./worker-drain-support.ts";
import { setup, show, team, total } from "./worker-team-support.ts";

setDefaultTimeout(300_000);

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

test("default drain: a Ticket review in flight is handed over, nothing is claimed after the drain request, and a second worker delivers its verdict", async () => {
  const h = await Harness.start();
  const origin = await setup(h, { stream: true });
  await team(h, "shop", origin, true);
  await total(h, 3);
  for (const code of ["zero", "one", "two"]) await drafted(h, code);
  // Planning a later Request can finish an earlier plan review and advance its revision.
  const revs = {
    zero: String((await show(h, "shop", "request", "zero")).rev),
    one: String((await show(h, "shop", "request", "one")).rev),
  };
  // Two Tickets built at once by one pass (a third slot for the plan review of Request two,
  // which a pass also takes before the Tickets): both wait for their review.
  await accept(h, "zero", revs.zero);
  await accept(h, "one", revs.one);
  // Real time: two lanes whose waits moved the server's clock would let each other's lease run out.
  expect(await h.runRealTime(["worker", "run", "--once"])).toBe(0);
  h.out.take();
  h.err.take();
  expect([await state(h, "zero#1"), await state(h, "one#1")]).toEqual(["review", "review"]);
  // From now on every agent start is noted; a review works up to 60 seconds, until `go`.
  const builds = join(h.dir, "builds.log");
  const reviews = join(h.dir, "reviews.log");
  const go = join(h.dir, "go");
  agent(h.dir, "build", `echo start >> '${builds}'\nprintf 'worker acceptance\\n' > delivered.txt`);
  agent(
    h.dir,
    "review",
    [
      `echo start >> '${reviews}'`,
      `echo $$ > '${h.dir}/review.pid'`,
      "i=0",
      `while [ ! -f '${go}' ] && [ $i -lt 1200 ]; do sleep 0.05; i=$((i+1)); done`,
      "test \"$(cat delivered.txt)\" = 'worker acceptance' || exit 31",
      `printf '%s' '{"criteria":[{"id":"c1","outcome":"met"}]}' > "$HMU_RUN_VERDICT"`,
    ].join("\n"),
  );
  // One agent at a time: the worker takes one review, the other review waits.
  await total(h, 1);
  const s = sniffer(h.srv.url);
  const server = pointWorker(h, s.url);
  const w1 = worker(h);
  try {
    await until("a review to start", () => linesOf(reviews).length === 1);
    await until("its pid", () => linesOf(join(h.dir, "review.pid")).length === 1);
    const pid = Number(readFileSync(join(h.dir, "review.pid"), "utf8").trim());
    pids.push(pid);
    // A third Ticket becomes Ready while the worker has no room for it.
    const two = await show(h, "shop", "request", "two");
    await accept(h, "two", String(two.rev));
    await Bun.sleep(1500);
    expect(await state(h, "two#1")).toBe("ready");
    expect([await state(h, "zero#1"), await state(h, "one#1")]).toEqual(["review", "review"]);
    // The agents started so far (the plan reviews of Request two run the build script).
    const agents = () => [linesOf(builds).length, linesOf(reviews).length];
    const before = agents();
    const asked = requestDrain(h);
    await Promise.race([w1.done, Bun.sleep(10_000)]);
    // c9: the review is handed over, not waited for: the worker is gone, its agent runs on.
    expect(w1.ended()).toBe(true);
    expect(Date.now() - asked).toBeLessThan(10_000);
    expect(alive(pid)).toBe(true);
    const id = drainedId(w1.said(), "handed over", "review");
    const k = keptRuns(h).get(id);
    expect(k?.end).toBeNull();
    // c13: with a Ticket Ready and a Ticket waiting for review, no claim call of any kind
    // was made after the request; c14: and no agent started.
    await Bun.sleep(1000);
    expect(claims(s.since(asked))).toEqual([]);
    expect(agents()).toEqual(before);
    expect(linesOf(reviews)).toEqual(["start"]);
    expect(await state(h, "two#1")).toBe("ready");

    // c10: a second worker adopts the review and delivers its verdict, with the kept end key.
    const w2 = worker(h);
    try {
      await until("the adoption", () => w2.said().includes("its agent is adopted in its folder"));
      writeFileSync(go, "");
      const mine = () => endsOf(s.requests()).filter(([p]) => p.includes(`/runs/${id}/end`));
      await until("the review's end", () => mine().length > 0, 120_000);
      const [, end] = mine()[0] as [string, Json];
      expect(end.failed).toBeUndefined();
      expect(end.review).toBeDefined();
      expect(JSON.stringify(end.review)).toContain('"met"');
      expect(end.key).toBe(k?.end_key);
      const review = (
        await Promise.all(
          ["zero#1", "one#1"].map(async (t) => runsOf(await show(h, "shop", "ticket", t))),
        )
      )
        .flat()
        .find((r) => r.id === id);
      expect(review?.purpose).toBe("review");
    } finally {
      w2.stop.trigger();
      await w2.done.catch(() => {});
    }
  } finally {
    writeFileSync(go, "");
    w1.stop.trigger();
    await w1.done.catch(() => {});
    pointWorker(h, server);
    s.stop();
  }
});
