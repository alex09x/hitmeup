/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

import { expect, test } from "bun:test";
import { write } from "@hitmeup/store/src/conn.ts";
import { workReviewReadyAt } from "@hitmeup/store/src/project/work-dispatch.ts";
import { getProjectDb } from "../src/projects.ts";
import { get, post } from "./board.ts";
import { intent, observed, queueDevice, step, take } from "./queue.ts";
import { build, finish, reviewSetup, verdict } from "./review.ts";
import { claim, end } from "./runs.ts";
import { type Json, ok, team } from "./team.ts";

test("three minor returns allow one green fix into the Queue, with one durable follow-up", async () => {
  const t = await team();
  const [list, builder, reviewer] = await reviewSetup(t);
  const path = "/requests/site/tickets/1";
  const queue = await queueDevice(t, "lander", 3);
  const findings = [
    "Consider a clearer name",
    "Style issue in the footer",
    "Check an optional input",
  ];
  for (const [i, text] of findings.entries()) {
    await build(t, builder, list, `build-${i}`, `built-${i}`);
    const h = await ok(claim(t, reviewer, `review-${i}`, list));
    const body = verdict(h, `verdict-${i}`, "met");
    ((body.review as Json).verdict as Json).findings = [
      { severity: "minor", path: "index.html", line: i + 1, text },
    ];
    const replay = () => ok(post(t, reviewer, finish(h), body));
    for (const reply of await Promise.all([replay(), replay()])) {
      expect(reply.ticket_state).toBe("ready");
    }
    expect(await get(t, t.alex, path)).toMatchObject({ review_rounds: i + 1 });
  }

  const failed = await ok(claim(t, builder, "failed-fix", list));
  expect((await ok(end(t, builder, failed.run as Json, "failed-end", 1))).ticket_state).toBe(
    "ready",
  );
  expect(await get(t, t.alex, path)).toMatchObject({ state: "ready", review_rounds: 3 });
  const final = await ok(claim(t, builder, "final-fix", list));
  expect((await ok(end(t, builder, final.run as Json, "final", 0))).ticket_state).toBe("accepted");
  expect(await get(t, t.alex, path)).toMatchObject({ state: "queue", review_rounds: 3 });

  const follow = await get(t, t.alex, "/requests/site/tickets/2");
  expect(follow.state).toBe("backlog");
  for (const text of findings) expect(String(follow.text).split(text)).toHaveLength(2);
  expect((await get(t, t.alex, "/requests/site")).tickets).toHaveLength(2);

  const q = (await ok(take(t, queue, "land"))).entry as Json;
  expect(q.name).toBe("site#1");
  await ok(step(t, queue, q, "intent", intent("a", "b", 0)));
  await ok(step(t, queue, q, "observed", observed("b", true)));
  const landed = await get(t, t.alex, path);
  expect(landed).toMatchObject({
    state: "done",
    review_rounds: 3,
    actions: { reset_review_rounds: true },
  });
  expect((await get(t, t.alex, "/requests/site/tickets/2")).state).toBe("ready");
  const reset = `${path}/review-rounds/reset`;
  expect((await post(t, reviewer, reset, { if_rev: landed.rev })).status).toBe(403);
  expect(await ok(post(t, t.alex, reset, { if_rev: landed.rev }))).toMatchObject({
    state: "done",
    review_rounds: 0,
    max_review_rounds: 3,
  });
  expect((await get(t, t.alex, "/requests/site/tickets/2")).text).toBe(follow.text);
});

test("an authorized person can keep a landed Ticket Done without resetting its review count", async () => {
  const t = await team();
  const [, , reviewer] = await reviewSetup(t);
  const db = getProjectDb(t.srv.state.projects, t.pid);
  write(db, (c) => c.run("UPDATE work_tickets SET state='done', waits='person', review_rounds=3"));
  const path = "/requests/site/tickets/1";
  const ticket = await get(t, t.alex, path);
  expect(ticket).toMatchObject({ actions: { review_keep_done: true } });
  const choice = `${path}/review-keep-done`;
  const body = { if_rev: ticket.rev };
  expect((await post(t, reviewer, choice, body)).status).toBe(403);
  expect(await ok(post(t, t.alex, choice, body))).toMatchObject({
    state: "done",
    waits: null,
    review_rounds: 3,
    actions: { review_keep_done: false },
  });
  expect((await post(t, t.alex, choice, body)).status).toBe(409);
});

test("resetting review rounds preserves the delayed retry's review-ready time", async () => {
  const t = await team();
  const [list, builder, reviewer] = await reviewSetup(t);
  const db = getProjectDb(t.srv.state.projects, t.pid);
  const path = "/requests/site/tickets/1";
  await build(t, builder, list, "build", "built");
  write(db, (c) => c.run("UPDATE work_tickets SET review_rounds=1"));
  const h = await ok(claim(t, reviewer, "review", list));
  await ok(
    post(t, reviewer, finish(h), {
      key: "interrupted",
      fence: (h.run as Json).fence,
      infrastructure: "No build node is available.",
    }),
  );
  const retry = await get(t, t.alex, path);
  const readyAt = workReviewReadyAt(db, String(retry.id), Number(retry.rev));
  expect(readyAt).toBeNumber();
  expect(readyAt).not.toBe(h.review_ready_at);

  expect(
    await ok(post(t, t.alex, `${path}/review-rounds/reset`, { if_rev: retry.rev })),
  ).toMatchObject({ state: "review", review_rounds: 0 });
  expect((await ok(claim(t, reviewer, "too-early", list))).run).toBeNull();
  t.srv.clock.advance(30_000);
  const recovered = await ok(claim(t, reviewer, "retry", list));
  expect(recovered.run).not.toBeNull();
  expect(recovered.review_ready_at).toBe(readyAt);
});
