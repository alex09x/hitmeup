/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A group behind its base: the refused merge is reported with its reason, the
// sync step updates the branch and reports `synced` only when the new head is
// seen on GitHub and on the remote branch, nothing is merged meanwhile, and a
// restart with the head already moved asks update-branch no second time. The
// GitHub and Git are fakes; mergePull's classification runs on a fake request.

import { expect, test } from "bun:test";
import type { Github } from "../src/github.ts";
import { GithubError } from "../src/github.ts";
import { groupGithub, MergeRefused } from "../src/github-group.ts";
import { type EndIo, endGroups } from "../src/queue-end.ts";

type Obj = Record<string, unknown>;
const OLD = "a".repeat(40);
const NEW = "b".repeat(40);
const BASE = "c".repeat(40);
const MERGE = "d".repeat(40);

interface Fake {
  prHead: string;
  remoteHead: string;
  refuse: "behind" | "conflict" | "other" | null;
  /** What update-branch does: moves the heads, accepts but lags, fails, or conflicts. */
  update: "moves" | "lags" | "fails" | "conflict";
  calls: string[];
  reports: Obj[];
  said: string[];
}

function stand(f: Partial<Fake> = {}) {
  const s: Fake = {
    prHead: OLD,
    remoteHead: OLD,
    refuse: null,
    update: "moves",
    calls: [],
    reports: [],
    said: [],
    ...f,
  };
  const io: Pick<EndIo, "call" | "repo" | "say"> = {
    repo: "web",
    say: (t) => s.said.push(t),
    call: async (_p, body) => {
      if (_p === "/groups") return { repo: { base: "main" }, jobs: [] };
      s.reports.push((body as Obj).report as Obj);
      return {};
    },
  };
  const tools = async () => ({
    git: {
      heads: async () => ({ base: BASE, head: s.remoteHead }),
      diff: async () => "",
      files: async () => [],
      conflicts: async () => ["src/a.ts"],
    },
    github: {
      findOpenPull: async () => ({ number: 5, url: "https://x/pull/5", headSha: s.prHead }),
      openPull: async () => ({ number: 5, url: "https://x/pull/5", headSha: s.prHead }),
      branchRules: async () => ({ requiredChecks: ["ci"] }),
      checkNames: async () => ["ci"],
      checkState: async () => ({ state: "green" as const, failing: [] }),
      failureNotes: async () => "",
      pullState: async () => ({ state: "open" as const, base: "main" }),
      mergePull: async (_n: number, _t: string, sha: string) => {
        s.calls.push(`merge:${sha.slice(0, 1)}`);
        if (s.refuse !== null && sha === OLD) {
          throw new MergeRefused("refused", 405, s.refuse, `refused as ${s.refuse}`);
        }
        return MERGE;
      },
      updateBranch: async () => {
        s.calls.push("update");
        if (s.update === "fails") throw new GithubError("GitHub is down", 502);
        if (s.update === "conflict")
          return { result: "conflict" as const, detail: "merge conflict" };
        if (s.update === "moves") {
          s.prHead = NEW;
          s.remoteHead = NEW;
        }
        return { result: "accepted" as const, detail: "" };
      },
      mergedHead: async () => NEW,
      mergedSha: async () => MERGE,
      closeIssue: async () => {},
    },
  });
  const pass = async (job: Obj) => {
    const jobs = [
      {
        code: "g1",
        branch: "hmu/group/g1",
        head: OLD,
        pr_number: 5,
        landed: [],
        issues: [],
        landing: "direct",
        requests: [{ code: "site", title: "Site", issue_number: null }],
        ...job,
      },
    ];
    const withJobs: typeof io = {
      ...io,
      call: async (p, b) => (p === "/groups" ? { repo: { base: "main" }, jobs } : io.call(p, b)),
    };
    return endGroups(withJobs, tools);
  };
  return { s, pass };
}

const SYNC = { action: "sync", sync: { old_head: OLD, base_sha: BASE } };

test("c1: a merge refused as behind is reported, the branch is updated, ci runs on the new head, the second merge passes", async () => {
  const { s, pass } = stand({ refuse: "behind" });
  expect(await pass({ action: "merge" })).toBe(1);
  expect(s.reports).toEqual([
    {
      kind: "merge_refused",
      head: OLD,
      base_sha: BASE,
      reason: "behind",
      detail: "refused as behind",
    },
  ]);
  expect(await pass(SYNC)).toBe(1);
  expect(s.reports.at(-1)).toEqual({ kind: "synced", head: NEW });
  expect(await pass({ action: "ci", head: NEW })).toBe(1);
  expect(s.reports.at(-1)).toEqual({ kind: "ci_green", head: NEW });
  // GitHub's open PR now has the new head, so the merge goes through.
  expect(await pass({ action: "merge", head: NEW })).toBe(1);
  expect(s.reports.at(-1)).toEqual({ kind: "merged", sha: MERGE });
  expect(s.calls).toEqual(["merge:a", "update", "merge:b"]);
});

test("c2: update-branch pending or failing stays pending, no merge, and the next pass retries", async () => {
  const { s, pass } = stand({ update: "lags" });
  expect(await pass(SYNC)).toBe(0);
  expect(s.reports).toEqual([]);
  s.update = "fails";
  expect(await pass(SYNC)).toBe(0);
  expect(s.reports).toEqual([]);
  expect(s.said.join("\n")).toContain("update-branch failed");
  s.update = "moves";
  expect(await pass(SYNC)).toBe(1);
  expect(s.reports).toEqual([{ kind: "synced", head: NEW }]);
  expect(s.calls).toEqual(["update", "update", "update"]);
});

test("c2: the PR head moved but the remote branch has not: still pending, no second update-branch", async () => {
  const { s, pass } = stand({ prHead: NEW, remoteHead: OLD });
  // The remote is still the old head, so the PR head cannot be proven yet.
  expect(await pass(SYNC)).toBe(0);
  expect(s.reports).toEqual([]);
  expect(s.calls).toEqual([]);
});

test("c2: after a restart with the head already moved, synced is reported without update-branch", async () => {
  const { s, pass } = stand({ prHead: NEW, remoteHead: NEW });
  expect(await pass(SYNC)).toBe(1);
  expect(s.reports).toEqual([{ kind: "synced", head: NEW }]);
  expect(s.calls).toEqual([]);
});

test("c3: a 422 from update-branch is reported as sync_conflict with the paths", async () => {
  const { s, pass } = stand({ update: "conflict" });
  expect(await pass(SYNC)).toBe(1);
  expect(s.reports).toEqual([{ kind: "sync_conflict", paths: ["src/a.ts"] }]);
});

test("c3: every refusal is reported with its reason, none is thrown away", async () => {
  for (const reason of ["conflict", "other"] as const) {
    const { s, pass } = stand({ refuse: reason });
    expect(await pass({ action: "merge" })).toBe(1);
    expect(s.reports).toEqual([
      { kind: "merge_refused", head: OLD, base_sha: BASE, reason, detail: `refused as ${reason}` },
    ]);
  }
});

function pulls(put: { status: number; json: unknown }, pr: Obj) {
  const g = {
    request: async (method: string, path: string) => {
      if (method === "PUT") return put;
      expect(path).toContain("/pulls/5");
      return { status: 200, json: pr };
    },
  } as unknown as Github;
  return groupGithub(g, "o/r");
}

test("c3: mergePull names the reason: BEHIND, 405 naming a required check, conflict, other", async () => {
  const reasonOf = async (status: number, message: string, pr: Obj) => {
    const e = await pulls({ status, json: { message } }, pr)
      .mergePull(5, "t", OLD)
      .catch((x) => x);
    expect(e).toBeInstanceOf(MergeRefused);
    return (e as MergeRefused).reason;
  };
  expect(await reasonOf(405, "Pull Request is not mergeable", { mergeable_state: "behind" })).toBe(
    "behind",
  );
  expect(await reasonOf(405, 'Required status check "ci" is expected.', {})).toBe("behind");
  expect(await reasonOf(405, "Pull Request is not mergeable", { mergeable_state: "dirty" })).toBe(
    "conflict",
  );
  expect(await reasonOf(409, "Head branch was modified. Review and try the merge again.", {})).toBe(
    "other",
  );
});

test("updateBranch: 202 is accepted, 422 a conflict, a changed head is moved", async () => {
  const call = (status: number, message = "") =>
    pulls({ status, json: { message } }, {}).updateBranch(5, OLD);
  expect((await call(202)).result).toBe("accepted");
  expect((await call(422, "merge conflict between base and head")).result).toBe("conflict");
  expect((await call(422, "expected head sha didn't match current head ref.")).result).toBe(
    "moved",
  );
});
