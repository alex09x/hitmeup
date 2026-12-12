/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A base-sync conflict of a merging group goes to the group merge Run; when the
// Run's merge lands the group goes through the CI on the new head.

import { expect, test } from "bun:test";
import { read, write } from "../src/conn.ts";
import { requestGroup } from "../src/project/request-groups.ts";
import { branchMade } from "../src/project/request-groups-branch.ts";
import {
  claimMerge,
  mergeLanding,
  mergeReport,
  syncConflict,
  wantedMerges,
} from "../src/project/request-groups-merge.ts";
import { startApprovedGroups } from "../src/project/request-groups-order.ts";
import { createGroupsTx } from "../src/project/request-groups-write.ts";
import { newBoard } from "./board-support.ts";

const OLD = "a".repeat(40);
const BASE = "b".repeat(40);
const HEAD = "c".repeat(40);
const CONFLICT = { branch: "hmu/group/g1", base: "main", paths: ["a.txt"] };

function merging(sync: "wanted" | "idle") {
  const b = newBoard();
  b.building("R1", "r1");
  write(b.db, (c) =>
    c.run(
      "INSERT INTO work_repos(name, url, base, set_by, set_at) VALUES ('web', 'u', 'main', 'A', 1)",
    ),
  );
  write(b.db, (c) => createGroupsTx(c, null, [{ requests: ["r1"], reason: "One." }], "A", 50));
  startApprovedGroups(b.db);
  expect(branchMade(b.db, "web", "g1")).toBe(true);
  write(b.db, (c) =>
    c
      .query(
        "UPDATE request_groups SET state='merging', review_head=?1, ci_green_at=5, sync_state=?2, sync_old_head=?1, sync_base=?3 WHERE code='g1'",
      )
      .run(OLD, sync, BASE),
  );
  return b;
}

test("c1: a sync conflict on a merging group with sync wanted makes the merge wanted", () => {
  const b = merging("wanted");
  expect(syncConflict(b.db, "web", "g1", CONFLICT)).toEqual({
    applied: true,
    state: "wanted",
    failed: [],
  });
  expect(requestGroup(b.db, "g1")).toMatchObject({ state: "merging" });
  expect(wantedMerges(b.db).jobs).toHaveLength(1);
});

test("c1: a merging group without a wanted sync is not served", () => {
  const b = merging("idle");
  expect(syncConflict(b.db, "web", "g1", CONFLICT)).toBeNull();
});

test("c2: the landed merge returns the group to full_test on the new head", () => {
  const b = merging("wanted");
  syncConflict(b.db, "web", "g1", CONFLICT);
  const c = claimMerge(b.db, "g1", 60_000)?.claim;
  if (c === undefined) throw new Error("not claimed");
  mergeReport(b.db, "g1", {
    status: "ok",
    claim: c.claim,
    fence: c.fence,
    old_head: OLD,
    base_sha: BASE,
    head_sha: HEAD,
    ref: "refs/heads/hmu/merge-g1/r1",
    checks: [],
  });
  expect(mergeLanding(b.db, "web", "g1", { status: "landed", head_sha: HEAD })).toMatchObject({
    applied: true,
    state: "idle",
  });
  expect(requestGroup(b.db, "g1")).toMatchObject({ state: "full_test" });
  const row = read(b.db, (c) =>
    c
      .query<{ review_head: string; ci_green_at: number | null; sync_state: string }, []>(
        "SELECT review_head, ci_green_at, sync_state FROM request_groups WHERE code='g1'",
      )
      .get(),
  );
  expect(row).toEqual({ review_head: HEAD, ci_green_at: null, sync_state: "idle" });
});
