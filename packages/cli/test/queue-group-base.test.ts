/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A group branch follows the base (no Rust counterpart): the Queue merges the
// base into it before a landing and in its branch pass, with a lease and a
// read-back; a conflict leaves the branch as it was; the base never moves.

import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeBranches } from "../src/queue-branches.ts";
import { ensureBranch, syncBranch } from "../src/queue-group.ts";
import type { RunnerConfig } from "../src/runner-config.ts";
import { Git } from "../src/runner-git.ts";
import { transport } from "../src/runner-git-author.ts";
import { git } from "./runner-support.ts";

setDefaultTimeout(60_000);

const BRANCH = "hmu/group/g1";
const P = "01HZZZZZZZZZZZZZZZZZZZZZZ1";

/** An origin with `main` (a.txt, shared.txt), the group branch made from it, and a store. */
async function stand() {
  const dir = mkdtempSync(join(tmpdir(), "hmu-sync-"));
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
  /** A commit of `file` = `text` on top of `from`, pushed to `ref` of the origin. */
  const push = (ref: string, file: string, text: string, from: string) => {
    git(work, ["checkout", "-q", "--detach", from]);
    writeFileSync(join(work, file), text);
    git(work, ["add", "."]);
    git(work, ["commit", "-m", `${file}=${text}`]);
    git(work, ["push", origin, `HEAD:refs/heads/${ref}`]);
  };
  const who = new Git([], { name: "Queue", email: "queue@example.invalid" });
  return { dir, origin, store, g, push, who };
}

type Stand = Awaited<ReturnType<typeof stand>>;

const sync = (s: Stand) =>
  syncBranch(s.who, s.store, s.origin, "main", BRANCH, join(s.dir, "scratch"));

test("a branch behind the base gets a merge commit; commits on it keep their SHAs; the base stays", async () => {
  const s = await stand();
  const start = s.g("rev-parse", "main");
  s.push(BRANCH, "landed.txt", "1", start);
  const landed = s.g("rev-parse", BRANCH);
  s.push("main", "newer.txt", "2", start);
  const main = s.g("rev-parse", "main");
  const r = await sync(s);
  expect(r).toEqual({ sha: s.g("rev-parse", BRANCH), moved: true });
  expect(s.g("rev-parse", `${BRANCH}^1`)).toBe(landed);
  expect(s.g("rev-parse", `${BRANCH}^2`)).toBe(main);
  expect(s.g("show", `${BRANCH}:newer.txt`)).toBe("2");
  expect(s.g("show", `${BRANCH}:landed.txt`)).toBe("1");
  expect(s.g("rev-parse", "main")).toBe(main);
});

test("a branch that has the base is not changed: no commit and no push", async () => {
  const s = await stand();
  s.push(BRANCH, "landed.txt", "1", s.g("rev-parse", "main"));
  const before = s.g("rev-parse", BRANCH);
  // A hook on the origin that refuses every push would fail a push the sync must not make.
  mkdirSync(join(s.origin, "hooks"), { recursive: true });
  writeFileSync(join(s.origin, "hooks", "pre-receive"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  expect(await sync(s)).toEqual({ sha: before, moved: false });
  expect(s.g("rev-parse", BRANCH)).toBe(before);
  expect(s.g("rev-list", "--count", `main..${BRANCH}`)).toBe("1");
});

test("a conflicting merge is not pushed and names the paths", async () => {
  const s = await stand();
  const start = s.g("rev-parse", "main");
  s.push(BRANCH, "shared.txt", "branch", start);
  s.push("main", "shared.txt", "main", start);
  const [branch, main] = [s.g("rev-parse", BRANCH), s.g("rev-parse", "main")];
  expect(await sync(s)).toEqual({ conflicts: ["shared.txt"] });
  expect(s.g("rev-parse", BRANCH)).toBe(branch);
  expect(s.g("rev-parse", "main")).toBe(main);
});

test("the branch pass brings a stale group branch up to date", async () => {
  const s = await stand();
  // The machine's git identity, as machineIdentity reads it (config given by environment).
  Object.assign(process.env, {
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "user.name",
    GIT_CONFIG_VALUE_0: "Queue",
    GIT_CONFIG_KEY_1: "user.email",
    GIT_CONFIG_VALUE_1: "queue@example.invalid",
  });
  s.push("main", "newer.txt", "2", s.g("rev-parse", "main"));
  const main = s.g("rev-parse", "main");
  const cfg = {
    repos: { web: { url: s.origin, base: "main" } },
    git_env: ["HOME", "PATH"],
  } as unknown as RunnerConfig;
  const state = join(s.dir, "state");
  mkdirSync(state);
  const said: string[] = [];
  const call = async () => ({
    repo: { name: "web", url: s.origin, base: "main" },
    groups: [],
    made: [{ code: "g1", branch: BRANCH }],
  });
  const n = await makeBranches({
    cfg,
    state,
    repo: "web",
    root: "/q",
    call,
    say: (t) => said.push(t),
  });
  expect(n).toBe(1);
  expect(s.g("rev-parse", `${BRANCH}^2`)).toBe(main);
  expect(s.g("show", `${BRANCH}:newer.txt`)).toBe("2");
  expect(s.g("rev-parse", "main")).toBe(main);
  expect(said.join("\n")).toContain("brought up to date");
});
