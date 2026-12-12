/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The measurement of the merge train: Tickets that became Done through the
// Queue in a window of hours, by hour, batch and single.

import type { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { closeProject, openProject } from "../src/project/index.ts";
import { HOUR_MS, queueStats } from "../src/project/queue-stats.ts";
import { projectBelow } from "./migrate-support.ts";

const NOW = 100 * HOUR_MS;
const URL = "https://example.test/web.git";

let n = 0;
/** A Done queue entry of `repo` (with `batch` as its batch_id) and the journal row of its done step at `at`. */
function landed(
  c: Database,
  at: number,
  batch: number | null,
  o: { repo?: string; op?: string; to?: string } = {},
) {
  n += 1;
  const ticket = `T${n}`;
  c.query(
    `INSERT INTO work_queue(ticket_id, accepted_rev, candidate_id, repo, url, branch, phase, batch_id, batch_pos)
     VALUES (?1, 1, ?2, ?3, ?4, 'main', 'done', ?5, ?6)`,
  ).run(ticket, `R${n}`, o.repo ?? "web", URL, batch, batch === null ? null : n);
  c.query(
    `INSERT INTO work_log(item_kind, item_id, rev, op, actor_id, from_state, to_state, created_at)
     VALUES ('ticket', ?1, 2, ?2, 'Q', 'queue', ?3, ?4)`,
  ).run(ticket, o.op ?? "queue_step", o.to ?? "done", at);
}

function stats(seed: (c: Database) => void, hours: number, repo: string | null = null) {
  const path = projectBelow(9999, (c) => {
    c.run("PRAGMA foreign_keys=OFF");
    seed(c);
  });
  const db = openProject(path);
  try {
    return queueStats(db, hours, repo, NOW);
  } finally {
    closeProject(db);
  }
}

test("c1: counts only Tickets done by a Queue step inside the window; batch and single split; empty hours kept", () => {
  const s = stats((c) => {
    // Hours of a 6 h window: [94,95) .. [99,100]; the last instant is NOW.
    landed(c, NOW - 30 * 60_000, 7); // hour 5 (last), batch 7
    landed(c, NOW - 45 * 60_000, 7); // hour 5, batch 7
    landed(c, NOW - 90 * 60_000, 7); // hour 4, batch 7
    landed(c, NOW - 5 * HOUR_MS - 10 * 60_000, 9); // hour 0, batch 9
    landed(c, NOW - 2 * HOUR_MS - 1000, null); // hour 3, single
    // Outside the window, or not a Queue step to done: not counted.
    landed(c, NOW - 6 * HOUR_MS, 7); // exactly at the start: outside
    landed(c, NOW - 8 * HOUR_MS, null);
    landed(c, NOW + 1000, null);
    landed(c, NOW - HOUR_MS, null, { op: "moved" });
    landed(c, NOW - HOUR_MS, null, { to: "review" });
  }, 6);
  expect(s.hours).toBe(6);
  expect(s.landed).toBe(5);
  expect(s.per_hour).toBeCloseTo(5 / 6);
  expect(s.by_batch).toBe(4);
  expect(s.single).toBe(1);
  expect(s.batches).toBe(2);
  expect(s.mean_batch).toBe(2);
  expect(s.by_hour.map((h) => h.landed)).toEqual([1, 0, 0, 1, 1, 2]);
  expect(s.by_hour.map((h) => h.hour)).toEqual(
    [0, 1, 2, 3, 4, 5].map((i) => NOW - (6 - i) * HOUR_MS),
  );
});

test("an idle window has zero hours and a zero mean; a repository narrows it", () => {
  const empty = stats(() => {}, 3);
  expect(empty).toMatchObject({
    landed: 0,
    per_hour: 0,
    by_batch: 0,
    single: 0,
    batches: 0,
    mean_batch: 0,
  });
  expect(empty.by_hour.map((h) => h.landed)).toEqual([0, 0, 0]);
  const seed = (c: Database) => {
    landed(c, NOW - 1000, 4);
    landed(c, NOW - 2000, 4, { repo: "docs" });
    landed(c, NOW - 3000, null, { repo: "docs" });
  };
  expect(stats(seed, 3).landed).toBe(3);
  expect(stats(seed, 3, "docs")).toMatchObject({
    landed: 2,
    by_batch: 1,
    single: 1,
    batches: 1,
    mean_batch: 1,
  });
  expect(stats(seed, 3, "WEB")).toMatchObject({ landed: 1, by_batch: 1, batches: 1 });
});
