/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The end of a Run finds every copy under its folder, at any depth and through
// links, calls the end command for each, and removes the folder whole.

import { afterAll, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findCopies } from "../src/runner-copies.ts";
import type { Git } from "../src/runner-git.ts";
import { clean, runDir } from "../src/runner-place.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "hmu-copies-")));
const unlock: string[] = [];
afterAll(() => {
  for (const p of unlock) chmodSync(p, 0o755);
  rmSync(root, { recursive: true, force: true });
});

let n = 0;
const git = { drop: async () => {} } as unknown as Git;
const handoff = { run: { id: "RUN1" }, repo: { name: "shop" } };
const cfg = { repos: {} } as never;

/** A fake end command: appends its folder argument, and whether the folder was there, to `record`. */
function fake(): { setting: { commands: string[][]; timeout_s: number }; calls: () => string[] } {
  const dir = join(root, `bin${n++}`);
  mkdirSync(dir);
  const bin = join(dir, "end-tool");
  const record = join(dir, "record");
  writeFileSync(
    bin,
    `#!/bin/sh\nif [ -d "$1" ]; then echo "$1 present" >> '${record}'; else echo "$1 gone" >> '${record}'; fi\n`,
    { mode: 0o755 },
  );
  return {
    setting: { commands: [[bin, "{path}"]], timeout_s: 10 },
    calls: () => (existsSync(record) ? readFileSync(record, "utf8").trim().split("\n") : []),
  };
}

const folder = (...parts: string[]) => {
  const p = join(...parts);
  mkdirSync(p, { recursive: true });
  return p;
};

/** A state folder and the Run folder in it (made). */
function setup() {
  const state = join(root, `state${n++}`);
  const dir = runDir(state, "shop", "RUN1");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "f"), "x");
  return { state, dir, work: join(state, "work") };
}

/** A folder outside every state folder, with a copy `tree` in it. */
function outside(name = "out") {
  const dir = folder(root, `${name}${n++}`);
  folder(dir, "tree");
  writeFileSync(join(dir, "tree", "keep"), "x");
  return dir;
}

const noRoot = process.getuid?.() === 0;

test("c1: agent/tree and check-1/tree are both found by real path", () => {
  const { dir } = setup();
  folder(dir, "agent", "tree");
  folder(dir, "check-1", "tree");
  expect(findCopies(dir)).toEqual({
    copies: [join(dir, "agent", "tree"), join(dir, "check-1", "tree")],
    errors: [],
  });
});

test("c2: a copy nested deep is found, by .git or by name, and is not entered", () => {
  const { dir } = setup();
  const deep = folder(dir, "a", "b", "c", "d");
  folder(deep, "tree");
  const repo = folder(dir, "a", "x", "y", "z", "repo");
  writeFileSync(join(repo, ".git"), "gitdir: nowhere");
  folder(deep, "tree", "inner", "tree");
  folder(repo, "sub", "tree");
  expect(findCopies(dir).copies).toEqual([join(deep, "tree"), repo]);
});

test("c3: a folder with many thousands of subfolders is walked completely", () => {
  const { dir } = setup();
  const many = folder(dir, "many");
  for (let i = 0; i < 6000; i++) mkdirSync(join(many, `d${i}`));
  folder(many, "d5999", "last", "tree");
  const found = findCopies(dir);
  expect(found.errors).toEqual([]);
  expect(found.copies).toEqual([join(many, "d5999", "last", "tree")]);
});

test("c4: a symlinked subfolder yields its copy by real path", () => {
  const { dir } = setup();
  const out = outside();
  symlinkSync(out, join(dir, "linked"));
  expect(findCopies(dir)).toEqual({ copies: [join(out, "tree")], errors: [] });
});

test("c5: two links to one target yield that copy once", () => {
  const { dir } = setup();
  const out = outside();
  symlinkSync(out, join(dir, "one"));
  symlinkSync(out, join(dir, "two"));
  symlinkSync(join(out, "tree"), join(dir, "three"));
  expect(findCopies(dir).copies).toEqual([join(out, "tree")]);
});

test("c6: a link to an ancestor of the Run folder ends and yields each copy once", () => {
  const { dir, work } = setup();
  folder(dir, "agent", "tree");
  symlinkSync(work, join(dir, "up"));
  symlinkSync(dir, join(dir, "agent", "self"));
  symlinkSync(join(dir, "agent"), join(dir, "agent", "loop"));
  expect(findCopies(dir)).toEqual({ copies: [join(dir, "agent", "tree")], errors: [] });
});

test("c7: a dangling link yields no copy and no error", () => {
  const { dir } = setup();
  symlinkSync(join(root, "no-such-folder"), join(dir, "dangling"));
  symlinkSync(join(dir, "dangling"), join(dir, "chain"));
  expect(findCopies(dir)).toEqual({ copies: [], errors: [] });
});

test.skipIf(noRoot)("c8: a folder that cannot be read is in the errors", () => {
  const { dir } = setup();
  folder(dir, "agent", "tree");
  const locked = folder(dir, "locked");
  chmodSync(locked, 0o000);
  unlock.push(locked);
  const found = findCopies(dir);
  expect(found.copies).toEqual([join(dir, "agent", "tree")]);
  expect(found.errors).toHaveLength(1);
  expect(found.errors[0]?.path).toBe(locked);
  expect(found.errors[0]?.reason).toContain("EACCES");
});

test.skipIf(noRoot)(
  "c9-c11: an unreadable folder: one line, commands still run, nothing removed",
  async () => {
    const { state, dir } = setup();
    const tree = folder(dir, "agent", "tree");
    const locked = folder(dir, "locked");
    chmodSync(locked, 0o000);
    unlock.push(locked);
    const f = fake();
    const lines: string[] = [];
    await clean(git, cfg, state, handoff, { setting: f.setting, log: (l) => lines.push(l) });
    const scan = lines.filter((l) => l.startsWith("end-of-run scan failed for "));
    expect(scan).toHaveLength(1);
    expect(scan[0]).toStartWith(`end-of-run scan failed for ${locked}: `);
    expect(scan[0]).toContain("EACCES");
    expect(f.calls()).toEqual([`${tree} present`]);
    expect(existsSync(tree)).toBe(true);
    expect(existsSync(join(dir, "f"))).toBe(true);
    expect(existsSync(locked)).toBe(true);
  },
);

test("c12-c14: once per distinct copy, with its real path, while it is still there", async () => {
  const { state, dir } = setup();
  const a = folder(dir, "agent", "tree");
  const b = folder(dir, "check-1", "tree");
  const out = outside();
  symlinkSync(out, join(dir, "l1"));
  symlinkSync(out, join(dir, "l2"));
  symlinkSync(join(dir, "agent"), join(dir, "check-1", "again"));
  const f = fake();
  await clean(git, cfg, state, handoff, { setting: f.setting, log: () => {} });
  expect(f.calls().sort()).toEqual(
    [`${a} present`, `${b} present`, `${join(out, "tree")} present`].sort(),
  );
  expect(existsSync(dir)).toBe(false);
});

test("c15: a Run folder with no copies gets no command call", async () => {
  const { state, dir } = setup();
  folder(dir, "plain", "sub");
  const f = fake();
  const lines: string[] = [];
  await clean(git, cfg, state, handoff, { setting: f.setting, log: (l) => lines.push(l) });
  expect(f.calls()).toEqual([]);
  expect(lines).toEqual([]);
  expect(existsSync(dir)).toBe(false);
});

test("c16-c17: a Run folder linked outside the root: copies get the command, the target stays", async () => {
  const { state, dir } = setup();
  rmSync(dir, { recursive: true });
  const out = outside("target");
  symlinkSync(out, dir);
  const f = fake();
  await clean(git, cfg, state, handoff, { setting: f.setting, log: () => {} });
  expect(f.calls()).toEqual([`${join(out, "tree")} present`]);
  expect(existsSync(dir)).toBe(false);
  expect(existsSync(join(out, "tree", "keep"))).toBe(true);
});

test("c18: a Run folder linked inside the root: the link and the target go", async () => {
  const { state, dir, work } = setup();
  rmSync(dir, { recursive: true });
  const target = folder(work, "elsewhere");
  folder(target, "tree");
  symlinkSync(target, dir);
  const f = fake();
  await clean(git, cfg, state, handoff, { setting: f.setting, log: () => {} });
  expect(f.calls()).toEqual([`${join(target, "tree")} present`]);
  expect(existsSync(dir)).toBe(false);
  expect(existsSync(target)).toBe(false);
});

test("c19: a link inside the Run folder to a target outside the root is only unlinked", async () => {
  const { state, dir } = setup();
  const out = outside();
  symlinkSync(out, join(dir, "linked"));
  const f = fake();
  await clean(git, cfg, state, handoff, { setting: f.setting, log: () => {} });
  expect(f.calls()).toEqual([`${join(out, "tree")} present`]);
  expect(existsSync(dir)).toBe(false);
  expect(existsSync(join(out, "tree", "keep"))).toBe(true);
});

test("c20: a link inside the Run folder to a target inside the root removes the target too", async () => {
  const { state, dir, work } = setup();
  const target = folder(work, "other");
  folder(target, "tree");
  symlinkSync(target, join(dir, "linked"));
  const f = fake();
  await clean(git, cfg, state, handoff, { setting: f.setting, log: () => {} });
  expect(f.calls()).toEqual([`${join(target, "tree")} present`]);
  expect(existsSync(dir)).toBe(false);
  expect(existsSync(target)).toBe(false);
});

test("c20: a link to a file inside the root removes that file too", async () => {
  const { state, dir, work } = setup();
  const file = join(work, "note.txt");
  writeFileSync(file, "x");
  symlinkSync(file, join(dir, "note"));
  await clean(git, cfg, state, handoff, { log: () => {} });
  expect(existsSync(dir)).toBe(false);
  expect(existsSync(file)).toBe(false);
});

test("a link that leads to itself is a scan error, not a dangling link", () => {
  const { dir } = setup();
  symlinkSync(join(dir, "self"), join(dir, "self"));
  const found = findCopies(dir);
  expect(found.copies).toEqual([]);
  expect(found.errors).toHaveLength(1);
  expect(found.errors[0]?.path).toBe(join(dir, "self"));
  expect(found.errors[0]?.reason).toContain("ELOOP");
});

test.skipIf(noRoot)("c11: with no end command an unreadable folder keeps the Run", async () => {
  const { state, dir } = setup();
  const locked = folder(dir, "locked");
  chmodSync(locked, 0o000);
  unlock.push(locked);
  const lines: string[] = [];
  await clean(git, cfg, state, handoff, { log: (l) => lines.push(l) });
  expect(lines).toHaveLength(1);
  expect(lines[0]).toStartWith(`end-of-run scan failed for ${locked}: `);
  expect(existsSync(join(dir, "f"))).toBe(true);
  expect(existsSync(locked)).toBe(true);
});

test("a link to a folder above the Run folder never takes it along", async () => {
  const { state, dir, work } = setup();
  const neighbour = folder(work, "run2", "tree");
  symlinkSync(work, join(dir, "up"));
  const f = fake();
  await clean(git, cfg, state, handoff, { setting: f.setting, log: () => {} });
  expect(f.calls()).toEqual([]);
  expect(existsSync(dir)).toBe(false);
  expect(existsSync(neighbour)).toBe(true);
});
