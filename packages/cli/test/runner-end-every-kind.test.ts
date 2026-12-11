/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The end-of-run command reaches every copy a Run of any kind leaves, once per
// copy, whether a scope is discarded while the Run runs or the copy is left to
// the Run's final cleanup; each call has its outcome line in the Run's log.
// Scopes kept after a scan error: runner-end-kept-scope.test.ts.

import { afterAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { coordinatePass } from "../src/runner-coordinate.ts";
import { findCopies } from "../src/runner-copies.ts";
import { runDir } from "../src/runner-place.ts";
import { fake, jobOf, next, noRoot } from "./runner-end-fake-support.ts";
import {
  buildKind,
  checkKind,
  coordinateKind,
  coordinator,
  type Kind,
  recheckKind,
  reviewKind,
  root,
  shapeKind,
} from "./runner-end-kinds-support.ts";
import { queueDir, queueJob } from "./runner-end-queue-support.ts";

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

type Case = {
  kind: string;
  run: Kind;
  ok: boolean;
  /** The copies the Run makes, relative to its folder. */
  copies: string[];
  /** Whether every copy is ended in an early scope discard, before the final cleanup. */
  early: boolean;
};

const cases: Case[] = [
  { kind: "build", run: buildKind, ok: true, copies: ["agent/tree", "check-0/tree"], early: true },
  { kind: "build", run: buildKind, ok: false, copies: ["agent/tree"], early: true },
  { kind: "review", run: reviewKind, ok: true, copies: ["review/tree"], early: true },
  { kind: "review", run: reviewKind, ok: false, copies: ["review/tree"], early: false },
  { kind: "shape", run: shapeKind, ok: true, copies: ["shape/tree"], early: true },
  { kind: "shape", run: shapeKind, ok: false, copies: ["shape/tree"], early: false },
  {
    kind: "candidate check",
    run: checkKind,
    ok: true,
    copies: ["check-0/tree", "check-1/tree"],
    early: true,
  },
  { kind: "candidate check", run: checkKind, ok: false, copies: ["check-0/tree"], early: true },
  {
    kind: "candidate check run again (format fix)",
    run: recheckKind,
    ok: true,
    copies: ["check-0/tree", "check-0-2/tree"],
    early: true,
  },
  {
    kind: "candidate check run again (format fix)",
    run: recheckKind,
    ok: false,
    copies: ["check-0", "check-0-2"],
    early: true,
  },
  { kind: "coordinate", run: coordinateKind, ok: true, copies: ["coordinate/tree"], early: true },
  { kind: "coordinate", run: coordinateKind, ok: false, copies: ["coordinate/tree"], early: true },
];

describe.each(cases)("a $kind Run", (c) => {
  test(`ended by ${c.ok ? "success" : "failure"}: one call and one line per copy, none left`, async () => {
    const f = fake(root);
    const lines: string[] = [];
    const ran = await c.run(c.ok, { setting: f.setting, log: (l) => lines.push(l) });
    // The Run ended the way the case says, by its own result.
    expect(`${ran.ended}: ${ran.said}`).toStartWith(c.ok ? "success: " : "failure: ");
    const want = c.copies.map((p) => join(ran.dir, p)).sort();
    const before = f.calls().length;
    await ran.final?.();
    const calls = f.calls();
    // c1, c2: exactly once per copy, and only for the copies.
    expect(calls.map((a) => a[1]).sort()).toEqual(want);
    for (const [argc, path, real] of calls) {
      // c3, c7: one argument, the copy's real path, while the copy is still there.
      expect(argc).toBe("1");
      expect(real).toBe(path ?? "");
    }
    // c7, c8: a scope discarded while the Run runs got it then, and the final cleanup did not again.
    expect(before).toBe(c.early ? want.length : 0);
    // c4: no copy is left on disk.
    for (const p of want) expect(existsSync(p)).toBe(false);
    expect(findCopies(ran.dir).copies).toEqual([]);
    // c5, c6: each call has its own outcome line in the Run's log, a success and a failure alike.
    const ends = lines.filter((l) => l.startsWith("end-of-run "));
    expect(ends).toHaveLength(2 * want.length);
    for (const p of want) {
      expect(
        ends.filter((l) => l === `end-of-run command 1 ok for ${p}: (no output)`),
      ).toHaveLength(1);
      expect(
        ends.filter((l) => l === `end-of-run command 2 failed for ${p}: refused ${p}`),
      ).toHaveLength(1);
    }
  }, 60_000);
});

test("c9: two links to one real copy, one in an early scope, one left to the end: one call", async () => {
  const { f, job, dir, final } = jobOf(root, "L1");
  const shared = join(root, `shared${next()}`, "tree");
  mkdirSync(shared, { recursive: true });
  const scope = await job.fresh("check-0");
  mkdirSync(join(scope, "tree"));
  symlinkSync(shared, join(scope, "alias"));
  symlinkSync(shared, join(dir, "alias"));
  expect(await job.drop(scope)).toBe(true);
  expect(existsSync(scope)).toBe(false);
  const early = f.calls().map((a) => a[1] ?? "");
  expect(early.sort()).toEqual([join(scope, "tree"), shared].sort());
  await final();
  // The shared copy lies outside the Run's root: only its link went; it got one call.
  expect(f.calls().filter((a) => a[1] === shared)).toHaveLength(1);
  expect(f.calls()).toHaveLength(2);
  expect(existsSync(dir)).toBe(false);
});

test("c7: a coordinator job claimed again ends the copy its earlier claim left, once", async () => {
  const state = join(root, `state-coord${next()}`);
  const configDir = join(state, "config");
  const f = fake(root);
  mkdirSync(join(configDir, "worker"), { recursive: true });
  writeFileSync(
    join(configDir, "worker", "routing.json"),
    JSON.stringify({ end_of_run: f.setting }),
  );
  const lines: string[] = [];
  const end = { setting: f.setting, log: (l: string) => lines.push(l) };
  const script = `echo "v2 it is." > "$HMU_COORDINATE_REPLY"`;
  // The server does not take the first claim's reply: its scope stays.
  const [, first] = coordinator(state, configDir, script, end, true);
  await coordinatePass(first);
  const dir = runDir(state, "ask", "M1");
  expect(existsSync(join(dir, "coordinate", "reply.txt"))).toBe(true);
  expect(f.calls()).toEqual([]);
  // The same message claimed again: a scope of its own, and both copies end.
  const [ends, again] = coordinator(state, configDir, script, end);
  await coordinatePass(again);
  expect(ends).toHaveLength(1);
  expect(typeof ends[0]?.reply).toBe("string");
  const want = [join(dir, "coordinate", "tree"), join(dir, "coordinate-2", "tree")];
  expect(
    f
      .calls()
      .map((a) => a[1] ?? "")
      .sort(),
  ).toEqual(want.sort());
  for (const p of want) {
    expect(f.calls().find((a) => a[1] === p)?.[2]).toBe(p);
    expect(lines).toContain(`end-of-run command 1 ok for ${p}: (no output)`);
  }
  expect(existsSync(dir)).toBe(false);
});

describe.each([true, false])("a Queue Run, checks pass: %p", (ok) => {
  test(`ended by ${ok ? "success" : "failure"}: one call and one line per copy, before removal`, async () => {
    const f = fake(root);
    const lines: string[] = [];
    const state = join(root, `state-queue${next()}`);
    const ran = await queueJob(state, ok, { setting: f.setting, log: (l) => lines.push(l) });
    // The job ended the way the case says, by its own result.
    expect(ran.threw).toBeUndefined();
    expect((ran.outcome as { action: string }).action).toBe(ok ? "intent" : "red");
    const calls = f.calls();
    const paths = calls.map((a) => a[1] ?? "");
    // c1, c2: the check's copy, and each real path once.
    expect(paths).toContain(join(ran.dir, "check-0", "tree"));
    expect(new Set(paths).size).toBe(paths.length);
    for (const [argc, path, real] of calls) {
      // c3: one argument, the copy's real path, while the copy is still there.
      expect(argc).toBe("1");
      expect(real).toBe(path ?? "");
      expect(path?.startsWith(`${ran.dir}/`)).toBe(true);
    }
    expect(existsSync(ran.dir)).toBe(false);
    // c5: each call has one outcome line of each command in the Queue Run's log.
    const ends = lines.filter((l) => l.startsWith("end-of-run "));
    expect(ends).toHaveLength(2 * paths.length);
    for (const p of paths) {
      expect(
        ends.filter((l) => l === `end-of-run command 1 ok for ${p}: (no output)`),
      ).toHaveLength(1);
      expect(
        ends.filter((l) => l === `end-of-run command 2 failed for ${p}: refused ${p}`),
      ).toHaveLength(1);
    }
  }, 60_000);
});

test("c4: an old Queue work folder gets the command once per old copy before it is replaced", async () => {
  const f = fake(root);
  const state = join(root, `state-queue${next()}`);
  const old = queueDir(state);
  mkdirSync(join(old, "a", "tree"), { recursive: true });
  mkdirSync(join(old, "b", ".git"), { recursive: true });
  writeFileSync(join(old, "a", "tree", "stale.txt"), "old\n");
  const lines: string[] = [];
  const ran = await queueJob(state, true, { setting: f.setting, log: (l) => lines.push(l) });
  expect(ran.threw).toBeUndefined();
  const paths = f.calls().map((a) => a[1] ?? "");
  const olds = [join(old, "a", "tree"), join(old, "b")];
  // The old copies come first, each once, with their real path while they exist.
  expect(paths.slice(0, 2).sort()).toEqual(olds.sort());
  expect(paths.filter((p) => olds.includes(p))).toHaveLength(2);
  for (const p of olds) {
    expect(f.calls().find((a) => a[1] === p)?.[2]).toBe(p);
    expect(lines).toContain(`end-of-run command 1 ok for ${p}: (no output)`);
  }
  expect(existsSync(old)).toBe(false);
});

test.skipIf(noRoot)(
  "c6, c7: an old Queue work folder with a scan error is kept, not recreated over",
  async () => {
    const f = fake(root);
    const state = join(root, `state-queue${next()}`);
    const old = queueDir(state);
    const locked = join(old, "locked");
    mkdirSync(join(old, "tree"), { recursive: true });
    mkdirSync(locked);
    writeFileSync(join(old, "tree", "keep.txt"), "old\n");
    chmodSync(locked, 0o000);
    const lines: string[] = [];
    const said: string[] = [];
    try {
      const log = (l: string) => lines.push(l);
      const ran = await queueJob(state, true, { setting: f.setting, log }, (t) => said.push(t));
      // c7: the job failed with a logged reason and made nothing in the folder.
      expect(ran.outcome).toBeUndefined();
      expect(ran.threw).toContain("kept");
      expect(said.some((t) => t.includes("kept"))).toBe(true);
      expect(readdirSync(old).sort()).toEqual(["locked", "tree"]);
      // c6: the copy found got the command once; nothing was removed.
      expect(f.calls().map((a) => a[1])).toEqual([join(old, "tree")]);
      expect(existsSync(join(old, "tree", "keep.txt"))).toBe(true);
      expect(lines.some((l) => l.startsWith("end-of-run scan failed for "))).toBe(true);
    } finally {
      chmodSync(locked, 0o755);
    }
  },
  60_000,
);
