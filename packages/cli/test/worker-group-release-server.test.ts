/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The release lane's drain against a real server: a release cut off by a
// drain becomes eligible again without a person and resumes under the next
// worker (same state folder), whose agent checks the outside steps and does
// only what is missing; a claim delayed past its interruption, or applied with
// its answer lost, cannot hold the group.

import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Stop } from "../src/host-stop.ts";
import { runGroupReleases } from "../src/worker-group-release-run.ts";
import { fileRecords } from "../src/worker-release-record.ts";
import { outside, releasing, resolveRunbook, verifier } from "./worker-release-server-support.ts";

setDefaultTimeout(60_000);

type Json = Record<string, unknown>;
type Agent = (prompt: string, cancel: Promise<string>) => Promise<{ text: string }>;

const B = { graceMs: 300, cancelWaitMs: 100, reportMs: 200 };
const MARGIN = 500;
const never = new Promise<never>(() => {});

const made: string[] = [];
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});
function config(): string {
  const c = mkdtempSync(join(tmpdir(), "hmu-release-server-"));
  made.push(c);
  return c;
}

type Stand = Awaited<ReturnType<typeof releasing>>;

/** One worker's release lane on state folder `c`, under `stop`. */
async function worker(c: string, s: Stand, agent: Agent, stop = new Stop(false)) {
  const log: string[] = [];
  const n = await runGroupReleases(
    s.front.client,
    c,
    () => undefined,
    stop,
    (l) => log.push(l),
    {
      bounds: B,
      agent: (prompt, _t, cancel) => agent(prompt, cancel),
      resolve: resolveRunbook,
    },
  );
  return { n, log: log.join("\n") };
}

const isClaim = (e: { path: string }) => e.path.endsWith("/release/start");
const isReport = (e: { path: string }) => e.path.endsWith("/release");

test("c7: a drained release whose interrupted report got a 500 resumes under the next worker with checks, no person", async () => {
  const s = await releasing();
  const c = config();
  const out = outside();
  s.front.failInterrupted = 1;
  const stop = new Stop(false);
  let drainAt = 0;
  const first = await worker(
    c,
    s,
    () => {
      out.make("tag");
      out.make("github-release");
      drainAt = Date.now();
      stop.drain();
      return never; // stuck, deaf to its cancel
    },
    stop,
  );
  expect(Date.now() - drainAt).toBeLessThan(B.graceMs + B.cancelWaitMs + B.reportMs + MARGIN);
  expect(first.log).toContain("the release of shop g1 was interrupted by the drain");
  expect(s.front.log.filter(isReport)).toMatchObject([{ status: 500 }]);
  expect(fileRecords(c).list()).toMatchObject([{ code: "g1", attempt: 1 }]);
  expect(await s.jobs()).toEqual([]);
  // The next worker on the same state folder: its first pass sends the record first.
  const from = s.front.log.length;
  const prompts: string[] = [];
  await worker(c, s, verifier(out, prompts));
  const second = s.front.log.slice(from);
  expect(second.map((e) => e.path.split("/").at(-1))).toEqual([
    "release",
    "group-release-jobs",
    "start",
    "release",
  ]);
  expect(second[0]).toMatchObject({
    body: { attempt: 1, interrupted: true },
    answer: { applied: true, state: "releasing" },
  });
  // Releasing with a free claim and the next attempt, listed again without a person's retry.
  expect((second[1]?.answer as Json).items).toMatchObject([{ code: "g1", attempt: 2 }]);
  expect(second[2]).toMatchObject({ body: { attempt: 2 }, answer: { applied: true } });
  expect(prompts[0]).toContain("This is attempt 2");
  expect(prompts[0]).toContain("check its outside state");
  expect([out.count("tag"), out.count("github-release"), out.count("binaries")]).toEqual([1, 1, 1]);
  const g = await s.group();
  expect(g.state).toBe("done");
  expect(g.release_steps).toMatchObject([
    { name: "tag", detail: "already done, checked outside" },
    { name: "github-release", detail: "already done, checked outside" },
    { name: "binaries", detail: "made" },
  ]);
  expect(fileRecords(c).list()).toEqual([]);
});

test("c8: a claim held in flight at the drain is fenced by the interrupted report; the next worker claims attempt 2", async () => {
  const s = await releasing();
  const c = config();
  const out = outside();
  let open: () => void = () => {};
  s.front.hold = new Promise((r) => {
    open = r;
  });
  const stop = new Stop(false);
  let drainAt = 0;
  s.front.onClaim = () => {
    drainAt = Date.now();
    stop.drain();
  };
  let ran = 0;
  await worker(
    c,
    s,
    async () => {
      ran += 1;
      return { text: "{}" };
    },
    stop,
  );
  expect(Date.now() - drainAt).toBeLessThan(B.reportMs + MARGIN);
  expect(ran).toBe(0);
  // The interrupted report reached the server and was answered first: the record went.
  expect(s.front.log.filter(isReport)).toMatchObject([
    { body: { attempt: 1, interrupted: true }, answer: { applied: true, state: "releasing" } },
  ]);
  expect(fileRecords(c).list()).toEqual([]);
  // Now the held claim goes through: the server refuses it.
  s.front.onClaim = () => {};
  const answered = new Promise<void>((r) => {
    s.front.afterClaim = r;
  });
  open();
  await answered;
  expect(s.front.log.filter(isClaim)).toMatchObject([
    { body: { attempt: 1 }, answer: { applied: false } },
  ]);
  expect((await s.group()).state).toBe("releasing");
  expect(await s.jobs()).toMatchObject([{ code: "g1", attempt: 2 }]);
  s.front.hold = undefined;
  s.front.afterClaim = () => {};
  const prompts: string[] = [];
  await worker(c, s, verifier(out, prompts));
  expect(s.front.log.filter(isClaim).map((e) => e.body)).toEqual([{ attempt: 1 }, { attempt: 2 }]);
  expect(prompts[0]).toContain("This is attempt 2");
  expect((await s.group()).state).toBe("done");
});

test("c9: a claim applied with its answer lost at the drain is freed by the interrupted report; the next worker claims again", async () => {
  const s = await releasing();
  const c = config();
  const out = outside();
  const stop = new Stop(false);
  s.front.loseClaimAnswers = true;
  s.front.afterClaim = () => stop.drain();
  await worker(c, s, () => never, stop);
  expect(s.front.log.filter(isClaim)).toMatchObject([
    { body: { attempt: 1 }, answer: { applied: true } },
  ]);
  expect(s.front.log.filter(isReport)).toMatchObject([
    { body: { attempt: 1, interrupted: true }, answer: { applied: true, state: "releasing" } },
  ]);
  expect(fileRecords(c).list()).toEqual([]);
  expect(await s.jobs()).toMatchObject([{ code: "g1", attempt: 2 }]);
  s.front.loseClaimAnswers = false;
  s.front.afterClaim = () => {};
  await worker(c, s, verifier(out, []));
  expect(s.front.log.filter(isClaim).map((e) => e.body)).toEqual([{ attempt: 1 }, { attempt: 2 }]);
  expect((await s.group()).state).toBe("done");
});
