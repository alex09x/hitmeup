/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `hmu worker drain --full` reaching its limit (drain_timeout_minutes, 10 by
// default) on the worker's own fake clock (the server's is left alone): with
// ACP agents, which cannot be adopted, the long build Run and the Ticket
// review still running are preserved (no end sent), no claim of any kind
// starts after the limit, the worker logs one line about the limit and exits,
// and a new worker resumes both in their folders and delivers the review's
// verdict with its kept end key. With a stream-json build agent the Run is
// handed over at the limit instead, its agent running on.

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
  handoverRecords,
  type Json,
  keptRuns,
  linesOf,
  pointWorker,
  requestDrain,
  until,
  worker,
} from "./worker-drain-support.ts";
import { setup, show, team, total } from "./worker-team-support.ts";

setDefaultTimeout(400_000);

const LIMIT_MS = 10 * 60_000;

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

/** A script that notes its start and pid in `<name>.log` and `<name>.pid`, then waits for `go` (up to 60 s). */
const slow = (h: Harness, name: string, last: string[]) => [
  `echo start >> '${h.dir}/${name}.log'`,
  `echo $$ > '${h.dir}/${name}.pid'`,
  "i=0",
  `while [ ! -f '${h.dir}/go' ] && [ $i -lt 1200 ]; do sleep 0.05; i=$((i+1)); done`,
  ...last,
];

const pidOf = (h: Harness, name: string): number => {
  const pid = Number(readFileSync(join(h.dir, `${name}.pid`), "utf8").trim());
  pids.push(pid);
  return pid;
};

const limitLines = (said: string) => said.split("\n").filter((l) => l.includes("limit"));

test("c11/c14/c16/c17: at the limit an ACP build and a Ticket review are preserved, nothing is claimed, one line is logged, and a new worker delivers the review", async () => {
  const h = await Harness.start();
  const origin = await setup(h);
  await team(h, "shop", origin, true);
  await total(h, 2);
  const revs = { zero: await drafted(h, "zero"), one: await drafted(h, "one") };
  await accept(h, "zero", revs.zero);
  // Real time: zero is built and waits for its review.
  expect(await h.runRealTime(["worker", "run", "--once"])).toBe(0);
  h.out.take();
  h.err.take();
  expect(String((await show(h, "shop", "ticket", "zero#1")).state)).toBe("review");
  agent(
    h.dir,
    "build",
    slow(h, "build", ["printf 'worker acceptance\\n' > delivered.txt"]).join("\n"),
  );
  agent(
    h.dir,
    "review",
    slow(h, "review", [
      "test \"$(cat delivered.txt)\" = 'worker acceptance' || exit 31",
      `printf '%s' '{"criteria":[{"id":"c1","outcome":"met"}]}' > "$HMU_RUN_VERDICT"`,
    ]).join("\n"),
  );
  await accept(h, "one", revs.one);
  const s = sniffer(h.srv.url);
  const server = pointWorker(h, s.url);
  const ahead = { ms: 0 };
  const w1 = worker(h, undefined, ahead);
  try {
    await until("the build", () => linesOf(join(h.dir, "build.log")).length === 1, 120_000);
    await until("the review", () => linesOf(join(h.dir, "review.log")).length === 1, 120_000);
    await until("their pids", () => linesOf(join(h.dir, "review.pid")).length === 1);
    await until("their pids", () => linesOf(join(h.dir, "build.pid")).length === 1);
    const [build, review] = [pidOf(h, "build"), pidOf(h, "review")];
    requestDrain(h, true);
    await until("the wait", () => w1.said().includes("draining (--full):"), 10_000);
    // Within the limit nothing is handed over or preserved.
    await Bun.sleep(1500);
    expect(w1.ended()).toBe(false);
    expect(w1.said()).not.toMatch(/^(handed over|preserved):/m);
    // The limit, on the worker's clock alone.
    const atLimit = Date.now();
    ahead.ms += LIMIT_MS;
    await Promise.race([w1.done, Bun.sleep(15_000)]);
    expect(w1.ended()).toBe(true);
    // c17: one line about the limit.
    expect(limitLines(w1.said())).toEqual([
      "drain limit reached: 10 minutes (drain_timeout_minutes) passed; 2 Runs still in flight are handed over, preserved or stopped and the worker exits",
    ]);
    // c11: the long ACP Run is preserved: its agent stopped, no end sent.
    const buildId = drainedId(w1.said(), "preserved", "build");
    // c14: so is the review still running.
    const reviewId = drainedId(w1.said(), "preserved", "review");
    await until("the agents' end", () => !alive(build) && !alive(review), 10_000);
    const sent = (id: string) =>
      endsOf(s.requests()).filter(([p]) => p.includes(`/runs/${id}/end`));
    expect(sent(buildId)).toEqual([]);
    expect(sent(reviewId)).toEqual([]);
    const kept = keptRuns(h);
    expect(kept.get(buildId)?.end).toBeNull();
    expect(kept.get(reviewId)?.end).toBeNull();
    // c16: no claim of any kind started after the limit.
    expect(claims(s.since(atLimit))).toEqual([]);

    // c14: a new worker resumes the review in its folder and delivers its verdict with the kept end key.
    writeFileSync(join(h.dir, "go"), "");
    const w2 = worker(h);
    try {
      await until("the review's verdict", () => sent(reviewId).length > 0, 120_000);
      const [, end] = sent(reviewId)[0] as [string, Json];
      expect(end.failed).toBeUndefined();
      expect(JSON.stringify(end.review)).toContain('"met"');
      expect(end.key).toBe(kept.get(reviewId)?.end_key);
      // And the build, resumed in its folder, is delivered too.
      await until("the build's end", () => sent(buildId).length > 0, 120_000);
      const [, built] = sent(buildId)[0] as [string, Json];
      expect(built.failed).toBeUndefined();
      expect(built.key).toBe(kept.get(buildId)?.end_key);
    } finally {
      w2.stop.trigger();
      await w2.done.catch(() => {});
    }
  } finally {
    writeFileSync(join(h.dir, "go"), "");
    w1.stop.trigger();
    await w1.done.catch(() => {});
    pointWorker(h, server);
    s.stop();
  }
});

test("c12/c13: at the limit an adoptable build agent is handed over and the worker exits after handing over its lanes", async () => {
  const h = await Harness.start();
  const origin = await setup(h, { stream: true });
  await team(h, "shop", origin, true);
  const rev = await drafted(h, "one");
  agent(
    h.dir,
    "build",
    slow(h, "build", ["printf 'worker acceptance\\n' > delivered.txt"]).join("\n"),
  );
  await accept(h, "one", rev);
  const s = sniffer(h.srv.url);
  const server = pointWorker(h, s.url);
  const ahead = { ms: 0 };
  const w = worker(h, undefined, ahead);
  try {
    await until("the build", () => linesOf(join(h.dir, "build.pid")).length === 1, 120_000);
    const pid = pidOf(h, "build");
    requestDrain(h, true);
    await until("the wait", () => w.said().includes("draining (--full):"), 10_000);
    await Bun.sleep(1000);
    expect(w.ended()).toBe(false);
    ahead.ms += LIMIT_MS;
    await Promise.race([w.done, Bun.sleep(15_000)]);
    // c13: the worker exits once it handed over its lanes.
    expect(w.ended()).toBe(true);
    expect(limitLines(w.said())).toHaveLength(1);
    // c12: the Run is handed over: its agent runs on, named by a handover record, no end sent.
    const id = drainedId(w.said(), "handed over", "build");
    expect(w.said().indexOf("drain limit reached")).toBeLessThan(w.said().indexOf("handed over:"));
    expect(w.said()).toContain("draining ended: 1 Runs handed over, preserved or stopped");
    expect(alive(pid)).toBe(true);
    expect(handoverRecords(h).filter(([, r]) => r.run === id)).toHaveLength(1);
    expect(keptRuns(h).get(id)?.end).toBeNull();
    expect(endsOf(s.requests()).filter(([p]) => p.includes(`/runs/${id}/end`))).toEqual([]);
  } finally {
    writeFileSync(join(h.dir, "go"), "");
    w.stop.trigger();
    await w.done.catch(() => {});
    pointWorker(h, server);
    s.stop();
  }
});
