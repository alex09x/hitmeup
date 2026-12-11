/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A Runner that polls /runs/claim gets no work from a paused project, still
// gets work from another project, and gets the paused project's work after resume.

import { expect, test } from "bun:test";
import { post } from "./board.ts";
import { allowed, claim, ready, runner } from "./runs.ts";
import { type Json, ok, team } from "./team.ts";

test("Runner polling skips a paused project, serves another one, and gets the first after resume", async () => {
  const fern = await team();
  const meadow = await team(fern.srv, "meadow");
  const fernList = allowed(await ready(fern));
  const meadowList = allowed(await ready(meadow));
  const [fernRunner] = await runner(fern, "builder", 1);
  const [meadowRunner] = await runner(meadow, "builder", 2);

  await ok(post(fern, fern.alex, "/pause", {}));
  // c1: the paused project gives nothing, and says why.
  const held: Json = await ok(claim(fern, fernRunner, "poll-1", fernList));
  expect(held.run).toBeNull();
  expect(String(held.why)).toContain("paused");
  // c2: the other project still hands out its eligible work.
  const other: Json = await ok(claim(meadow, meadowRunner, "poll-2", meadowList));
  expect(other.run).toBeTruthy();
  expect(String((other.request as Json).code)).toBe("site");
  // Polling again while paused still gives nothing.
  expect((await ok(claim(fern, fernRunner, "poll-3", fernList))).run).toBeNull();

  // c3: after resume the same Runner receives the work.
  await ok(post(fern, fern.alex, "/resume", {}));
  const resumed: Json = await ok(claim(fern, fernRunner, "poll-4", fernList));
  expect(resumed.run).toBeTruthy();
  expect(String((resumed.request as Json).code)).toBe("site");
});
