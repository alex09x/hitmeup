/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The group-branch conflict report of the Queue.

import { describe, expect, test } from "bun:test";
import { GROUP_CONFLICT_PATHS_MAX, GroupConflict } from "../src/index.ts";

describe("GroupConflict", () => {
  test("accepts a valid report", () => {
    const r = GroupConflict.parse({ branch: "hmu/group/g1", paths: ["a.txt", "src/b.ts"] });
    expect(r.paths).toEqual(["a.txt", "src/b.ts"]);
    expect(GroupConflict.parse({ branch: "hmu/group/g1" }).paths).toEqual([]);
  });

  test("rejects an invalid one", () => {
    expect(GroupConflict.safeParse({ paths: [] }).success).toBe(false);
    expect(GroupConflict.safeParse({ branch: "", paths: [] }).success).toBe(false);
    expect(GroupConflict.safeParse({ branch: "b", paths: [""] }).success).toBe(false);
    expect(GroupConflict.safeParse({ branch: "b", paths: [1] }).success).toBe(false);
    const many = Array.from({ length: GROUP_CONFLICT_PATHS_MAX + 1 }, (_, i) => `f${i}`);
    expect(GroupConflict.safeParse({ branch: "b", paths: many }).success).toBe(false);
  });
});
