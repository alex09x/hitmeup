/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The group wire shape carries the urgent flag.

import { describe, expect, test } from "bun:test";
import { groups } from "../src/index.ts";

const group = {
  id: "G1",
  code: "g1",
  state: "done",
  reason: "r",
  decision_id: "D1",
  batch_id: null,
  rev: 3,
  created_at: 1,
  created_by: "p",
  updated_at: 2,
  approved_at: null,
  approved_by: null,
  pr_url: null,
  merged_at: 2,
  end_note: null,
  wait_reason: null,
  released_at: null,
  release_failed_at: null,
  release_steps: [],
  release_tag: null,
  release_repo: null,
  release_url: null,
  release_published_at: null,
  release_run_url: null,
  release_workflow_why: null,
  behind: null,
  behind_at: null,
  behind_base: null,
  merge_state: "idle",
  merge_attempts: 0,
  merge_note: null,
  merging_since: null,
  refusals_total: 0,
  refusal_reason: null,
  urgent: false,
  requests: [],
};

describe("group wire shape", () => {
  test("urgent is part of it", () => {
    expect(groups.Group.parse(group).urgent).toBe(false);
    expect(groups.Group.parse({ ...group, urgent: true }).urgent).toBe(true);
    const { urgent: _u, ...without } = group;
    expect(groups.Group.safeParse(without).success).toBe(false);
    expect(groups.Group.safeParse({ ...group, urgent: 1 }).success).toBe(false);
  });
  test("the urgent body", () => {
    expect(groups.UrgentBody.safeParse({ urgent: true }).success).toBe(true);
    expect(groups.UrgentBody.safeParse({}).success).toBe(false);
  });
});
