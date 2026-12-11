/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The end-of-run command in the daily sweep: once per copy of an old Run
// folder, with its real path, before the removal; the outcome lines in the
// Run's own log (which outlives the folder) and, with the Run id, in the
// worker log; a folder that cannot be scanned is kept.

import { afterEach, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EndOfRun } from "../src/runner-end-command.ts";
import { removeTree, sweep } from "../src/worker-lanes-util.ts";
import type { SweepEnd } from "../src/worker-sweep-end.ts";

const made: string[] = [];
afterEach(() => {
  for (const d of made.splice(0)) removeTree(d);
});

const DAY = 24 * 60 * 60;

type Setup = {
  root: string;
  runs: string;
  calls: string;
  runLog: string;
  workerLog: string[];
  setting: EndOfRun;
  end: SweepEnd;
  /** The paths the command was called with, and whether each existed at the call. */
  called: () => { path: string; present: boolean }[];
};

function setup(): Setup {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "hmu-sweep-end-")));
  made.push(base);
  const root = join(base, "worktrees");
  const calls = join(base, "calls.txt");
  const runLog = join(base, "run.log");
  const workerLog: string[] = [];
  const setting: EndOfRun = {
    commands: [
      [
        "/bin/sh",
        "-c",
        `if [ -d "$1" ]; then p=present; else p=gone; fi; echo "$1 $p" >> ${calls}; echo done-$p`,
        "sh",
        "{path}",
      ],
    ],
    timeout_s: 20,
  };
  const end: SweepEnd = {
    setting,
    ledgerFor: (id) => join(base, "index", `${id}.ended`),
    runLog: (id) => (line) => appendFileSync(runLog, `[${id}] ${line}\n`),
    workerLog: (line) => workerLog.push(line),
  };
  mkdirSync(join(root, "shop", "web", "runs"), { recursive: true });
  return {
    root,
    runs: join(root, "shop", "web", "runs"),
    calls,
    runLog,
    workerLog,
    setting,
    end,
    called: () =>
      existsSync(calls)
        ? readFileSync(calls, "utf8")
            .split("\n")
            .filter((l) => l !== "")
            .map((l) => ({ path: l.slice(0, l.lastIndexOf(" ")), present: l.endsWith(" present") }))
        : [],
  };
}

/** Make `dir` old: `days` days back. */
function age(dir: string, days = 10): void {
  const at = Date.now() / 1000 - days * DAY;
  utimesSync(dir, at, at);
}

/** An old Run folder with two copies: `agent/tree` and `check-1/tree`. */
function oldRun(s: Setup, id: string): { run: string; copies: string[] } {
  const run = join(s.runs, id);
  const copies = [join(run, "agent", "tree"), join(run, "check-1", "tree")];
  for (const c of copies) {
    mkdirSync(c, { recursive: true });
    writeFileSync(join(c, "f.txt"), "x\n");
  }
  age(run);
  return { run, copies: copies.map((c) => realpathSync(c)) };
}

describe("the end command in the sweep", () => {
  test("once per copy, with its real path, before removal; lines in both logs", async () => {
    const s = setup();
    const { run, copies } = oldRun(s, "r1");
    expect(await sweep(s.root, 3, undefined, s.end)).toEqual([run]);
    expect(existsSync(run)).toBe(false);
    const called = s.called();
    expect(called.map((c) => c.path).sort()).toEqual([...copies].sort());
    expect(called.every((c) => c.present)).toBe(true);
    // The Run's own log is outside the folder: readable after the removal.
    const log = readFileSync(s.runLog, "utf8");
    for (const c of copies)
      expect(log).toContain(`[r1] end-of-run command 1 ok for ${c}: done-present`);
    for (const c of copies)
      expect(s.workerLog).toContain(`run r1: end-of-run command 1 ok for ${c}: done-present`);
  });

  test("a copy forget() already ended gets no second call", async () => {
    const s = setup();
    const { copies } = oldRun(s, "r2");
    const [first, second] = copies;
    if (first === undefined || second === undefined) throw new Error("two copies expected");
    mkdirSync(join(s.root, "..", "index"), { recursive: true });
    writeFileSync(s.end.ledgerFor("r2"), `begin ${first}\ndone ${first}\n`);
    await sweep(s.root, 3, undefined, s.end);
    expect(s.called().map((c) => c.path)).toEqual([second]);
  });

  test("an old folder that is not a Run folder gets no command", async () => {
    const s = setup();
    const other = join(s.root, "shop", "web", "cache", "x", "tree");
    mkdirSync(other, { recursive: true });
    age(join(s.root, "shop", "web", "cache", "x"));
    const loose = join(s.runs, "..", "scratch", "tree");
    mkdirSync(loose, { recursive: true });
    age(join(s.runs, "..", "scratch"));
    expect(await sweep(s.root, 3, undefined, s.end)).toEqual([]);
    expect(s.called()).toEqual([]);
    expect(existsSync(other)).toBe(true);
  });

  test("a scan error keeps the folder with its contents and is logged", async () => {
    const s = setup();
    const { run } = oldRun(s, "r3");
    const locked = join(run, "agent", "locked");
    mkdirSync(locked);
    writeFileSync(join(locked, "keep.txt"), "mine\n");
    chmodSync(locked, 0o000);
    age(run);
    await expect(sweep(s.root, 3, undefined, s.end)).rejects.toThrow(/could not be removed/);
    chmodSync(locked, 0o700);
    expect(existsSync(join(run, "agent", "tree", "f.txt"))).toBe(true);
    expect(existsSync(join(locked, "keep.txt"))).toBe(true);
    expect(readFileSync(s.runLog, "utf8")).toContain(
      `[r3] end-of-run scan failed for ${join(run, "agent", "locked")}`,
    );
  });
});
