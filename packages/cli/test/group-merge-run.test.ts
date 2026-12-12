/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The group merge Run against a local origin with a scripted agent: the
// base and the group branch changed one file differently. The result is a
// merge commit with the parents [group head, base] in that order, kept in the
// store under the Run's ref and never pushed; a resolution that keeps the group
// version of every file is still such a merge; a marker left, a red check and
// a failed agent are failed reports with the reason.

import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { groupMergeRunRef } from "@hitmeup/proto";
import { BRANCH, mergeWith, type Stand, stand } from "./group-merge-support.ts";

setDefaultTimeout(60_000);

const RESOLVE = "printf 'group\\nbase\\n' > shared.txt";

/** The origin's group head and base before the Run. */
const before = (s: Stand) => ({ head: s.o("rev-parse", BRANCH), base: s.o("rev-parse", "main") });

const ok = (r: Awaited<ReturnType<typeof mergeWith>>) => {
  if (r.status !== "ok") throw new Error(`the Run failed: ${r.reason}`);
  return r;
};

describe("a group merge Run", () => {
  test("merges the base into the group branch: parents [group head, base], the file resolved", async () => {
    const s = stand();
    const was = before(s);
    const r = ok(await mergeWith(s, RESOLVE));
    expect(r.old_head).toBe(was.head);
    expect(r.base_sha).toBe(was.base);
    expect(s.s("rev-list", "--parents", "-n", "1", r.head_sha).split(" ")).toEqual([
      r.head_sha,
      was.head,
      was.base,
    ]);
    const text = s.s("show", `${r.head_sha}:shared.txt`);
    expect(text).toBe("group\nbase");
    expect(text).not.toContain("<<<<<<<");
    expect(text).not.toContain(">>>>>>>");
    expect(s.s("show", `${r.head_sha}:a.txt`)).toBe("a");
    expect(r.checks.length).toBe(1);
    expect(r.checks[0]?.exit).toBe(0);
  });

  test("a resolution that keeps the group version of every file is a two-parent merge, not a failure", async () => {
    const s = stand();
    const was = before(s);
    const r = ok(await mergeWith(s, "cp ../candidate/shared.txt shared.txt"));
    expect(s.s("rev-parse", `${r.head_sha}^{tree}`)).toBe(s.s("rev-parse", `${was.head}^{tree}`));
    expect(r.head_sha).not.toBe(was.head);
    expect(s.s("rev-parse", `${r.head_sha}^1`)).toBe(was.head);
    expect(s.s("rev-parse", `${r.head_sha}^2`)).toBe(was.base);
  });

  test("never pushes: the origin stays as it was, the commit is in the store under the reported ref", async () => {
    const s = stand();
    const was = before(s);
    const r = ok(await mergeWith(s, RESOLVE));
    expect(before(s)).toEqual(was);
    expect(r.ref).toBe(groupMergeRunRef("G1", s.claim.claim));
    expect(s.s("rev-parse", r.ref)).toBe(r.head_sha);
    expect(s.o("for-each-ref", "--format=%(refname)", "refs/heads/hmu/merge-g1")).toBe("");
    // The origin does not even hold the merge commit.
    expect(() => s.o("cat-file", "-e", r.head_sha)).toThrow();
  });

  test("a conflict marker left is a failed report with the reason", async () => {
    const s = stand();
    const r = await mergeWith(s, "true");
    expect(r.status).toBe("failed");
    if (r.status === "failed") expect(r.reason).toContain("conflict markers");
  });

  test("a red profile check is a failed report with the reason", async () => {
    const s = stand([["sh", "-c", "echo the check is red; exit 1"]]);
    const r = await mergeWith(s, RESOLVE);
    expect(r.status).toBe("failed");
    if (r.status === "failed") {
      expect(r.reason).toContain("A profile check did not pass");
      expect(r.reason).toContain("the check is red");
    }
  });

  test("a failed agent is a failed report with the reason", async () => {
    const s = stand();
    const r = await mergeWith(s, `${RESOLVE}; echo gave up >&2; exit 3`);
    expect(r.status).toBe("failed");
    if (r.status === "failed") expect(r.reason).toContain("The agent failed");
  });
});
