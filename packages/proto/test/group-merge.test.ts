/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The wire shapes of the group merge Run.

import { describe, expect, test } from "bun:test";
import {
  GROUP_CONFLICT_PATHS_MAX,
  GROUP_MERGE_ATTEMPTS,
  GROUP_MERGE_REASON_MAX,
  GROUP_MERGE_REFUSAL_EXPIRY_MS,
  GROUP_MERGE_REFUSAL_LEAD_DELAY_MS,
  GroupMergeClaim,
  GroupMergeJob,
  GroupMergeLanding,
  GroupMergeReady,
  GroupMergeRefused,
  GroupMergeResult,
  GroupSyncConflict,
  groupMergeRunRef,
} from "../src/index.ts";

const a = "a".repeat(40);
const b = "b".repeat(40);
const c = "c".repeat(40);

const job = {
  project: "site",
  group: "g1",
  branch: "hmu/group/g1",
  repo: "site",
  repo_url: "https://example.test/site.git",
  base: "main",
  paths: ["a.txt"],
  attempt: 1,
  profile: { name: "default", checks: [["bun", "test"]], timeout_s: 600 },
  rules: { text: "be kind", keys: [] },
  run_limit_s: 1800,
};
const ok = {
  status: "ok",
  claim: "K1",
  fence: 1,
  old_head: a,
  base_sha: b,
  head_sha: c,
  ref: "refs/heads/x",
};

describe("group merge wire shapes", () => {
  test("validates refusal reports and exposes their timing", () => {
    expect(GROUP_MERGE_REFUSAL_LEAD_DELAY_MS).toBe(20 * 60 * 1000);
    expect(GROUP_MERGE_REFUSAL_EXPIRY_MS).toBe(5 * 60 * 1000);
    expect(GroupMergeRefused.parse({ attempt: 1, reason: "no suitable slot" })).toEqual({
      attempt: 1,
      reason: "no suitable slot",
    });
    expect(GroupMergeRefused.safeParse({ attempt: 1, reason: "" }).success).toBe(false);
    expect(
      GroupMergeRefused.safeParse({ attempt: 1, reason: "x".repeat(GROUP_MERGE_REASON_MAX + 1) })
        .success,
    ).toBe(false);
    expect(GroupMergeRefused.safeParse({ reason: "no suitable slot" }).success).toBe(false);
  });
  test("attempts constant and run ref", () => {
    expect(GROUP_MERGE_ATTEMPTS).toBe(2);
    expect(groupMergeRunRef("G1", "01ABC")).toBe("refs/heads/hmu/merge-g1/01abc");
  });

  test("accepts valid shapes", () => {
    expect(GroupMergeJob.parse(job).paths).toEqual(["a.txt"]);
    expect(GroupMergeClaim.parse({ claim: "K1", fence: 1, lease_until: 100, job }).fence).toBe(1);
    expect(GroupMergeResult.parse(ok).status).toBe("ok");
    expect(
      GroupMergeResult.parse({ status: "failed", claim: "K1", fence: 1, reason: "marker left" })
        .status,
    ).toBe("failed");
    const ready = {
      project: "site",
      group: "g1",
      branch: "b",
      base: "main",
      old_head: a,
      base_sha: b,
      head_sha: c,
      ref: "refs/heads/x",
    };
    expect(GroupMergeReady.parse(ready).head_sha).toBe(c);
    expect(GroupMergeLanding.parse({ status: "landed", head_sha: c }).status).toBe("landed");
    expect(GroupMergeLanding.parse({ status: "stale", head_sha: c }).status).toBe("stale");
    expect(
      GroupMergeLanding.parse({ status: "refused", head_sha: c, reason: "wrong parents" }).status,
    ).toBe("refused");
    expect(GroupSyncConflict.parse({ repo: "site", base: "main", branch: "b" }).paths).toEqual([]);
  });

  test("rejects a bad sha", () => {
    expect(GroupMergeResult.safeParse({ ...ok, head_sha: "xyz" }).success).toBe(false);
    expect(GroupMergeResult.safeParse({ ...ok, old_head: "A".repeat(40) }).success).toBe(false);
    expect(GroupMergeLanding.safeParse({ status: "landed", head_sha: "abc" }).success).toBe(false);
    // A stale or refused report names the merge commit it is about.
    expect(GroupMergeLanding.safeParse({ status: "stale" }).success).toBe(false);
    expect(GroupMergeLanding.safeParse({ status: "refused", reason: "x" }).success).toBe(false);
  });

  test("rejects too many paths", () => {
    const many = Array.from({ length: GROUP_CONFLICT_PATHS_MAX + 1 }, (_, i) => `f${i}`);
    expect(GroupMergeJob.safeParse({ ...job, paths: many }).success).toBe(false);
    expect(
      GroupSyncConflict.safeParse({ repo: "r", base: "m", branch: "b", paths: many }).success,
    ).toBe(false);
  });

  test("rejects a result without a claim, an empty reason, a bad attempt", () => {
    const { claim: _claim, ...noClaim } = ok;
    expect(GroupMergeResult.safeParse(noClaim).success).toBe(false);
    expect(
      GroupMergeResult.safeParse({ status: "failed", claim: "K1", fence: 1, reason: "" }).success,
    ).toBe(false);
    expect(GroupMergeLanding.safeParse({ status: "refused" }).success).toBe(false);
    expect(GroupMergeJob.safeParse({ ...job, attempt: 3 }).success).toBe(false);
  });
});
