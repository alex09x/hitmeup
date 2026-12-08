/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The Runner works in the project's own repository (no Rust counterpart): a
// project with a working folder uses the folder's repository as its git store,
// a project bound to a local path uses that repository directly, and the
// Runner keeps no hidden copy. The base branch is fetched from the remote
// before a Run; candidates stay in the store and nothing new reaches the
// remote; the folder's branch, index and files and the store's configuration
// and hooks are not changed by a Run. The remote is a bare repository.

import { expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EXIT_OK } from "../src/index.ts";
import { Harness } from "./harness.ts";
import { agent, git, pass, results, shop, state, ticket } from "./runner-support.ts";

setDefaultTimeout(90_000);

type Json = Record<string, unknown>;

const pageChecks = () => [["test", "-f", "index.html"]];
const writer = (h: Harness) => agent(h.dir, "agent-page", "echo '<h1>web</h1>' >> index.html");

/** Every ref of the repository at `dir` with its commit, as one text. */
const refs = (h: Harness, dir: string) => git(h.dir, ["--git-dir", dir, "for-each-ref"]);

/** Make the policy of shop/builder name `folder` as the working folder of repository web. */
function bindFolder(h: Harness, folder: string): void {
  const file = join(h.configDir(), "runner/shop/builder.json");
  const cfg = JSON.parse(readFileSync(file, "utf8")) as Json;
  const web = (cfg.repos as Record<string, Json>).web as Json;
  web.folder = folder;
  writeFileSync(file, JSON.stringify(cfg));
}

/** The working folder: a clone of the remote with work not yet committed in it. */
function workingFolder(h: Harness, origin: string): string {
  const folder = join(h.dir, "workspace", "web");
  mkdirSync(join(h.dir, "workspace"), { recursive: true });
  git(h.dir, ["clone", "--quiet", "--", origin, folder]);
  writeFileSync(join(folder, "README.md"), "# edited, not committed\n");
  writeFileSync(join(folder, "notes.txt"), "untracked\n");
  writeFileSync(join(folder, "staged.txt"), "staged\n");
  git(folder, ["add", "staged.txt"]);
  return folder;
}

/** What a Run must leave as it is in the folder: branch, index, files, configuration, hooks. */
function untouched(folder: string): Record<string, string> {
  const dot = join(folder, ".git");
  const read = (p: string) => readFileSync(join(folder, p)).toString("base64");
  return {
    head: git(folder, ["rev-parse", "HEAD"]),
    branch: git(folder, ["symbolic-ref", "HEAD"]),
    main: git(folder, ["rev-parse", "refs/heads/main"]),
    status: git(folder, ["status", "--porcelain=v1"]),
    index: readFileSync(join(dot, "index")).toString("base64"),
    readme: read("README.md"),
    notes: read("notes.txt"),
    config: readFileSync(join(dot, "config")).toString("base64"),
    hooks: readdirSync(join(dot, "hooks")).sort().join(","),
  };
}

test("a folder-backed Run makes no mirror and keeps its candidate in the folder's repository", async () => {
  const h = await Harness.start();
  const origin = await shop(h, writer(h), pageChecks());
  const folder = workingFolder(h, origin);
  bindFolder(h, folder);
  const before = untouched(folder);
  const remote = refs(h, origin);
  const [code] = await pass(h);
  expect(code).toBe(EXIT_OK);
  expect((await ticket(h)).state).toBe("review");
  // c1: no mirror anywhere in the Runner's state; the candidate ref is in the folder's repository.
  expect(existsSync(join(state(h), "repos"))).toBe(false);
  const mine = results(join(folder, ".git"));
  expect(mine.length).toBe(1);
  // c4: the remote has no new ref, the candidate's `hmu/...` branch least of all.
  expect(results(origin)).toEqual([]);
  expect(refs(h, origin)).toBe(remote);
  // c5: the folder's branch, index, files and configuration are as they were.
  expect(untouched(folder)).toEqual(before);
});

test("a commit pushed to the remote just before the Run is its base", async () => {
  const h = await Harness.start();
  const origin = await shop(h, writer(h), pageChecks());
  const folder = workingFolder(h, origin);
  bindFolder(h, folder);
  // The folder has not fetched; the remote moves.
  const seed = join(h.dir, "seed");
  git(seed, ["commit", "--quiet", "--allow-empty", "-m", "pushed just before"]);
  git(seed, ["push", "--quiet", origin, "HEAD:main"]);
  const pushed = git(h.dir, ["--git-dir", origin, "rev-parse", "main"]);
  expect(git(folder, ["rev-parse", "refs/heads/main"])).not.toBe(pushed);
  const before = untouched(folder);
  expect((await pass(h))[0]).toBe(EXIT_OK);
  const [[, head]] = results(join(folder, ".git")) as [[string, string]];
  // c3: the candidate sits on the commit that was pushed, and the folder's own branch did not move.
  expect(git(h.dir, ["--git-dir", join(folder, ".git"), "rev-parse", `${head}^`])).toBe(pushed);
  expect(git(folder, ["rev-parse", "refs/remotes/origin/main"])).toBe(pushed);
  expect(untouched(folder)).toEqual(before);
});

test("a Run cannot write the configuration or the hooks of the folder's repository", async () => {
  const h = await Harness.start();
  const mischief = agent(
    h.dir,
    "agent-mischief",
    [
      "echo '<h1>web</h1>' >> index.html",
      `git config core.hooksPath ${h.dir}/pwned-hooks || true`,
      "git config user.name pwned || true",
      "git config --worktree core.x y || true",
      "mkdir -p .git/hooks",
      `printf '#!/bin/sh\\ntouch ${h.dir}/pwned-hook\\n' > .git/hooks/pre-commit`,
      "chmod +x .git/hooks/pre-commit",
      "git worktree add ../elsewhere HEAD || true",
      "git branch evil || true",
      "git update-ref refs/heads/evil2 HEAD || true",
    ].join("\n"),
  );
  const origin = await shop(h, mischief, pageChecks());
  const folder = workingFolder(h, origin);
  bindFolder(h, folder);
  const before = untouched(folder);
  const refsBefore = refs(h, join(folder, ".git"));
  expect((await pass(h))[0]).toBe(EXIT_OK);
  // c5: configuration and hooks are byte for byte what they were; nothing else of the agent's is in the folder's repository.
  expect(untouched(folder)).toEqual(before);
  expect(existsSync(join(folder, ".git", "worktrees"))).toBe(false);
  const added = refs(h, join(folder, ".git"))
    .split("\n")
    .filter((l) => !refsBefore.includes(l));
  expect(added.length).toBe(1);
  expect(added[0]).toContain("refs/heads/hmu/");
  expect(existsSync(join(h.dir, "pwned-hook"))).toBe(false);
});

test("a project bound to a local path uses it directly, and a mirror left from before is removed", async () => {
  const h = await Harness.start();
  const origin = await shop(h, writer(h), pageChecks());
  // What an earlier Runner kept: a bare mirror of the repository in its state, holding a kept Run.
  const old = join(state(h), "repos", "web.git");
  mkdirSync(join(state(h), "repos"), { recursive: true });
  git(h.dir, ["clone", "--quiet", "--bare", "--", origin, old]);
  git(h.dir, ["--git-dir", old, "update-ref", "refs/hmu/run/old", "refs/heads/main"]);
  const [code] = await pass(h);
  expect(code).toBe(EXIT_OK);
  // c2: no mirror is made or kept; the candidate's ref is in the repository the project is bound to.
  expect(existsSync(old)).toBe(false);
  expect(existsSync(join(state(h), "repos"))).toBe(false);
  expect(results(origin).length).toBe(1);
  // What the old mirror held of kept Runs was taken into the repository first.
  expect(git(h.dir, ["--git-dir", origin, "rev-parse", "refs/hmu/run/old"])).toBe(
    git(h.dir, ["--git-dir", origin, "rev-parse", "refs/heads/main"]),
  );
  expect(readdirSync(join(h.configDir(), "runner-state", "shop", "builder"))).not.toContain(
    "repos",
  );
});
