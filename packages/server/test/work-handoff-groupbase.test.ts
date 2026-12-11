/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The hand-off of a Run for a Ticket of a group with a made branch names that
// branch (repo.group_branch); a Ticket outside a group has none. A group whose
// branch is not made hands out no Run at all, so there is no hand-off to carry it.

import { expect, test } from "bun:test";
import { post } from "./board.ts";
import { queueDevice } from "./queue.ts";
import { allowed, claim, ready, runner } from "./runs.ts";
import { call, type Json, ok, team } from "./team.ts";

test("the hand-off of a group Ticket carries the made group branch, the base stays the repository's", async () => {
  const t = await team();
  const list = allowed(await ready(t));
  const lander = await queueDevice(t, "lander", 3);
  const [builder] = await runner(t, "builder", 1);
  await ok(
    call(t.srv, "POST", "/v1/projects/shop/request-groups", t.alex, {
      groups: [{ requests: ["site"], reason: "One page." }],
    }),
  );
  await ok(post(t, lander, "/queue/branches", { repo: "web" }));
  // Not made yet: no Run, so no hand-off.
  expect((await ok(claim(t, builder, "early", list))).run).toBeNull();
  await ok(post(t, lander, "/queue/branches/g1/made", { repo: "web" }));
  const h = await ok(claim(t, builder, "go", list));
  expect(h.repo).toMatchObject({ name: "web", base: "main", group_branch: "hmu/group/g1" });
});

test("the hand-off of a Ticket outside a group has no group branch", async () => {
  const t = await team();
  const list = allowed(await ready(t));
  const [builder] = await runner(t, "builder", 1);
  const h = await ok(claim(t, builder, "go", list));
  const repo = h.repo as Json;
  expect(repo.base).toBe("main");
  expect(repo.group_branch).toBeUndefined();
});
