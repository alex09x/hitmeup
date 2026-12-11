/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The two-phase ledger of the end-of-run command: at most one completed call
// per real path across a worker stop.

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
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendLine, endAndRemove, openLedger } from "../src/runner-end-ledger.ts";
import type { Git } from "../src/runner-git.ts";
import { clean, indexPath, runDir, runsRoot } from "../src/runner-place.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "hmu-ledger-")));
const unlock: string[] = [];
afterAll(() => {
  for (const p of unlock) chmodSync(p, 0o755);
  rmSync(root, { recursive: true, force: true });
});

let n = 0;
const git = { drop: async () => {} } as unknown as Git;
const handoff = { run: { id: "RUN1" }, repo: { name: "shop" } };
const cfg = { repos: {} } as never;
const noRoot = process.getuid?.() === 0;

/** A state folder, the Run folder in it (made) and the Run's ledger file. */
function setup() {
  const state = join(root, `state${n++}`);
  const dir = runDir(state, "shop", "RUN1");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "f"), "x");
  return { state, dir, ledger: indexPath(state, "RUN1", "ended") };
}

const folder = (...parts: string[]) => {
  const p = join(...parts);
  mkdirSync(p, { recursive: true });
  return p;
};

/**
 * A fake end command: appends to `record` the folder argument, whether the
 * folder was there, and whether the ledger (read at that moment) already had
 * `begin` for it.
 */
function fake(ledger: string) {
  const dir = join(root, `bin${n++}`);
  mkdirSync(dir);
  const bin = join(dir, "end-tool");
  const record = join(dir, "record");
  writeFileSync(
    bin,
    `#!/bin/sh
if [ -d "$1" ]; then here=present; else here=gone; fi
if grep -qxF "begin $1" '${ledger}' 2>/dev/null; then led=begun; else led=unlogged; fi
echo "$1 $here $led" >> '${record}'
`,
    { mode: 0o755 },
  );
  return {
    setting: { commands: [[bin, "{path}"]], timeout_s: 10 },
    calls: () => (existsSync(record) ? readFileSync(record, "utf8").trim().split("\n") : []),
  };
}

const lines = (file: string) => (existsSync(file) ? readFileSync(file, "utf8").split("\n") : []);

test("c1: a path with done in the ledger gets no call", async () => {
  const { state, dir, ledger } = setup();
  const tree = folder(dir, "agent", "tree");
  mkdirSync(join(state, "index"), { recursive: true });
  writeFileSync(ledger, `begin ${tree}\ndone ${tree}\n`);
  const f = fake(ledger);
  await clean(git, cfg, state, handoff, { setting: f.setting, log: () => {} });
  expect(f.calls()).toEqual([]);
  expect(existsSync(dir)).toBe(false);
});

test("c2-c3: begin without done and the copy on disk: one call, noted as a retry", async () => {
  const { state, dir, ledger } = setup();
  const tree = folder(dir, "agent", "tree");
  mkdirSync(join(state, "index"), { recursive: true });
  writeFileSync(ledger, `begin ${tree}\n`);
  const f = fake(ledger);
  const said: string[] = [];
  await clean(git, cfg, state, handoff, { setting: f.setting, log: (l) => said.push(l) });
  expect(f.calls()).toHaveLength(1);
  expect(f.calls()[0]).toStartWith(`${tree} present`);
  const outcome = said.filter((l) => l.startsWith("end-of-run command 1 ok for "));
  expect(outcome).toHaveLength(1);
  expect(outcome[0]).toContain("retried after interruption");
});

test("c4-c6: begin without done and the copy already gone: no call, done, one line, folder removed", async () => {
  const { state, dir, ledger } = setup();
  const gone = join(root, `vanished${n++}`, "tree");
  mkdirSync(join(state, "index"), { recursive: true });
  writeFileSync(ledger, `begin ${gone}\n`);
  folder(dir, "agent", "plain");
  const f = fake(ledger);
  const said: string[] = [];
  await endAndRemove(dir, runsRoot(state), ledger, {
    setting: f.setting,
    log: (l) => said.push(l),
  });
  expect(f.calls()).toEqual([]);
  expect(lines(ledger)).toContain(`done ${gone}`);
  expect(said).toEqual([
    `end-of-run command for ${gone} not repeated: copy already gone after interruption`,
  ]);
  expect(existsSync(dir)).toBe(false);
});

test("c4-c6: the same through clean(): the Run folder goes, the ledger goes with it", async () => {
  const { state, dir, ledger } = setup();
  const gone = join(root, `vanished${n++}`, "tree");
  mkdirSync(join(state, "index"), { recursive: true });
  writeFileSync(ledger, `begin ${gone}\n`);
  const f = fake(ledger);
  await clean(git, cfg, state, handoff, { setting: f.setting, log: () => {} });
  expect(f.calls()).toEqual([]);
  expect(existsSync(dir)).toBe(false);
});

test("c7-c8: begin is in the ledger before the command starts, done after the outcome line", async () => {
  const { dir, state, ledger } = setup();
  const tree = folder(dir, "agent", "tree");
  const f = fake(ledger);
  const seen: string[][] = [];
  await endAndRemove(dir, runsRoot(state), ledger, {
    setting: f.setting,
    log: (l) => {
      if (l.startsWith("end-of-run command")) seen.push(lines(ledger));
    },
  });
  expect(f.calls()).toEqual([`${tree} present begun`]);
  // At the outcome line `begin` is there and `done` is not yet.
  expect(seen).toHaveLength(1);
  expect(seen[0]).toContain(`begin ${tree}`);
  expect(seen[0]).not.toContain(`done ${tree}`);
  // The ledger is kept by the helper; clean() removes it with the Run.
  expect(lines(ledger)).toEqual([`begin ${tree}`, `done ${tree}`, ""]);
});

test("c9: two links to one real copy give one call", async () => {
  const { dir, state, ledger } = setup();
  const out = folder(root, `out${n++}`);
  folder(out, "tree");
  symlinkSync(out, join(dir, "one"));
  symlinkSync(out, join(dir, "two"));
  symlinkSync(join(out, "tree"), join(dir, "three"));
  const f = fake(ledger);
  await endAndRemove(dir, runsRoot(state), ledger, { setting: f.setting, log: () => {} });
  expect(f.calls()).toEqual([`${join(out, "tree")} present begun`]);
});

test("c9: a second pass over the same Run in one worker does not repeat the call", async () => {
  const { dir, state, ledger } = setup();
  const tree = folder(dir, "agent", "tree");
  const f = fake(ledger);
  const end = { setting: f.setting, log: () => {} };
  // An early scope cleanup that leaves the copy, then the final cleanup.
  await endAndRemove(dir, runsRoot(state), ledger, end);
  folder(dir, "agent", "tree");
  await endAndRemove(dir, runsRoot(state), ledger, end);
  expect(f.calls()).toEqual([`${tree} present begun`]);
});

test("c10: a new ledger over the same file sees the earlier entries", () => {
  const { ledger } = setup();
  const a = openLedger(ledger);
  a.begin("/x/one");
  a.begin("/x/two");
  a.finish("/x/two");
  const b = openLedger(ledger);
  expect(b.begun("/x/one")).toBe(true);
  expect(b.done("/x/one")).toBe(false);
  expect(b.done("/x/two")).toBe(true);
  expect(b.pending()).toEqual(["/x/one"]);
});

test("c10: a torn last line is not an entry", () => {
  const { state, ledger } = setup();
  mkdirSync(join(state, "index"), { recursive: true });
  writeFileSync(ledger, "begin /x/one\ndone /x/o");
  const b = openLedger(ledger);
  expect(b.pending()).toEqual(["/x/one"]);
  expect(b.done("/x/o")).toBe(false);
});

test("c10: a torn last line is cut off: the next entry is whole after a restart", () => {
  const { state, ledger } = setup();
  mkdirSync(join(state, "index"), { recursive: true });
  writeFileSync(ledger, "begin /x/one\ndone /x/o");
  const a = openLedger(ledger);
  a.finish("/x/one");
  expect(readFileSync(ledger, "utf8")).toBe("begin /x/one\ndone /x/one\n");
  const b = openLedger(ledger);
  expect(b.done("/x/one")).toBe(true);
  expect(b.pending()).toEqual([]);
});

test("the recovery line is logged before done is written", async () => {
  const { state, dir, ledger } = setup();
  const gone = join(root, `vanished${n++}`, "tree");
  mkdirSync(join(state, "index"), { recursive: true });
  writeFileSync(ledger, `begin ${gone}\n`);
  const f = fake(ledger);
  const seen: string[][] = [];
  await endAndRemove(dir, runsRoot(state), ledger, {
    setting: f.setting,
    log: () => seen.push(lines(ledger)),
  });
  expect(seen).toHaveLength(1);
  expect(seen[0]).not.toContain(`done ${gone}`);
  expect(lines(ledger)).toContain(`done ${gone}`);
});

test("a ledger that cannot be read: no call, the folder is kept", async () => {
  const { state, dir, ledger } = setup();
  folder(dir, "agent", "tree");
  // A folder where the ledger file should be.
  mkdirSync(ledger, { recursive: true });
  const f = fake(ledger);
  const said: string[] = [];
  const ended = await endAndRemove(dir, runsRoot(state), ledger, {
    setting: f.setting,
    log: (l) => said.push(l),
  });
  expect(ended).toEqual({ kept: true });
  expect(f.calls()).toEqual([]);
  expect(said.some((l) => l.startsWith(`end-of-run ledger failed for ${ledger}: `))).toBe(true);
  expect(existsSync(dir)).toBe(true);
});

test.skipIf(noRoot)("a begin that cannot be written: no call, the folder is kept", async () => {
  const { state, dir, ledger } = setup();
  const tree = folder(dir, "agent", "tree");
  const index = folder(state, "index");
  chmodSync(index, 0o555);
  unlock.push(index);
  const f = fake(ledger);
  const said: string[] = [];
  const ended = await endAndRemove(dir, runsRoot(state), ledger, {
    setting: f.setting,
    log: (l) => said.push(l),
  });
  expect(ended).toEqual({ kept: true });
  expect(f.calls()).toEqual([]);
  expect(said.some((l) => l.startsWith(`end-of-run ledger failed for ${tree}: `))).toBe(true);
  expect(existsSync(tree)).toBe(true);
});

test("c10: a worker restart: the second helper does not repeat a finished call", async () => {
  const { dir, state, ledger } = setup();
  const tree = folder(dir, "agent", "tree");
  const f = fake(ledger);
  await endAndRemove(dir, runsRoot(state), ledger, { setting: f.setting, log: () => {} });
  // Same index folder, a new run of the helper; the copy came back.
  folder(dir, "agent", "tree");
  await endAndRemove(dir, runsRoot(state), ledger, { setting: f.setting, log: () => {} });
  expect(f.calls()).toEqual([`${tree} present begun`]);
});

test("c11: clean() removes the ledger with the Run's other index files", async () => {
  const { dir, state, ledger } = setup();
  folder(dir, "agent", "tree");
  const f = fake(ledger);
  mkdirSync(join(state, "index"), { recursive: true });
  writeFileSync(indexPath(state, "RUN1", "check"), "x");
  await clean(git, cfg, state, handoff, { setting: f.setting, log: () => {} });
  expect(f.calls()).toHaveLength(1);
  expect(existsSync(ledger)).toBe(false);
  expect(existsSync(indexPath(state, "RUN1", "check"))).toBe(false);
  expect(existsSync(dir)).toBe(false);
});

test.skipIf(noRoot)(
  "c12-c13: a scan error: the call is still made, nothing is removed, the folder is reported kept",
  async () => {
    const { dir, state, ledger } = setup();
    const tree = folder(dir, "agent", "tree");
    const locked = folder(dir, "locked");
    chmodSync(locked, 0o000);
    unlock.push(locked);
    const f = fake(ledger);
    const said: string[] = [];
    const ended = await endAndRemove(dir, runsRoot(state), ledger, {
      setting: f.setting,
      log: (l) => said.push(l),
    });
    expect(ended).toEqual({ kept: true });
    expect(f.calls()).toEqual([`${tree} present begun`]);
    expect(said.some((l) => l.startsWith(`end-of-run scan failed for ${locked}: `))).toBe(true);
    expect(existsSync(tree)).toBe(true);
    expect(existsSync(join(dir, "f"))).toBe(true);
    // The kept folder is retried later: the finished call is not repeated.
    await endAndRemove(dir, runsRoot(state), ledger, { setting: f.setting, log: () => {} });
    expect(f.calls()).toHaveLength(1);
  },
);

test.skipIf(noRoot)("c12: clean() with a scan error keeps the ledger", async () => {
  const { dir, state, ledger } = setup();
  folder(dir, "agent", "tree");
  const locked = folder(dir, "locked");
  chmodSync(locked, 0o000);
  unlock.push(locked);
  const f = fake(ledger);
  await clean(git, cfg, state, handoff, { setting: f.setting, log: () => {} });
  expect(existsSync(ledger)).toBe(true);
  expect(existsSync(dir)).toBe(true);
});

test("a short write is continued until the whole line is on the disk", () => {
  const { ledger } = setup();
  mkdirSync(join(ledger, ".."), { recursive: true });
  // Two bytes per call, as a device that takes less than asked.
  const two = (fd: number, data: Buffer, at: number) =>
    writeSync(fd, data, at, Math.min(2, data.length - at));
  const led = openLedger(ledger, two);
  led.begin("/a/tree");
  led.finish("/a/tree");
  expect(readFileSync(ledger, "utf8")).toBe("begin /a/tree\ndone /a/tree\n");
  expect(openLedger(ledger).done("/a/tree")).toBe(true);
});

test("a write that stops half way leaves no partial entry and does not count", () => {
  const { ledger } = setup();
  mkdirSync(join(ledger, ".."), { recursive: true });
  appendLine(ledger, "begin /a/tree");
  let calls = 0;
  // Three bytes, then the storage is full: a write that makes no progress.
  const full = (fd: number, data: Buffer, at: number) =>
    calls++ === 0 ? writeSync(fd, data, at, 3) : 0;
  const led = openLedger(ledger, full);
  expect(() => led.finish("/a/tree")).toThrow();
  expect(readFileSync(ledger, "utf8")).toBe("begin /a/tree\n");
  expect(led.done("/a/tree")).toBe(false);
});

test.skipIf(noRoot)("after a ledger write fails no further path is begun", async () => {
  const { state, dir, ledger } = setup();
  folder(dir, "agent", "tree");
  folder(dir, "check-1", "tree");
  mkdirSync(join(state, "index"), { recursive: true });
  writeFileSync(ledger, "");
  chmodSync(ledger, 0o444);
  unlock.push(ledger);
  const f = fake(ledger);
  const said: string[] = [];
  const ended = await endAndRemove(dir, runsRoot(state), ledger, {
    setting: f.setting,
    log: (l) => said.push(l),
  });
  expect(ended).toEqual({ kept: true });
  expect(f.calls()).toEqual([]);
  expect(said.filter((l) => l.startsWith("end-of-run ledger failed for "))).toHaveLength(1);
  expect(readFileSync(ledger, "utf8")).toBe("");
});

test("a helper without a setting calls nothing and writes no ledger", async () => {
  const { dir, state, ledger } = setup();
  folder(dir, "agent", "tree");
  const ended = await endAndRemove(dir, runsRoot(state), ledger, { log: () => {} });
  expect(ended).toEqual({ kept: false });
  expect(existsSync(ledger)).toBe(false);
  expect(existsSync(dir)).toBe(false);
});
