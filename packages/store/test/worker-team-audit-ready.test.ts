/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Gaps the audit of the claim routes closed in the ready hint. runs/claim
// first retires a Run whose claim ran out and takes its Ticket again: such a
// Run is work for its role. queue/branches starts an approved group before it
// lists the branches to make: an approved group is work for its Queue. It
// also lists the made branches: one the Queue measured behind the base is
// work too, to bring it up to date.

import { expect, test } from "bun:test";
import { write } from "../src/conn.ts";
import { branchBehind, branchMade } from "../src/project/request-groups-branch.ts";
import { startApprovedGroups } from "../src/project/request-groups-order.ts";
import { createGroupsTx } from "../src/project/request-groups-write.ts";
import { workerReadyHint } from "../src/project/worker-team.ts";
import type { WorkerGrant } from "../src/project/worker-team-types.ts";
import { ALL, newBoard } from "./board-support.ts";
import { resubmitWorld, type Who } from "./resubmit-support.ts";

const grantOf = (role: WorkerGrant["role"], who: string): WorkerGrant => ({
  role,
  agent_id: who,
  device_id: "d1",
  label: role,
  family: "codex",
});

test("gap closed: a build Run whose claim ran out is the builder's work, not the reviewer's", () => {
  const w = resubmitWorld();
  const hint = (role: WorkerGrant["role"], who: Who, now: number) =>
    workerReadyHint(w.db, ALL, "app", grantOf(role, who.agent), now);
  const run = w.claim("build", w.builder);
  expect(hint("builder", w.builder, 1000)).toBeNull();
  expect(hint("builder", w.builder, 10 ** 7)).toBe(run.id);
  expect(hint("reviewer", w.reviewer, 10 ** 7)).toBeNull();
  // A grant without the builder role is refused like the claim.
  expect(hint("builder", w.reviewer, 10 ** 7)).toBeNull();
});

test("gap closed: a review Run whose claim ran out is the reviewer's work", () => {
  const w = resubmitWorld();
  const hint = (role: WorkerGrant["role"], who: Who, now: number) =>
    workerReadyHint(w.db, ALL, "app", grantOf(role, who.agent), now);
  const candidate = w.built();
  const run = w.claim("review", w.reviewer, candidate.id);
  expect(hint("reviewer", w.reviewer, 1000)).toBeNull();
  expect(hint("reviewer", w.reviewer, 10 ** 7)).toBe(run.id);
  expect(hint("builder", w.builder, 10 ** 7)).toBeNull();
});

test("gap closed: an approved group not started yet is its Queue's work", () => {
  const b = newBoard();
  write(b.db, (c) => {
    c.run(
      "INSERT INTO work_repos(name, url, base, set_by, set_at) VALUES ('web','u','main','A',1)",
    );
  });
  b.building("r1", "R1");
  b.group("G2");
  const queue = (chat: string) => workerReadyHint(b.db, chat, "web", grantOf("queue", "A"), 1000);
  expect(queue(ALL)).toBeNull();
  write(b.db, (c) => createGroupsTx(c, null, [{ requests: ["r1"], reason: "Together." }], "A", 50));
  // Approved, not started: only queue/branches starts it.
  expect(queue(ALL)).toBe("g1");
  expect(queue("G2")).toBeNull();
  expect(workerReadyHint(b.db, ALL, "other", grantOf("queue", "A"), 1000)).toBeNull();
  expect(startApprovedGroups(b.db)).toBe(1);
  expect(queue(ALL)).toBe("g1");
  expect(branchMade(b.db, "web", "g1")).toBe(true);
  expect(queue(ALL)).toBe("g1");
});

test("gap closed: a made group branch measured behind the base is its Queue's work", () => {
  const b = newBoard();
  write(b.db, (c) => {
    c.run(
      "INSERT INTO work_repos(name, url, base, set_by, set_at) VALUES ('web','u','main','A',1)",
    );
  });
  b.building("r1", "R1");
  b.group("G2");
  const queue = (chat: string, repo = "web") =>
    workerReadyHint(b.db, chat, repo, grantOf("queue", "A"), 1000);
  write(b.db, (c) => createGroupsTx(c, null, [{ requests: ["r1"], reason: "Together." }], "A", 50));
  expect(startApprovedGroups(b.db)).toBe(1);
  expect(branchMade(b.db, "web", "g1")).toBe(true);
  expect(branchBehind(b.db, "web", "g1", 0, "main")).toBe(true);
  // A zero count with no measured base commit cannot establish that the base is unchanged.
  expect(queue(ALL)).toBe("g1");
  // queue/branches lists the made branch, and the Queue brings it up to date with the base.
  expect(branchBehind(b.db, "web", "g1", 3, "main")).toBe(true);
  expect(queue(ALL)).toBe("g1");
  expect(queue("G2")).toBeNull();
  expect(queue(ALL, "other")).toBeNull();
  expect(branchBehind(b.db, "web", "g1", 0, "main")).toBe(true);
  expect(queue(ALL)).toBe("g1");
});
