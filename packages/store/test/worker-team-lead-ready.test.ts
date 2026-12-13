/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The coordinator's ready hint and a Ticket that waits for the lead: with no
// Request in Inbox or Shaping, the open lead Run is the coordinator's work
// until the lead claims it; a lead Run of a group the lead may not act in, or
// of a paused project, is none.

import { expect, test } from "bun:test";
import { createGroup } from "../src/project/groups.ts";
import { routeReviewCapTx } from "../src/project/lead-route.ts";
import { workLeadPending } from "../src/project/lead-runs.ts";
import { setProjectPause } from "../src/project/pause.ts";
import { workRequests } from "../src/project/work.ts";
import { workerReadyHint } from "../src/project/worker-team.ts";
import type { WorkerGrant } from "../src/project/worker-team-types.ts";
import { ALL } from "./board-support.ts";
import { type LeadWorld, leadWorld } from "./lead-support.ts";

const grantOf = (role: WorkerGrant["role"], agent: string): WorkerGrant => ({
  role,
  agent_id: agent,
  device_id: "d1",
  label: role,
  family: "claude",
});

const hint = (l: LeadWorld, chat = ALL, now = 1000) =>
  workerReadyHint(l.db, chat, "app", grantOf("coordinator", l.boss.agent), now);

/** Group `id` where only alex and bob have a seat, and group `seated` where the lead and its owner have one. */
function groups(l: LeadWorld, id: string, seated: string) {
  l.b.group(id);
  const g = {
    id: seated,
    name: seated.toLowerCase(),
    history: "all" as const,
    pins: "members" as const,
    created_by: "O",
    created_at: 1,
    archived_at: null,
  };
  createGroup(l.db, g, [
    ["O", "admin"],
    [l.boss.agent, "member"],
  ]);
}

const moveTo = (l: LeadWorld, chat: string) =>
  l.sql((c) => c.query("UPDATE work_requests SET chat_id=?1 WHERE id='R1'").run(chat));

test("no Request to shape, one Ticket waiting for the lead: the hint is its lead Run until the lead claims it", () => {
  const l = leadWorld();
  expect(workRequests(l.db, ["inbox", "shaping"])).toEqual([]);
  expect(hint(l)).toBeNull();
  const run = l.open();
  if (run === null) throw new Error("no lead Run");
  expect(l.ticket().waits).toBe("lead");
  expect(hint(l)).toBe(run.id);

  l.claim(run);
  expect(hint(l)).toBeNull();
  // A claim whose lease ran out is retaken by the next claim: work again.
  expect(hint(l, ALL, 10 ** 13)).toBe(run.id);
});

test("a lead Run of a group the lead has no seat in is no work for it", () => {
  const l = leadWorld();
  groups(l, "G2", "G3");
  const run = l.open();
  if (run === null) throw new Error("no lead Run");
  moveTo(l, "G2");
  expect(hint(l, "G2")).toBeNull();
  expect(hint(l)).toBeNull();
  // The same Run in a group where the lead and its owner sit is work.
  moveTo(l, "G3");
  expect(hint(l, "G3")).toBe(run.id);
});

test("the coordinator is offered the review-cap Run of a Done Ticket", () => {
  const l = leadWorld();
  l.sql((c) => {
    c.run("UPDATE work_tickets SET state='done', review_rounds=3 WHERE id='T1'");
    routeReviewCapTx(c, l.ticket(), l.b.by(20), false, "A critical finding remains.");
  });
  const [run] = workLeadPending(l.db);
  if (!run) throw new Error("no lead Run");
  expect(run.cause).toBe("review_cap");
  expect(hint(l)).toBe(run.id);
  l.claim(run);
  expect(hint(l)).toBeNull();
});

test("a grant without the coordinator role is refused like the claim", () => {
  const l = leadWorld();
  const run = l.open();
  if (run === null) throw new Error("no lead Run");
  expect(workerReadyHint(l.db, ALL, "app", grantOf("coordinator", l.builder.agent), 1000)).toBe(
    null,
  );
  expect(hint(l)).toBe(run.id);
});

test("a paused project: the lead Run gives no hint, and gives it again on resume", () => {
  const l = leadWorld();
  const run = l.open();
  if (run === null) throw new Error("no lead Run");
  setProjectPause(l.db, "O", true);
  expect(hint(l)).toBeNull();
  setProjectPause(l.db, "O", false);
  expect(hint(l)).toBe(run.id);
});
