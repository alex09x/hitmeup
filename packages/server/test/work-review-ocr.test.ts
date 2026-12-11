/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The ocr record of a review Run's end is kept with the Run and read back.

import { expect, test } from "bun:test";
import { get, post } from "./board.ts";
import { build, finish, reviewSetup, verdict } from "./review.ts";
import { claim } from "./runs.ts";
import { type Json, ok, team } from "./team.ts";

async function reviewed(ocr: unknown, k: string) {
  const t = await team();
  const [list, builder, rev] = await reviewSetup(t);
  await build(t, builder, list, "build", "end");
  const h = await ok(claim(t, rev, k, list));
  const body = verdict(h, k, "met");
  if (ocr !== undefined) (body.review as Json).ocr = ocr;
  return { t, rev, h, body };
}

const readRun = (t: Awaited<ReturnType<typeof team>>, h: Json) =>
  get(t, t.alex, `/runs/${String((h.run as Json).id)}`);

test("a review end with an ocr record keeps it and the Run returns it unchanged", async () => {
  const record = { ran: true, remarks: 3, secs: 12.5 };
  const { t, rev, h, body } = await reviewed(record, "with");
  await ok(post(t, rev, finish(h), body));
  expect((await readRun(t, h)).ocr).toEqual(record);
  // A retry with the same key answers the same.
  await ok(post(t, rev, finish(h), body));
  expect((await readRun(t, h)).ocr).toEqual(record);
});

test("an ocr record that did not run keeps its reason", async () => {
  const record = { ran: false, secs: 0, reason: "timed out" };
  const { t, rev, h, body } = await reviewed(record, "failed");
  await ok(post(t, rev, finish(h), body));
  expect((await readRun(t, h)).ocr).toEqual(record);
});

test("a review end without the record still ends and the Run shows no ocr", async () => {
  const { t, rev, h, body } = await reviewed(undefined, "without");
  await ok(post(t, rev, finish(h), body));
  const run = await readRun(t, h);
  expect(run.state).toBe("done");
  expect(run.ocr).toBeUndefined();
  expect(run.verdict).not.toBeNull();
});

test("the ocr record's limits are the proto schema's", async () => {
  for (const bad of [
    { ran: true, secs: -1 },
    { ran: true, remarks: 1.5, secs: 1 },
    { ran: false, secs: 1, reason: "x".repeat(257) },
    { ran: true, secs: 1, extra: 1 },
    { secs: 1 },
  ]) {
    const { t, rev, h, body } = await reviewed(bad, "bad");
    const res = await post(t, rev, finish(h), body);
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
    expect((await readRun(t, h)).state).toBe("claimed");
  }
}, 30_000); // five full review setups; bun's 5 s default is too short on a loaded node
