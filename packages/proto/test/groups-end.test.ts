/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The end report kinds of a refused merge, a sync and a deleted branch.

import { describe, expect, test } from "bun:test";
import { GROUP_MERGE_REFUSALS_MAX, groups } from "../src/index.ts";

const a = "a".repeat(40);
const b = "b".repeat(40);
const refused = { kind: "merge_refused", head: a, base_sha: b, reason: "behind", detail: "ci" };

describe("end report kinds", () => {
  test("limit is 3", () => {
    expect(GROUP_MERGE_REFUSALS_MAX).toBe(3);
    expect(groups.GROUP_MERGE_REFUSALS_MAX).toBe(3);
  });
  test("valid bodies parse", () => {
    for (const r of ["behind", "conflict", "other"]) {
      expect(groups.EndReport.safeParse({ ...refused, reason: r }).success).toBe(true);
    }
    expect(groups.EndReport.safeParse({ kind: "synced", head: a }).success).toBe(true);
    expect(groups.EndReport.safeParse({ kind: "sync_conflict", paths: ["x.ts"] }).success).toBe(
      true,
    );
    expect(groups.EndReport.safeParse({ kind: "branch_deleted" }).success).toBe(true);
  });
  test("bad bodies are rejected", () => {
    const bad = [
      { ...refused, reason: "stale" },
      { kind: "merge_refused", base_sha: b, reason: "other", detail: "" },
      { ...refused, detail: "x".repeat(2_001) },
      { kind: "synced" },
      { kind: "sync_conflict", paths: [""] },
      { kind: "branch_deleted", extra: 1 },
    ];
    for (const body of bad) expect(groups.EndReport.safeParse(body).success).toBe(false);
  });
  test("job fields", () => {
    expect(groups.GroupJobSync.parse(null)).toBeNull();
    expect(groups.GroupJobSync.safeParse({ old_head: a, base_sha: b }).success).toBe(true);
    expect(groups.GroupJobSync.safeParse({ old_head: a }).success).toBe(false);
    expect(groups.GroupJobAction.safeParse("sync").success).toBe(true);
    expect(groups.GroupJobAction.safeParse("delete_branch").success).toBe(true);
    expect(groups.GroupJobAction.safeParse("merge").success).toBe(false);
  });
});
