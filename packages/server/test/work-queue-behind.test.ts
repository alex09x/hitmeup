/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The Queue device reports how far a group branch is behind the base (no Rust
// counterpart): `POST …/queue/branches/{code}/behind`. The board data of the
// group carries it; a group that is not the project's, or has no made branch,
// is refused; only the Queue device of the repository reports.

import { expect, test } from "bun:test";
import { get, post } from "./board.ts";
import { queueDevice } from "./queue.ts";
import { ready, runner } from "./runs.ts";
import { call, ok, type Team, team } from "./team.ts";

const decide = (t: Team) =>
  ok(
    call(t.srv, "POST", "/v1/projects/shop/request-groups", t.alex, {
      groups: [{ requests: ["site"], reason: "One page." }],
    }),
  );

const report = (t: Team, who: string, code: string, behind: number, base = "main") =>
  post(t, who, `/queue/branches/${code}/behind`, { repo: "web", behind, base });

test("c5: the count is kept and shown on the board; a group without a made branch or not the project's is refused", async () => {
  const t = await team();
  await ready(t);
  const lander = await queueDevice(t, "lander", 3);
  const [builder] = await runner(t, "builder", 1);
  await decide(t);
  await ok(post(t, lander, "/queue/branches", { repo: "web" }));
  // The branch is not made yet: refused, nothing kept.
  expect((await report(t, lander, "g1", 2)).status).toBe(404);
  await ok(post(t, lander, "/queue/branches/g1/made", { repo: "web" }));
  // A group that is not the project's.
  expect((await report(t, lander, "g9", 2)).status).toBe(404);
  // Only the Queue device of the repository; a count is not negative.
  expect((await report(t, builder, "g1", 2)).status).toBe(403);
  expect((await report(t, lander, "g1", -1)).status).toBe(400);
  const none = (await get(t, t.alex, "/board")) as { request_groups: Record<string, unknown>[] };
  expect(none.request_groups[0]).toMatchObject({ code: "g1", behind: null, behind_base: null });
  // The group cards of the board carry the chain lines like the group listing does.
  expect(none.request_groups[0]).toHaveProperty("chain");
  expect(await ok(report(t, lander, "g1", 2))).toMatchObject({
    code: "g1",
    behind: 2,
    changed: true,
  });
  const board = (await get(t, t.alex, "/board")) as { request_groups: Record<string, unknown>[] };
  expect(board.request_groups[0]).toMatchObject({ code: "g1", behind: 2, behind_base: "main" });
  // A later report replaces it.
  await ok(report(t, lander, "g1", 0));
  const later = (await get(t, t.alex, "/board")) as { request_groups: Record<string, unknown>[] };
  expect(later.request_groups[0]).toMatchObject({ behind: 0 });
});

test("c1: the report may carry the base commit it was measured against; an empty one is refused", async () => {
  const t = await team();
  await ready(t);
  const lander = await queueDevice(t, "lander", 3);
  await decide(t);
  await ok(post(t, lander, "/queue/branches", { repo: "web" }));
  await ok(post(t, lander, "/queue/branches/g1/made", { repo: "web" }));
  const send = (commit: string) =>
    post(t, lander, "/queue/branches/g1/behind", { repo: "web", behind: 0, base: "main", commit });
  expect((await send("")).status).toBe(400);
  expect(await ok(send("abc123"))).toMatchObject({ code: "g1", changed: true });
  // The same commit again: nothing changed.
  expect(await ok(send("abc123"))).toMatchObject({ changed: false });
  expect(await ok(send("def456"))).toMatchObject({ changed: true });
});
