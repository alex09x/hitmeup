/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The GitHub client against the fake GitHub API and a bare repository.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GithubError, github } from "../src/github.ts";
import { type FakeGithub, fakeGh, git, startFakeGithub } from "./fake-github.ts";

let fake: FakeGithub;
let tmp: string;
let work: string;
let gh: string;

function commit(file: string): string {
  writeFileSync(join(work, file), file);
  git(work, "add", file);
  git(work, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", file);
  return git(work, "rev-parse", "HEAD");
}

beforeAll(() => {
  fake = startFakeGithub();
  tmp = mkdtempSync(join(tmpdir(), "gh-test-"));
  work = join(tmp, "work");
  git(tmp, "init", "-q", "-b", "main", work);
  git(work, "remote", "add", "origin", fake.remote);
  gh = fakeGh(tmp, "tok-123");
});
afterAll(() => {
  fake.stop();
  rmSync(tmp, { recursive: true, force: true });
});

const client = () => github({ repo: fake.repo, apiBase: fake.apiBase, gh });

describe("rules", () => {
  test("required checks and the PR rule; a branch without rules", async () => {
    fake.setRules("main", { contexts: ["build", "test"], requirePullRequest: true });
    expect(await client().branchRules("main")).toEqual({
      protected: true,
      requiredChecks: ["build", "test"],
      requiredPullRequest: true,
    });
    expect(await client().branchRules("dev")).toEqual({
      protected: false,
      requiredChecks: [],
      requiredPullRequest: false,
    });
  });

  test("rules from a ruleset count too", async () => {
    fake.setRuleset("rs", { contexts: ["ci"], requirePullRequest: true });
    expect(await client().branchRules("rs")).toEqual({
      protected: true,
      requiredChecks: ["ci"],
      requiredPullRequest: true,
    });
    fake.setRuleset("rs", null);
  });
});

describe("pull requests", () => {
  test("an open PR is found by its head branch; merge happens on fast-forward", async () => {
    commit("a");
    git(work, "push", "-q", "origin", "main");
    const head = commit("b");
    git(work, "push", "-q", "origin", "HEAD:refs/heads/hitmeup/t-1");
    const c = client();
    expect(await c.findOpenPull("hitmeup/t-1")).toBeUndefined();
    const pr = await c.openPull({ head: "hitmeup/t-1", base: "main", title: "T" });
    expect(pr.headSha).toBe(head);
    expect((await c.findOpenPull("hitmeup/t-1"))?.number).toBe(pr.number);
    expect(await c.pullState(pr.number)).toEqual({ state: "open", base: "main" });
    git(work, "push", "-q", "origin", "HEAD:refs/heads/main");
    expect(git(fake.remote, "rev-parse", "main")).toBe(head);
    expect(await c.pullState(pr.number)).toEqual({ state: "merged", base: "main" });
    expect(await c.findOpenPull("hitmeup/t-1")).toBeUndefined();
    await c.deleteBranch("hitmeup/t-1");
    await c.deleteBranch("hitmeup/t-1");
    // A merged PR stays merged after its branch is deleted.
    expect((await c.pullState(pr.number)).state).toBe("merged");
    // Other 422 answers are real failures.
    const err = await c.deleteBranch("main").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GithubError);
  });

  test("a closed PR is closed, not merged", async () => {
    commit("c");
    git(work, "push", "-q", "origin", "HEAD:refs/heads/hitmeup/t-2");
    const pr = await client().openPull({ head: "hitmeup/t-2", base: "main", title: "U" });
    fake.closePull(pr.number);
    expect((await client().pullState(pr.number)).state).toBe("closed");
  });
});

describe("checks", () => {
  test("pending, green and red from runs and statuses", async () => {
    const sha = "abc123";
    const c = client();
    fake.setRuns(sha, [{ name: "build", status: "in_progress", conclusion: null }]);
    expect((await c.checkState(sha)).state).toBe("pending");
    fake.setRuns(sha, [{ name: "build", status: "completed", conclusion: "success" }]);
    fake.setStatuses(sha, [{ context: "ci/x", state: "pending" }]);
    expect((await c.checkState(sha)).state).toBe("pending");
    fake.setStatuses(sha, [{ context: "ci/x", state: "success" }]);
    expect(await c.checkState(sha)).toEqual({ state: "green", failing: [] });
    fake.setRuns(sha, [
      { name: "build", status: "completed", conclusion: "failure" },
      { name: "lint", status: "completed", conclusion: "success" },
    ]);
    fake.setStatuses(sha, [{ context: "ci/x", state: "error" }]);
    expect(await c.checkState(sha)).toEqual({ state: "red", failing: ["build", "ci/x"] });
  });

  test("later pages of runs and statuses count", async () => {
    const ok = (n: number) =>
      Array.from({ length: n }, (_, i) => ({
        name: `r${i}`,
        status: "completed" as const,
        conclusion: "success",
      }));
    const c = client();
    fake.setRuns("a1", [...ok(100), { name: "late", status: "completed", conclusion: "failure" }]);
    expect(await c.checkState("a1")).toEqual({ state: "red", failing: ["late"] });
    fake.setRuns("b2", [...ok(100), { name: "slow", status: "in_progress", conclusion: null }]);
    expect((await c.checkState("b2")).state).toBe("pending");
    const sts = Array.from({ length: 100 }, (_, i) => ({
      context: `s${i}`,
      state: "success" as const,
    }));
    fake.setStatuses("c3", [...sts, { context: "bad", state: "failure" }]);
    expect(await c.checkState("c3")).toEqual({ state: "red", failing: ["bad"] });
  });
});

describe("login", () => {
  test("the token is the gh login at call time; no login is a clear error", async () => {
    fake.tokens.length = 0;
    await client().branchRules("main");
    expect(new Set(fake.tokens)).toEqual(new Set(["tok-123"]));
    const noLogin = fakeGh(mkdtempSync(join(tmp, "n-")), undefined);
    const none = github({ repo: fake.repo, apiBase: fake.apiBase, gh: noLogin });
    const err = await none.branchRules("main").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GithubError);
    expect((err as Error).message).toContain("no GitHub login");
    const missing = github({ repo: fake.repo, apiBase: fake.apiBase, gh: join(tmp, "nope") });
    const msg = await missing.branchRules("main").catch((e: unknown) => (e as Error).message);
    expect(msg).toContain("no GitHub login");
  });
});
