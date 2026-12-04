/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The daily sweep of the worker's Run folders: a folder a build cache left
// read-only goes too, and a folder that cannot go never stops the others.

import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTree, sweep } from "../src/worker-lanes-util.ts";

const made: string[] = [];
afterEach(() => {
  for (const d of made.splice(0)) removeTree(d);
});

const DAY = 24 * 60 * 60;

/** A `worktrees` folder with one project, one repository and the Runs named, each `days` old. */
function worktrees(runs: Record<string, number>): { root: string; run: (n: string) => string } {
  const root = mkdtempSync(join(tmpdir(), "hmu-sweep-"));
  made.push(root);
  const dir = join(root, "shop", "web", "runs");
  for (const [name, days] of Object.entries(runs)) {
    const run = join(dir, name);
    mkdirSync(join(run, "agent"), { recursive: true });
    writeFileSync(join(run, "agent", "report.md"), "done\n");
    const at = Date.now() / 1000 - days * DAY;
    utimesSync(run, at, at);
  }
  return { root, run: (n) => join(dir, n) };
}

describe("the sweep of Run folders", () => {
  test("old Runs go, a fresh one stays", async () => {
    const w = worktrees({ old: 10, fresh: 1 });
    expect(await sweep(w.root, 3)).toEqual([w.run("old")]);
    expect(existsSync(w.run("old"))).toBe(false);
    expect(existsSync(w.run("fresh"))).toBe(true);
  });

  test("a Run with read-only folders inside goes too", async () => {
    const w = worktrees({ cached: 10 });
    const locked = join(w.run("cached"), "agent", "cache", "cas", "ab");
    mkdirSync(locked, { recursive: true });
    writeFileSync(join(locked, "object"), "x");
    chmodSync(locked, 0o555);
    chmodSync(join(w.run("cached"), "agent", "cache"), 0o555);
    const at = Date.now() / 1000 - 10 * DAY;
    utimesSync(w.run("cached"), at, at);
    expect(await sweep(w.root, 3)).toEqual([w.run("cached")]);
    expect(existsSync(w.run("cached"))).toBe(false);
  });

  test("a Run that cannot go does not stop the others, and is told after them", async () => {
    const w = worktrees({ stuck: 10, a: 10, b: 10, fresh: 1 });
    const remove = (dir: string) => {
      if (dir === w.run("stuck")) throw new Error("ENOTEMPTY: directory not empty");
      removeTree(dir);
    };
    const said = await sweep(w.root, 3, remove).then(
      () => "",
      (e) => (e as Error).message,
    );
    expect(said).toBe(
      `2 Run folders removed, 1 could not be removed; the first: ${w.run("stuck")}: ENOTEMPTY: directory not empty`,
    );
    expect(existsSync(w.run("a"))).toBe(false);
    expect(existsSync(w.run("b"))).toBe(false);
    expect(existsSync(w.run("stuck"))).toBe(true);
    expect(existsSync(w.run("fresh"))).toBe(true);
  });
});
