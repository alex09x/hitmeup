/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The delete_branch step of a group's end, with fake Git: the group branch is
// deleted and branch_deleted reported, a second pass with the branch gone
// reports it again, a failed delete is retried, and the base or a branch that
// is not a group branch is never deleted.

import { expect, test } from "bun:test";
import { type EndGit, type EndIo, endGroups } from "../src/queue-end.ts";

type Obj = Record<string, unknown>;

function stand(branch: string, failFirst = false) {
  const remote = new Set(["main", "hmu/group/g1", "hmu/other/x"]);
  const deleted: string[] = [];
  const reports: Obj[] = [];
  let fails = failFirst ? 1 : 0;
  const git: EndGit = {
    heads: async () => ({ base: "e".repeat(40), head: "c".repeat(40) }),
    diff: async () => "",
    files: async () => [],
    deleteBranch: async (b) => {
      if (fails-- > 0) throw new Error("the remote refused");
      if (remote.delete(b)) deleted.push(b);
    },
  };
  const head: Omit<EndIo, "git" | "github"> = {
    repo: "web",
    say: () => {},
    call: async (path, body) => {
      if (path === "/groups") {
        return {
          repo: { base: "main" },
          jobs: [{ code: "g1", branch, action: "delete_branch", requests: [] }],
        };
      }
      reports.push((body as Obj).report as Obj);
      return { applied: true };
    },
  };
  const run = () => endGroups(head, async () => ({ git, github: undefined as never }));
  return { remote, deleted, reports, run };
}

test("c1: the group branch is deleted and reported; a second pass with it gone reports again", async () => {
  const s = stand("hmu/group/g1");
  expect(await s.run()).toBe(1);
  expect(s.deleted).toEqual(["hmu/group/g1"]);
  expect(s.remote.has("hmu/group/g1")).toBe(false);
  expect(await s.run()).toBe(1);
  expect(s.deleted).toEqual(["hmu/group/g1"]);
  expect(s.reports).toEqual([{ kind: "branch_deleted" }, { kind: "branch_deleted" }]);
});

test("c1: a failed delete reports nothing and is retried on the next pass", async () => {
  const s = stand("hmu/group/g1", true);
  await expect(s.run()).rejects.toThrow("refused");
  expect(s.reports).toEqual([]);
  expect(await s.run()).toBe(1);
  expect(s.reports).toEqual([{ kind: "branch_deleted" }]);
});

test("c2: the base and a branch that is not a group branch are not deleted", async () => {
  for (const branch of ["main", "hmu/other/x", "hmu/group/g0", "hmu/group/g1/x"]) {
    const s = stand(branch);
    expect(await s.run()).toBe(0);
    expect(s.deleted).toEqual([]);
    expect(s.reports).toEqual([]);
    expect(s.remote.has("main")).toBe(true);
  }
});
