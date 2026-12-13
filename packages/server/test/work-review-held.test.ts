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
import { write } from "@hitmeup/store/src/conn.ts";
import { getProjectDb } from "../src/projects.ts";
import { get, post } from "./board.ts";
import { build, reviewSetup } from "./review.ts";
import { call, type Json, ok, team } from "./team.ts";
import { setup, teamMachine } from "./worker.ts";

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

test("a replay keeps the candidate completion time when the review dispatch row is missing", async () => {
  const t = await team();
  const [list, builder, rev] = await reviewSetup(t);
  const built = await build(t, builder, list, "build", "end");
  t.srv.clock.advance(30_000);
  const take = () => ok(claim(t, rev, "review", list, {}));
  const first = await take();
  expect(first.review_ready_at).toBeNumber();
  const db = getProjectDb(t.srv.state.projects, t.pid);
  const ended = write(db, (c) => {
    c.run("DELETE FROM work_dispatch WHERE purpose='review'");
    return c
      .query<{ ended_at: number }, [string]>("SELECT ended_at FROM work_runs WHERE id=?1")
      .get(String((built.run as Json).id))?.ended_at;
  });
  expect(ended).toBeNumber();
  expect((await take()).review_ready_at).toBe(ended);
});

test("the ticket claim and board report the same current review threshold", async () => {
  const t = await team();
  const [list, builder, rev] = await reviewSetup(t);
  await build(t, builder, list, "build", "end");
  const [id, token] = await teamMachine(t.srv, t.alex, 71);
  await ok(
    call(t.srv, "PUT", "/v1/projects/shop/worker-team", t.alex, { ...setup(id), group: "ops" }),
  );
  const agent = { agent: "claude", family: "second", models: ["sonnet"], free: true };
  const routing = (threshold?: number) => ({
    fallback_seconds: 30,
    agents: [
      {
        ...agent,
        ...(threshold === undefined ? {} : { quota: { threshold, left: 0.01, resets_at: null } }),
      },
    ],
  });
  const report = (review_routing: ReturnType<typeof routing>) =>
    call(t.srv, "PUT", "/v1/worker/report", token, {
      recipes: [],
      templates: [],
      slot: 1,
      active: null,
      review_routing,
    });
  const card = async () => {
    const board = await get(t, t.alex, "/board");
    const req = (board.requests as Json[]).find((r) => r.code === "site") as Json;
    return (req.tickets as Json[])[0] as Json;
  };
  expect((await report(routing(0.2))).status).toBe(204);
  const waiting = (await card()).limit_wait as Json;
  expect(waiting.reason).toContain("second): under the 20 % review threshold");
  const claim = await ok(
    post(t, rev, "/runs/claim", {
      key: "floor",
      allowed: list,
      review_routing: routing(0.2),
    }),
  );
  expect(claim.run).toBeNull();
  expect(claim.why).toContain(waiting.reason as string);
  expect((await report(routing(0.15))).status).toBe(204);
  expect(((await card()).limit_wait as Json).reason).toContain("15 % review threshold");
  expect((await report(routing())).status).toBe(204);
  expect((await card()).limit_wait).toBeUndefined();
});
