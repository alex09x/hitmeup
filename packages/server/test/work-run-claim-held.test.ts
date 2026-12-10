/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A claim that finds only Tickets held by a group without a branch says why
// (the group's hold text with the Ticket name); once the branch is made the
// same claim returns the Run.

import { expect, test } from "bun:test";
import { post } from "./board.ts";
import { queueDevice } from "./queue.ts";
import { allowed, claim, ready, runner } from "./runs.ts";
import { call, type Json, ok, team } from "./team.ts";

const decide = (t: Awaited<ReturnType<typeof team>>) =>
  ok(
    call(t.srv, "POST", "/v1/projects/shop/request-groups", t.alex, {
      groups: [{ requests: ["site"], reason: "Alone, but grouped." }],
    }),
  );

test("a claim whose only Ready Ticket is held by a branchless group says why; after branchMade it gets the Run", async () => {
  const t = await team();
  const list = allowed(await ready(t));
  const lander = await queueDevice(t, "lander", 3);
  const [builder] = await runner(t, "builder", 1);
  await decide(t);
  const held = await ok(claim(t, builder, "held", list));
  expect(held.run).toBeNull();
  expect(String(held.why)).toMatch(/^site#1: Group g1: .*branch.*waits/);
  await ok(post(t, lander, "/queue/branches", { repo: "web" }));
  await ok(post(t, lander, "/queue/branches/g1/made", { repo: "web" }));
  const got: Json = await ok(claim(t, builder, "go", list));
  expect(got.run).not.toBeNull();
  expect(String((got.request as Json).code)).toBe("site");
});
