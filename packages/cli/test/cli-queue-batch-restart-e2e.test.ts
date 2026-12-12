/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `hmu queue` stopped in the middle of a batch (the merge train, no Rust
// counterpart): after the push of the base and before any step, after one,
// two or three of the four steps, or with a step sent twice. The next pass
// finds what is open from the server (the same claim key replays it while
// the leases live; a recovery claim takes it, as unknown, after they
// expired) and the base, and every Ticket ends Done exactly once, with one
// push of the base and one PR in all.

import { expect, setDefaultTimeout, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { EXIT_OK } from "../src/index.ts";
import { Harness } from "./harness.ts";
import {
  type Batch,
  batchStand,
  landed,
  pushes,
  queue,
  rows,
  states,
} from "./queue-batch-e2e-support.ts";
import { info, type Json } from "./queue-green-support.ts";

setDefaultTimeout(240_000);

const SITE = ["site#1", "site#2", "site#3", "site#4"];
const LEASE_OVER = 11 * 60_000;

/** What every stop must end in: all four Done once, their commits in order, one push, one PR. */
async function allLandedOnce(h: Harness, s: Batch): Promise<void> {
  expect(await states(h, SITE)).toEqual(["done", "done", "done", "done"]);
  for (const n of SITE) {
    const log = (await info(h, n)).log as Json[];
    expect(log.filter((l) => l.to === "done")).toHaveLength(1);
  }
  expect(landed(h, s.fake, s.base)).toEqual(SITE);
  expect(pushes(s.fake)).toBe(1);
  expect(s.fake.pulls).toHaveLength(1);
  expect(rows(h).every((r) => r.phase === "done")).toBe(true);
}

/** Passes until the Queue says it took nothing more (at most `most`); what they said. */
async function passes(h: Harness, s: Batch, most = 3): Promise<string> {
  let said = "";
  for (let i = 0; i < most; i++) {
    const [status, out] = await queue(h, s.fake);
    expect(status).toBe(EXIT_OK);
    said += out;
    if ((await states(h, SITE)).every((t) => t === "done")) break;
  }
  return said;
}

/** The first pass, ended by `end` after the base push and `settles` steps (none: right after the push). */
async function stopped(h: Harness, settles?: number): Promise<Batch> {
  const s = await batchStand(h);
  const end =
    settles === undefined
      ? { HMU_QUEUE_ENDS_AFTER_BATCH_PUSH: "1" }
      : { HMU_QUEUE_ENDS_AFTER_SETTLES: String(settles) };
  const [status] = await queue(h, s.fake, end);
  expect(status).not.toBe(EXIT_OK);
  h.out.take();
  expect(pushes(s.fake)).toBe(1);
  const done = (await states(h, SITE)).filter((t) => t === "done").length;
  expect(done).toBe(settles ?? 0);
  return s;
}

for (const settles of [undefined, 1, 2, 3]) {
  const when =
    settles === undefined ? "after the base push, before any step" : `after ${settles} of 4 steps`;
  const open = 4 - (settles ?? 0);

  test(`c4: stopped ${when}, the replayed claim finishes the rest: each Done once, one push, one PR`, async () => {
    const h = await Harness.start();
    const s = await stopped(h, settles);
    const [status, said] = await queue(h, s.fake);
    expect(status).toBe(EXIT_OK);
    // The open members come back as they are (the first open one in `entry`), still with their intent.
    expect(said).toContain(`resumed with ${open} landing, 0 unknown, 0 released`);
    expect(said).toContain(`batch of ${open}: landed ${open}, returned 0, rebuilt 0, no check run`);
    await allLandedOnce(h, s);
    s.fake.stop();
  });

  test(`c5: stopped ${when}, the leases expire, the recovery claim takes the open members as unknown and finishes them`, async () => {
    const h = await Harness.start();
    const s = await stopped(h, settles);
    h.clock.advance(LEASE_OVER);
    const said = await passes(h, s);
    expect(said).toContain(`resumed with 0 landing, ${open} unknown, 0 released`);
    expect(said).toContain(`batch of ${open}: landed ${open}, returned 0, rebuilt 0, no check run`);
    await allLandedOnce(h, s);
    s.fake.stop();
  });
}

test("c5: the last open member comes alone in `entry` with an empty batch and is finished by the batch path", async () => {
  const h = await Harness.start();
  const s = await stopped(h, 3);
  const open = rows(h).filter((r) => r.phase !== "done");
  expect(open).toHaveLength(1);
  expect(open[0]?.batch_id).toBe(rows(h)[0]?.id);
  const [status, said] = await queue(h, s.fake);
  expect(status).toBe(EXIT_OK);
  // The batch path, not the single one: no Ticket branch, no PR, no wait for checks, no push.
  expect(said).toContain("resumed with 1 landing, 0 unknown, 0 released");
  expect(said).toContain("batch of 1: landed 1, returned 0, rebuilt 0, no check run");
  expect(said).not.toContain("waiting for the checks");
  await allLandedOnce(h, s);
  s.fake.stop();
});

test("c4: a settle step sent again for a member already Done does not fail the pass", async () => {
  const h = await Harness.start();
  const s = await stopped(h, 2);
  const first = rows(h)[0] as Json;
  // The record a stop between the step and its answer leaves: site#1's github_merged again.
  const state = join(h.configDir(), "queue-state", "shop", "lander");
  writeFileSync(
    join(state, "observed.json"),
    JSON.stringify({
      id: first.id,
      name: "site#1",
      body: { action: "github_merged", base: main(s), key: "a".repeat(32), fence: first.fence },
      repo: null,
      head: null,
      staging_ref: null,
      ticket_id: null,
      batch_id: first.batch_id,
    }),
  );
  const [status, said] = await queue(h, s.fake);
  expect(status).toBe(EXIT_OK);
  expect(said).toContain("batch of 2: landed 2");
  await allLandedOnce(h, s);
  s.fake.stop();
});

/** The remote base now. */
const main = (s: Batch) =>
  Bun.spawnSync(["git", "--git-dir", s.fake.remote, "rev-parse", "main"]).stdout.toString().trim();
