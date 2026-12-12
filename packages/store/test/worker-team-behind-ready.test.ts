/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The Queue hint for a made group branch: it wakes the Queue when the branch was reported behind
// the base, when no measured base commit is kept, or when the base head the server knows (ci_base)
// is another commit than the one the count was measured against. A count of 0 measured at the
// current head leaves the hint null.

import { expect, test } from "bun:test";
import { write } from "../src/conn.ts";
import { branchBehind, branchMade } from "../src/project/request-groups-branch.ts";
import { startApprovedGroups } from "../src/project/request-groups-order.ts";
import { createGroupsTx } from "../src/project/request-groups-write.ts";
import { workerReadyHint } from "../src/project/worker-team.ts";
import type { WorkerGrant } from "../src/project/worker-team-types.ts";
import { ALL, type Board, newBoard } from "./board-support.ts";

const grant: WorkerGrant = {
  role: "queue",
  agent_id: "A",
  device_id: "d1",
  label: "queue",
  family: "codex",
};

const hint = (b: Board) => workerReadyHint(b.db, ALL, "web", grant, 1000);

/** The base head the CI watcher last reported for `web`. */
const baseHead = (b: Board, sha: string) =>
  write(b.db, (c) =>
    c.run(
      `INSERT INTO ci_base(repo, branch, state, head_sha, changed_at, updated_at)
       VALUES ('web','main','green',?1,1,1)
       ON CONFLICT(repo) DO UPDATE SET head_sha=excluded.head_sha`,
      [sha],
    ),
  );

/** Group g1 working with its branch made, in repository `web`. */
function stand(): Board {
  const b = newBoard();
  write(b.db, (c) =>
    c.run(
      "INSERT INTO work_repos(name, url, base, set_by, set_at) VALUES ('web','u','main','A',1)",
    ),
  );
  b.building("r1", "R1");
  write(b.db, (c) => createGroupsTx(c, null, [{ requests: ["r1"], reason: "Together." }], "A", 50));
  expect(startApprovedGroups(b.db)).toBe(1);
  expect(branchMade(b.db, "web", "g1")).toBe(true);
  return b;
}

test("c1: a zero count measured at the current base head leaves the hint null; the base moving wakes it", () => {
  const b = stand();
  baseHead(b, "aaa");
  expect(hint(b)).toBe("g1");
  expect(branchBehind(b.db, "web", "g1", 0, "main", "aaa")).toBe(true);
  expect(hint(b)).toBeNull();
  // The same report again changes nothing.
  expect(branchBehind(b.db, "web", "g1", 0, "main", "aaa")).toBe(false);
  expect(hint(b)).toBeNull();
  baseHead(b, "bbb");
  expect(hint(b)).toBe("g1");
  // The Queue measured at the new head: quiet again.
  expect(branchBehind(b.db, "web", "g1", 0, "main", "bbb")).toBe(true);
  expect(hint(b)).toBeNull();
});

test("c1: a branch behind the base wakes the Queue even when measured at the current head", () => {
  const b = stand();
  baseHead(b, "aaa");
  expect(branchBehind(b.db, "web", "g1", 2, "main", "aaa")).toBe(true);
  expect(hint(b)).toBe("g1");
  expect(branchBehind(b.db, "web", "g1", 0, "main", "aaa")).toBe(true);
  expect(hint(b)).toBeNull();
});

test("c1: a row without a measured commit wakes the Queue", () => {
  const b = stand();
  baseHead(b, "aaa");
  expect(branchBehind(b.db, "web", "g1", 0, "main")).toBe(true);
  expect(hint(b)).toBe("g1");
  // A row from before the column: behind and base kept, no commit.
  expect(branchBehind(b.db, "web", "g1", 0, "main", "aaa")).toBe(true);
  expect(hint(b)).toBeNull();
  write(b.db, (c) => c.run("UPDATE request_groups SET behind_commit=NULL"));
  expect(hint(b)).toBe("g1");
});

test("a repository with no base head known to the server cannot prove a measured count current", () => {
  const b = stand();
  expect(branchBehind(b.db, "web", "g1", 0, "main", "aaa")).toBe(true);
  expect(hint(b)).toBe("g1");
  baseHead(b, "aaa");
  expect(hint(b)).toBeNull();
});
