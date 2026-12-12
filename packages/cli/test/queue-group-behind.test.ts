/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The Queue measures how many commits of the base a group branch lacks after
// its sync attempt in the branch pass and reports it to the server (no Rust
// counterpart): the number of base commits missing when a conflict blocks the
// sync, and 0 after a clean sync.

import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeBranches } from "../src/queue-branches.ts";
import { ensureBranch } from "../src/queue-group.ts";
import type { RunnerConfig } from "../src/runner-config.ts";
import { transport } from "../src/runner-git-author.ts";
import { git } from "./runner-support.ts";

setDefaultTimeout(60_000);

const BRANCH = "hmu/group/g1";
const P = "01HZZZZZZZZZZZZZZZZZZZZZZ1";

/** An origin with `main` (a.txt, shared.txt) and the group branch made from it. */
async function stand() {
  const dir = mkdtempSync(join(tmpdir(), "hmu-behind-"));
  const origin = join(dir, "origin.git");
  const work = join(dir, "work");
  const store = join(dir, "store.git");
  mkdirSync(work);
  git(dir, ["init", "--bare", origin]);
  git(dir, ["init", "--bare", store]);
  git(work, ["init"]);
  git(work, ["config", "user.name", "Fixture"]);
  git(work, ["config", "user.email", "fixture@example.invalid"]);
  writeFileSync(join(work, "a.txt"), "a");
  writeFileSync(join(work, "shared.txt"), "0");
  git(work, ["add", "."]);
  git(work, ["commit", "-m", "base"]);
  git(work, ["push", origin, "HEAD:refs/heads/main"]);
  await ensureBranch(transport([]), store, origin, "main", BRANCH, { project: P, group: "G1" });
  const g = (...a: string[]) => git(".", ["--git-dir", origin, ...a]);
  const push = (ref: string, file: string, text: string, from: string) => {
    git(work, ["checkout", "-q", "--detach", from]);
    writeFileSync(join(work, file), text);
    git(work, ["add", "."]);
    git(work, ["commit", "-m", `${file}=${text}`]);
    git(work, ["push", origin, `HEAD:refs/heads/${ref}`]);
  };
  return { dir, origin, g, push };
}

type Stand = Awaited<ReturnType<typeof stand>>;

/** One branch pass of the Queue; the reports it sent to the server and what it said. */
async function pass(s: Stand) {
  // The machine's git identity, as machineIdentity reads it (config given by environment).
  Object.assign(process.env, {
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "user.name",
    GIT_CONFIG_VALUE_0: "Queue",
    GIT_CONFIG_KEY_1: "user.email",
    GIT_CONFIG_VALUE_1: "queue@example.invalid",
  });
  const cfg = {
    repos: { web: { url: s.origin, base: "main" } },
    git_env: ["HOME", "PATH"],
  } as unknown as RunnerConfig;
  const state = join(s.dir, "state");
  mkdirSync(state, { recursive: true });
  const said: string[] = [];
  const reports: { path: string; body: unknown }[] = [];
  const call = async (path: string, body: unknown) => {
    reports.push({ path, body });
    return {
      repo: { name: "web", url: s.origin, base: "main" },
      groups: [],
      made: [{ code: "g1", branch: BRANCH }],
    };
  };
  await makeBranches({ cfg, state, repo: "web", root: "/q", call, say: (t) => said.push(t) });
  return { said, behind: reports.filter((r) => r.path.endsWith("/behind")) };
}

test("c3: a sync blocked by a conflict reports the base commits the branch lacks", async () => {
  const s = await stand();
  const start = s.g("rev-parse", "main");
  s.push(BRANCH, "shared.txt", "branch", start);
  s.push("main", "shared.txt", "main", start);
  s.push("main", "newer.txt", "2", s.g("rev-parse", "main"));
  const branch = s.g("rev-parse", BRANCH);
  const r = await pass(s);
  expect(s.g("rev-parse", BRANCH)).toBe(branch);
  expect(s.g("rev-list", "--count", `${BRANCH}..main`)).toBe("2");
  expect(r.said.join("\n")).toContain("does not merge");
  expect(r.behind).toEqual([
    {
      path: "/q/branches/g1/behind",
      body: { repo: "web", behind: 2, base: "main", commit: s.g("rev-parse", "main") },
    },
  ]);
});

test("c3: after a clean sync the reported count is 0", async () => {
  const s = await stand();
  s.push("main", "newer.txt", "2", s.g("rev-parse", "main"));
  s.push("main", "newer2.txt", "3", s.g("rev-parse", "main"));
  expect(s.g("rev-list", "--count", `${BRANCH}..main`)).toBe("2");
  const r = await pass(s);
  expect(s.g("rev-list", "--count", `${BRANCH}..main`)).toBe("0");
  expect(r.behind).toEqual([
    {
      path: "/q/branches/g1/behind",
      body: { repo: "web", behind: 0, base: "main", commit: s.g("rev-parse", "main") },
    },
  ]);
});
