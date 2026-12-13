/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `hmu queue` lands accepted pr_green Tickets in batches (the merge train, no
// Rust counterpart): one claim takes them, their commits are built one on the
// other, one PR carries the head, its checks are awaited once and one push
// moves the base. A Ticket that breaks the checks returns, one that conflicts
// leaves by the rebase Run, a member the base sends back cuts the chain.

import { expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EXIT_OK } from "../src/index.ts";
import { fakeGh } from "./fake-github.ts";
import { Harness } from "./harness.ts";
import {
  batchStand,
  checked,
  landed,
  pushes,
  queue,
  redBase,
  rows,
  states,
  until,
  writer,
} from "./queue-batch-e2e-support.ts";
import { GREEN, info, type Json, lander, setting } from "./queue-green-support.ts";

setDefaultTimeout(240_000);

const SITE = ["site#1", "site#2", "site#3", "site#4"];
const ids = (h: Harness) => rows(h).map((r) => r.id);

test("c1: four accepted Tickets land in one pass: one claim, one PR, one check run, one push, each its own commit in order", async () => {
  const h = await Harness.start();
  const s = await batchStand(h);
  const [status, said] = await queue(h, s.fake);
  expect(status).toBe(EXIT_OK);
  // One result line for the batch, nothing else that tallies it.
  expect(said.split("\n").filter((l) => /landed|returned|back to waiting/.test(l))).toEqual([
    "batch of 4: landed 4, returned 0, rebuilt 0, one check run",
  ]);
  expect(await states(h, SITE)).toEqual(["done", "done", "done", "done"]);
  expect(landed(h, s.fake, s.base)).toEqual(SITE);
  // One claim took all four: one batch, in landing order.
  const lead = ids(h)[0];
  expect(rows(h).map((r) => [r.batch_id, r.batch_pos])).toEqual([0, 1, 2, 3].map((p) => [lead, p]));
  expect(s.fake.pulls.map((p) => p.head)).toEqual([`hitmeup/batch-${lead}`]);
  expect(checked(s.fake)).toHaveLength(1);
  expect(pushes(s.fake)).toBe(1);
  for (const n of SITE)
    expect(((await info(h, n)).github as Json | undefined)?.state).toBe("merged");
  s.fake.stop();
});

test("c2: a Ticket that breaks the checks returns with the failing check's name; the other three land", async () => {
  const h = await Harness.start();
  const s = await batchStand(h, { breaks: ["site-2.txt"] });
  const [status, said] = await queue(h, s.fake);
  expect(status).toBe(EXIT_OK);
  expect(said).toContain("batch of 4: landed 1, returned 1, rebuilt 2");
  const back = await info(h, "site#2");
  expect(back.state).toBe("review");
  expect(back.waits).toBe("person");
  expect(String(back.note)).toContain("lint");
  // The ones after it go to the next round, on the new base.
  expect(await states(h, ["site#1", "site#3", "site#4"])).toEqual(["done", "queue", "queue"]);
  const [again, more] = await queue(h, s.fake);
  expect(again).toBe(EXIT_OK);
  expect(more).toContain("batch of 2: landed 2");
  expect(await states(h, ["site#1", "site#3", "site#4"])).toEqual(["done", "done", "done"]);
  expect(landed(h, s.fake, s.base)).toEqual(["site#1", "site#3", "site#4"]);
  s.fake.stop();
});

test("c2: a Ticket that conflicts with an earlier member leaves by the rebase Run; the other three land in the push", async () => {
  const h = await Harness.start();
  const s = await batchStand(h, { agent: writer({ "site-3": "site-2.txt" }) });
  const [status, said] = await queue(h, s.fake);
  expect(status).toBe(EXIT_OK);
  expect(said).toContain("batch of 4: landed 3, returned 1, rebuilt 0, one check run");
  expect(await states(h, SITE)).toEqual(["done", "done", "ready", "done"]);
  const out = await info(h, "site#3");
  expect(String(out.note)).toContain("A rebase Run was started to resolve the conflict.");
  // Older Git can detect a merge conflict but cannot produce the merge-tree path listing.
  const names = Bun.spawnSync([
    "git",
    "--git-dir",
    s.fake.remote,
    "merge-tree",
    "--write-tree",
    "--name-only",
    "--no-messages",
    "-z",
    s.base,
    s.base,
  ]);
  if (names.exitCode === 129) {
    expect(out.queue_refusal).toBeNull();
  } else {
    expect(names.exitCode).toBe(0);
    expect(out.queue_refusal).toMatchObject({ conflict: [{ files: ["site-2.txt"] }] });
  }
  expect(landed(h, s.fake, s.base)).toEqual(["site#1", "site#2", "site#4"]);
  expect(pushes(s.fake)).toBe(1);
  expect(s.fake.pulls).toHaveLength(1);
  s.fake.stop();
});

test("c3: with queue_batch_max 1 each pass lands one Ticket by itself", async () => {
  const h = await Harness.start();
  const s = await batchStand(h, { n: 2 });
  await setting(h, "queue_batch_max", 1);
  for (const n of ["site#1", "site#2"]) {
    const [status, said] = await queue(h, s.fake);
    expect(status).toBe(EXIT_OK);
    expect(said).toContain(`${n}: done`);
    expect(said).not.toContain("batch of");
  }
  expect(s.fake.pulls.map((p) => p.head)).toEqual(["hitmeup/site-1", "hitmeup/site-2"]);
  expect(rows(h).map((r) => r.batch_id)).toEqual([null, null]);
  expect(landed(h, s.fake, s.base)).toEqual(["site#1", "site#2"]);
  s.fake.stop();
});

test("c3: a second Queue device takes nothing on the base while a batch is in flight, not even a Ticket left waiting", async () => {
  const h = await Harness.start();
  // Five accepted Tickets: the batch takes four (the default), site#5 is eligible and waits.
  const s = await batchStand(h, { n: 5 });
  await lander(h, "lander2", join(h.dir, "origin.git"), s.folder);
  s.fake.hooks.runs = () => undefined;
  const first = queue(h, s.fake);
  await until("the batch PR", () => s.fake.pulls.length === 1);
  const before = rows(h);
  expect(before.map((r) => r.phase)).toEqual([
    "landing",
    "landing",
    "landing",
    "landing",
    "waiting",
  ]);
  const vars = {
    ...h.vars,
    HMU_WORKER_ANY_OS: "1",
    HMU_GITHUB_API: s.fake.apiBase,
    HMU_GH: fakeGh(h.dir, "machine-token"),
  };
  expect(await h.run(["--as", "shop/lander2", "queue", "--once"], vars)).toBe(EXIT_OK);
  // The four are still held by the first device, in one batch, and the fifth was not claimed.
  const held = rows(h);
  expect(held).toEqual(before);
  expect(new Set(held.slice(0, 4).map((r) => r.device_id)).size).toBe(1);
  expect(held[4]).toMatchObject({ phase: "waiting", device_id: null, batch_id: null });
  expect(g(s)).toBe(s.base);
  s.fake.hooks.runs = () => [...GREEN];
  expect((await first)[0]).toBe(EXIT_OK);
  expect(await states(h, [...SITE, "site#5"])).toEqual(["done", "done", "done", "done", "queue"]);
  expect(s.fake.pulls).toHaveLength(1);
  // Once the batch is over, the base is open again: the next pass lands the fifth.
  const [again, more] = await queue(h, s.fake);
  expect(again).toBe(EXIT_OK);
  expect(more).toContain("site#5: done");
  expect(landed(h, s.fake, s.base)).toEqual([...SITE, "site#5"]);
  s.fake.stop();
});

const g = (s: { fake: { remote: string } }) =>
  Bun.spawnSync(["git", "--git-dir", s.fake.remote, "rev-parse", "main"]).stdout.toString().trim();

/** A profile check that, once armed, holds the preparation until the test lets it go. */
function gate(h: Harness) {
  const [arm, hit, go] = ["arm", "hit", "go"].map((f) => join(h.dir, `gate-${f}`)) as [
    string,
    string,
    string,
  ];
  const script = `if [ -f ${arm} ] && [ ! -f ${hit} ]; then : > ${hit}; while [ ! -f ${go} ]; do /bin/sleep 0.05; done; fi; exit 0`;
  return {
    checks: [["/bin/sh", "-c", script]],
    arm: () => writeFileSync(arm, ""),
    hit: () => existsSync(hit),
    go: () => writeFileSync(go, ""),
  };
}

test("c6: a member the red base sends back at its intent cuts the chain: the exempt member after it is released, not pushed, and lands alone next", async () => {
  const h = await Harness.start();
  const gt = gate(h);
  const s = await batchStand(h, {
    n: 1,
    fix: true,
    accept: ["site#1", "fix#1"],
    checks: gt.checks,
  });
  gt.arm();
  const first = queue(h, s.fake);
  await until("the preparation", gt.hit);
  // The base turns red while the batch is prepared; Request fix is the one the red base lets through.
  redBase(h, "fix");
  gt.go();
  const [status, said] = await first;
  expect(status).toBe(EXIT_OK);
  expect(said).toContain("the chain is cut at site#1");
  expect(said).toContain("batch of 2: landed 0, returned 0, rebuilt 2, no check run");
  expect(g(s)).toBe(s.base);
  expect(s.fake.pulls).toHaveLength(0);
  expect(await states(h, ["site#1", "fix#1"])).toEqual(["queue", "queue"]);
  expect(rows(h).map((r) => [r.phase, r.batch_id])).toEqual([
    ["waiting", null],
    ["waiting", null],
  ]);
  // The next round takes the exempt member alone (no batch on a red base) and lands it.
  const [again, more] = await queue(h, s.fake);
  expect(again).toBe(EXIT_OK);
  expect(more).toContain("fix#1: done");
  expect(landed(h, s.fake, s.base)).toEqual(["fix#1"]);
  expect(await states(h, ["site#1", "fix#1"])).toEqual(["queue", "done"]);
  expect(pushes(s.fake)).toBe(1);
  s.fake.stop();
});

test("c6: a renew that drops a member during the wait re-publishes, checks and pushes only the prefix before it", async () => {
  const h = await Harness.start();
  const s = await batchStand(h, { n: 2, fix: true, accept: ["fix#1", "site#1", "site#2"] });
  s.fake.hooks.runs = () => undefined;
  const first = queue(h, s.fake);
  await until("the batch PR", () => s.fake.pulls.length === 1);
  const long = s.fake.pulls[0]?.head ?? "";
  const tip = () =>
    Bun.spawnSync(["git", "--git-dir", s.fake.remote, "rev-parse", "-q", "--verify", long])
      .stdout.toString()
      .trim();
  await until("the chain's head", () => tip() !== "");
  const head = tip();
  // Checks answer green only for a commit that is on the batch branch when they are asked for,
  // and never for the long head: the prefix lands only if its own head was published there.
  const onBranch: string[] = [];
  s.fake.hooks.runs = (sha) => {
    if (sha === head || tip() !== sha) return undefined;
    onBranch.push(sha);
    return [...GREEN];
  };
  redBase(h, "fix");
  const [status, said] = await first;
  expect(status).toBe(EXIT_OK);
  expect(said).toContain("1 of 3 still hold; the chain is cut");
  expect(said).toContain("batch of 3: landed 1");
  // Only fix#1's commit is on the base: its own head was published on the branch and checked.
  expect(landed(h, s.fake, s.base)).toEqual(["fix#1"]);
  expect(g(s)).not.toBe(head);
  expect(onBranch).toContain(g(s));
  const checks = checked(s.fake);
  expect(checks).toContain(g(s));
  expect(checks.at(-1)).toBe(g(s));
  expect(pushes(s.fake)).toBe(1);
  expect(await states(h, ["fix#1", "site#1", "site#2"])).toEqual(["done", "queue", "queue"]);
  s.fake.stop();
});
