/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A Ticket of a group is built, fixed and reviewed on the group's branch: the
// hand-off's repo.group_branch is fetched instead of the base, base_sha of the
// candidate is that branch's head, and the review's changed paths hold only
// the Ticket's own files, though the base moved on after the branch was made.

import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { work } from "@hitmeup/proto";
import { build } from "../src/runner-build.ts";
import { parseRunnerConfig } from "../src/runner-config.ts";
import { Git } from "../src/runner-git.ts";
import { reviewChanges } from "../src/runner-git-merge.ts";
import { Job } from "../src/runner-job.ts";
import { startBranch } from "../src/runner-start.ts";

const OWNER = { name: "Test Owner", email: "owner@example.org" };
const GROUP = "hmu/group/g1";
const never = new Promise<string>(() => {});
const git = new Git(["PATH", "HOME"], OWNER);
const plain = async (cwd: string, list: string[]) =>
  Git.said(await git.run(cwd, undefined, list), list);

/** A bare origin: main at `first`, the group branch made from it, then main moved on by `base-only.txt`. */
async function origin(dir: string) {
  const seed = join(dir, "seed");
  mkdirSync(seed, { recursive: true });
  await plain(seed, ["init", "--quiet", "-b", "main"]);
  writeFileSync(join(seed, "README.md"), "# web\n");
  await plain(seed, ["add", "--all"]);
  await plain(seed, ["commit", "--quiet", "-m", "first"]);
  const url = join(dir, "origin.git");
  await plain(dir, ["clone", "--quiet", "--bare", "--", seed, url]);
  const groupHead = (await plain(seed, ["rev-parse", "HEAD"])).trim();
  await plain(seed, ["push", "--quiet", url, `HEAD:refs/heads/${GROUP}`]);
  writeFileSync(join(seed, "base-only.txt"), "came with the newer base\n");
  await plain(seed, ["add", "--all"]);
  await plain(seed, ["commit", "--quiet", "-m", "base moved on"]);
  await plain(seed, ["push", "--quiet", url, "HEAD:refs/heads/main"]);
  const mainHead = (await plain(seed, ["rev-parse", "HEAD"])).trim();
  return { url, groupHead, mainHead };
}

const handoff = (
  url: string,
  purpose: string,
  checks: string[][],
  repoExtra: object,
  previous: unknown,
) => ({
  run: { id: "R1", purpose, ref: "refs/heads/hmu/web-1/r1", fence: 1 },
  repo: { name: "web", url, base: "main", ...repoExtra },
  profile: { name: "web", rev: 1, repo: "web", checks, timeout_s: 60 },
  author: OWNER,
  ticket: { name: "web#1", title: "The page", text: "x", criteria: [], fix_round: 1 },
  request: { code: "web", title: "Site", text: "a site" },
  previous,
});

async function setup() {
  const d = mkdtempSync(join(tmpdir(), "hmu-gbase-"));
  const o = await origin(d);
  const checks = [["true"]];
  const digest = work.profileDigest("web", 1, "web", checks, 60);
  const cfg = (file: string) =>
    parseRunnerConfig(
      "p",
      JSON.stringify({
        agent_id: "A",
        command: ["sh", "-c", `echo ${file} > ${file}`],
        repos: { web: { url: o.url, base: "main" } },
        profiles: { web: { rev: 1, sha256: digest } },
        git_env: ["PATH", "HOME"],
      }),
      "A",
      true,
    );
  const go = async (
    purpose: string,
    file: string,
    id: string,
    extra: object,
    previous: unknown,
  ) => {
    const c = cfg(file);
    const h = handoff(o.url, purpose, checks, extra, previous);
    h.run.id = id;
    const job = new Job({
      cfg: c,
      state: join(d, "state"),
      addr: "shop/builder",
      handoff: h,
      argv: c.command,
      managed: false,
      cancel: never,
    });
    const [end] = await build(job);
    return end.result as { base_sha: string; head_sha: string };
  };
  return { d, ...o, go };
}

const names = async (store: string, base: string, head: string) =>
  (await plain(store, ["diff", "--name-only", base, head])).split("\n").filter(Boolean);

describe("a build for a Ticket of a group", () => {
  test("starts from the group branch: base_sha is its head, the change is the Ticket's own", async () => {
    const s = await setup();
    const r = await s.go("build", "ticket.txt", "R1", { group_branch: GROUP }, null);
    expect(r.base_sha).toBe(s.groupHead);
    expect(r.base_sha).not.toBe(s.mainHead);
    expect(r.head_sha).not.toBe(r.base_sha);
    expect(await names(s.url, r.base_sha, r.head_sha)).toEqual(["ticket.txt"]);
  }, 30_000);

  test("the review is given only the Ticket's own files", async () => {
    const s = await setup();
    const r = await s.go("build", "ticket.txt", "R1", { group_branch: GROUP }, null);
    const scope = mkdtempSync(join(tmpdir(), "hmu-gbase-scope-"));
    await reviewChanges(git, s.url, r.base_sha, r.head_sha, scope);
    const lines = readFileSync(join(scope, "changed-paths.jsonl"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as { path: string });
    expect(lines.map((l) => l.path)).toEqual(["ticket.txt"]);
  }, 30_000);

  test("a fix starts from and is measured against the group branch", async () => {
    const s = await setup();
    const b = await s.go("build", "ticket.txt", "R1", { group_branch: GROUP }, null);
    const f = await s.go(
      "fix",
      "fix.txt",
      "R2",
      { group_branch: GROUP },
      { ref: "refs/hmu/run/r1", head_sha: b.head_sha, run: "R1" },
    );
    expect(f.base_sha).toBe(s.groupHead);
    expect((await names(s.url, f.base_sha, f.head_sha)).sort()).toEqual(["fix.txt", "ticket.txt"]);
  }, 30_000);
});

describe("a build for a Ticket outside a group", () => {
  test("still starts from the base", async () => {
    const s = await setup();
    const r = await s.go("build", "ticket.txt", "R1", {}, null);
    expect(r.base_sha).toBe(s.mainHead);
    expect(await names(s.url, r.base_sha, r.head_sha)).toEqual(["ticket.txt"]);
  }, 30_000);
});

describe("startBranch", () => {
  test("is the base without a group branch, the group branch with one, and refuses a bad name", () => {
    expect(startBranch({ repo: { base: "main" } })).toBe("main");
    expect(startBranch({ repo: { base: "main", group_branch: GROUP } })).toBe(GROUP);
    expect(() => startBranch({ repo: { base: "main", group_branch: "--evil" } })).toThrow();
  });
});
