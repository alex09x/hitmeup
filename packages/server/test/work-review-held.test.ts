/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A claim that names builder families held by a weekly limit leaves the
// reviews of their Tickets in Review (no Run is made); another family, or a
// claim that no longer names it, takes the review.

import { expect, test } from "bun:test";
import { post } from "./board.ts";
import { build, reviewSetup } from "./review.ts";
import { type Json, ok, team } from "./team.ts";

const claim = (
  t: Awaited<ReturnType<typeof team>>,
  who: string,
  key: string,
  list: unknown,
  held: Json,
) => post(t, who, "/runs/claim", { key, machine: "studio", allowed: list, held });

test("a review of a held family waits in Review; it is taken when the hold ends", async () => {
  const t = await team();
  const [list, builder, rev] = await reviewSetup(t);
  await build(t, builder, list, "build", "end");
  const wait = "codex (codex: 2 % left, under 10 %); resets Dec 9, 5:00 PM";
  // Several claims, no Run, the reason says whom the review waits for.
  for (let i = 0; i < 3; i++) {
    const r = await ok(claim(t, rev, `held-${i}`, list, { first: wait }));
    expect(r.run).toBeNull();
    expect(String(r.why)).toContain("the review waits for codex");
    expect(String(r.why)).toContain("resets Dec 9");
  }
  // Another family held: this Ticket is not of it.
  const other = await ok(claim(t, rev, "other", list, { third: wait }));
  expect(other.run).not.toBeNull();
});

test("a * entry holds a review whatever its builder family; no entry for it lets it through", async () => {
  const t = await team();
  const [list, builder, rev] = await reviewSetup(t);
  await build(t, builder, list, "build", "end");
  const wait = "codex (codex: 2 % left, under 10 %); resets Dec 9, 5:00 PM";
  // Only another family named: this Ticket is taken (no family entry, no wildcard).
  // Checked last, so first the wildcard alone, over several claims.
  for (let i = 0; i < 3; i++) {
    const r = await ok(claim(t, rev, `all-${i}`, list, { "*": wait }));
    expect(r.run).toBeNull();
    expect(String(r.why)).toContain("the review waits for codex");
  }
  // A family entry that is not this Ticket's, with the wildcard: still held.
  expect((await ok(claim(t, rev, "mixed", list, { third: wait, "*": wait }))).run).toBeNull();
  const free = await ok(claim(t, rev, "free", list, { third: wait }));
  expect(free.run).not.toBeNull();
});

test("after the hold ends the same review is taken", async () => {
  const t = await team();
  const [list, builder, rev] = await reviewSetup(t);
  await build(t, builder, list, "build", "end");
  expect((await ok(claim(t, rev, "a", list, { first: "x" }))).run).toBeNull();
  expect((await ok(claim(t, rev, "b", list, {}))).run).not.toBeNull();
});
