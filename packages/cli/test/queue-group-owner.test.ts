/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Whose a group branch is (no Rust counterpart): the Queue adopts a remote
// `hmu/group/<code>` only when its owner record names this project and group;
// otherwise it makes the branch under a name that carries the project id.

import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureBranch, requireBranch } from "../src/queue-group.ts";
import { transport } from "../src/runner-git-author.ts";
import { git } from "./runner-support.ts";

const P1 = "01HZZZZZZZZZZZZZZZZZZZZZZ1";
const P2 = "01HZZZZZZZZZZZZZZZZZZZZZZ2";

/** An origin with `main`, and a store (the Queue's own copy) next to it. */
function stand() {
  const dir = mkdtempSync(join(tmpdir(), "hmu-owner-"));
  const origin = join(dir, "origin.git");
  const work = join(dir, "work");
  const store = join(dir, "store.git");
  mkdirSync(work);
  git(dir, ["init", "--bare", origin]);
  git(dir, ["init", "--bare", store]);
  git(work, ["init"]);
  writeFileSync(join(work, "a.txt"), "a");
  git(work, ["add", "."]);
  git(work, ["commit", "-m", "base"]);
  git(work, ["push", origin, "HEAD:refs/heads/main"]);
  return { origin, store, work, g: (...a: string[]) => git(".", ["--git-dir", origin, ...a]) };
}

const make = (s: ReturnType<typeof stand>, project: string, group: string) =>
  ensureBranch(transport([]), s.store, s.origin, "main", "hmu/group/g1", { project, group });

test("a branch another project made under the same code is not adopted", async () => {
  const s = stand();
  expect(await make(s, P1, "G1")).toBe("hmu/group/g1");
  const first = s.g("rev-parse", "refs/heads/hmu/group/g1");
  // Another project on the same repository starts its own group g1.
  expect(await make(s, P2, "G7")).toBe(`hmu/group/${P2.toLowerCase()}-g1`);
  expect(s.g("rev-parse", "refs/heads/hmu/group/g1")).toBe(first);
  expect(s.g("rev-parse", `refs/heads/hmu/group/${P2.toLowerCase()}-g1`)).toBe(first);
});

test("a stale branch of an earlier group with the same code is not adopted", async () => {
  const s = stand();
  expect(await make(s, P1, "G1")).toBe("hmu/group/g1");
  expect(await make(s, P1, "G9")).toBe(`hmu/group/${P1.toLowerCase()}-g1`);
});

test("a branch without any owner record is foreign", async () => {
  const s = stand();
  s.g("update-ref", "refs/heads/hmu/group/g1", s.g("rev-parse", "refs/heads/main"));
  expect(await make(s, P1, "G1")).toBe(`hmu/group/${P1.toLowerCase()}-g1`);
});

test("the group's own branch is reused after a restart, and is not moved", async () => {
  const s = stand();
  expect(await make(s, P1, "G1")).toBe("hmu/group/g1");
  git(s.work, ["commit", "--allow-empty", "-m", "landed"]);
  git(s.work, ["push", s.origin, "HEAD:refs/heads/hmu/group/g1"]);
  const landed = s.g("rev-parse", "refs/heads/hmu/group/g1");
  git(s.work, ["push", s.origin, "HEAD:refs/heads/main"]);
  expect(await make(s, P1, "G1")).toBe("hmu/group/g1");
  expect(s.g("rev-parse", "refs/heads/hmu/group/g1")).toBe(landed);
});

test("a missing own branch is not made again after a landing", async () => {
  const s = stand();
  await make(s, P1, "G1");
  s.g("update-ref", "-d", "refs/heads/hmu/group/g1");
  await expect(requireBranch(transport([]), s.store, s.origin, "hmu/group/g1")).rejects.toThrow(
    "is gone from the remote",
  );
  expect(() => s.g("rev-parse", "--verify", "refs/heads/hmu/group/g1")).toThrow();
});
