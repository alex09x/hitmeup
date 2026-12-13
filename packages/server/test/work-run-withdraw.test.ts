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
import { workTicketById } from "@hitmeup/store/src/project/work.ts";
import { workRun, workRunsOf } from "@hitmeup/store/src/project/work-runs.ts";
import { getProjectDb } from "../src/projects.ts";
import { get, post } from "./board.ts";
import { build, reviewSetup } from "./review.ts";
import { claim } from "./runs.ts";
import { expectError } from "./support.ts";
import { type Json, ok, team } from "./team.ts";

test("capacity withdrawal leaves no build or review Run and the board shows an agent wait", async () => {
  const t = await team();
  const [allowed, builder, reviewer] = await reviewSetup(t);
  const db = getProjectDb(t.srv.state.projects, t.pid);
  const withdraw = async (actor: string, key: string, state: string) => {
    const h = await ok(claim(t, actor, key, allowed));
    const run = h.run as Json;
    const id = String(run.id);
    const ticketId = String((h.ticket as Json).id);
    const path = `/runs/${id}/withdraw`;
    expect((await post(t, actor, path, { fence: run.fence })).status).toBe(204);
    await expectError(await post(t, actor, path, { fence: run.fence }), 410, "work.run_gone");
    await expectError(await claim(t, actor, key, allowed), 410, "work.run_gone");
    expect(workRun(db, id)).toBeNull();
    expect(workTicketById(db, ticketId)).toMatchObject({
      state,
      holder: null,
      waits: null,
      failed_runs: 0,
      failed_reviews: 0,
      fix_round: 0,
    });
    return ticketId;
  };
  const ticketId = await withdraw(builder, "build-full", "ready");
  expect(workRunsOf(db, ticketId, 20)).toEqual([]);
  const h = await build(t, builder, allowed, "build", "built");
  for (let i = 0; i < 4; i++) await withdraw(reviewer, `review-full-${i}`, "review");
  expect(workRunsOf(db, ticketId, 20).map((r) => r.id)).toEqual([String((h.run as Json).id)]);
  const board = await get(t, t.alex, "/board");
  const request = (board.requests as Json[]).find((r) => r.code === "site");
  expect((request?.tickets as Json[])[0]).toMatchObject({
    state: "review",
    waits: null,
    wait_reason: "Waiting for a free agent place.",
  });
  expect(JSON.stringify(board)).not.toContain("NO review finished here");

  const last = await ok(claim(t, reviewer, "review-starts", allowed));
  const run = last.run as Json;
  const path = `/runs/${String(run.id)}`;
  expect(
    (await post(t, reviewer, `${path}/activity`, { fence: run.fence, source: "none" })).ok,
  ).toBe(true);
  expect((await post(t, reviewer, `${path}/withdraw`, { fence: run.fence })).ok).toBe(false);
  expect(workRun(db, String(run.id))?.state).toBe("claimed");
});
