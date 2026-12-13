/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A scope folder whose end-of-run scan fails is kept whole: the copies it shows
// get the command once, the scan error is in the Run's log, no scope is made
// again over it, and no other scope's link takes what it holds, even when the
// kept scope is itself a link.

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
import { coordinatePass } from "../src/runner-coordinate.ts";
import { runDir, runsRoot } from "../src/runner-place.ts";
import { fake, jobOf, next, noRoot } from "./runner-end-fake-support.ts";
import { coordinator } from "./runner-end-kinds-support.ts";

/** Real paths: the command gets real paths (macOS /var is a link). */
const base = realpathSync(mkdtempSync(join(tmpdir(), "hmu-end-kept-")));
const unlock: string[] = [];
afterAll(() => {
  for (const p of unlock) if (existsSync(p)) chmodSync(p, 0o755);
  rmSync(base, { recursive: true, force: true });
});

test.skipIf(noRoot)(
  "c10-c12: a scope with a scan error is kept whole, logged, and not made again",
  async () => {
    const { f, lines, job, state } = jobOf(base, "E1");
    const scope = await job.fresh("fmt-fix");
    const tree = join(scope, "tree");
    mkdirSync(tree);
    writeFileSync(join(tree, "work.txt"), "kept\n");
    writeFileSync(join(scope, "note.txt"), "kept too\n");
    const locked = join(scope, "locked");
    mkdirSync(locked);
    writeFileSync(join(locked, "inside"), "x");
    chmodSync(locked, 0o000);
    unlock.push(locked);
    expect(await job.drop(scope)).toBe(false);
    // c12: the scan error is in the Run's log.
    const scan = lines.filter((l) => l.startsWith("end-of-run scan failed for "));
    expect(scan).toHaveLength(1);
    expect(scan[0]).toMatch(new RegExp(`^end-of-run scan failed for ${locked}: .+`));
    // The copy that was found still got the command.
    expect(f.calls().map((a) => a[1])).toEqual([tree]);
    // c10: kept on disk with all its contents.
    expect(readFileSync(join(tree, "work.txt"), "utf8")).toBe("kept\n");
    expect(readFileSync(join(scope, "note.txt"), "utf8")).toBe("kept too\n");
    expect(existsSync(locked)).toBe(true);
    // c11: the job does not make that scope again over it, nor a folder inside it.
    await expect(job.fresh("fmt-fix")).rejects.toThrow("fmt-fix not made again");
    await expect(job.fresh("fmt-fix/tree")).rejects.toThrow("not made again");
    expect(lines.filter((l) => l.startsWith("scope fmt-fix not made again: "))).toHaveLength(1);
    // A later job of the same Run sees the scan error on the disk and does not either.
    const later = jobOf(base, "E1", state);
    await expect(later.job.fresh("fmt-fix")).rejects.toThrow("not made again");
    // Nor once the folder reads again: it is left to kept-Run recovery.
    chmodSync(locked, 0o755);
    await expect(jobOf(base, "E1", state).job.fresh("fmt-fix")).rejects.toThrow("not made again");
    chmodSync(locked, 0o000);
    expect(readFileSync(join(tree, "work.txt"), "utf8")).toBe("kept\n");
    expect(existsSync(join(scope, "note.txt"))).toBe(true);
    // Discarding it again leaves it to kept-Run recovery: no second scan line, no call.
    expect(await job.drop(scope)).toBe(false);
    expect(lines.filter((l) => l.startsWith("end-of-run scan failed for "))).toHaveLength(1);
    expect(f.calls()).toHaveLength(1);
  },
);

test.skipIf(noRoot)(
  "c10: discarding a scope that links into a kept one leaves all of the kept one",
  async () => {
    const { f, job } = jobOf(base, "E2");
    const kept = await job.fresh("check-0");
    const tree = join(kept, "tree");
    mkdirSync(tree);
    writeFileSync(join(tree, "work.txt"), "kept\n");
    const locked = join(kept, "locked");
    mkdirSync(locked);
    chmodSync(locked, 0o000);
    unlock.push(locked);
    expect(await job.drop(kept)).toBe(false);
    const other = await job.fresh("check-1");
    symlinkSync(tree, join(other, "alias"));
    expect(await job.drop(other)).toBe(true);
    expect(existsSync(other)).toBe(false);
    // Only the link went: the kept tree and its files are where they were.
    expect(readFileSync(join(tree, "work.txt"), "utf8")).toBe("kept\n");
    // The tree had its one call at the first discard, none through the link.
    expect(f.calls().map((a) => a[1])).toEqual([tree]);
  },
);

test.skipIf(noRoot)(
  "c10: a kept scope that is a link keeps its real folder when another scope links into it",
  async () => {
    const { f, job, state, dir } = jobOf(base, "E4");
    // check-0 leads to a folder elsewhere in the runs root.
    const target = join(runsRoot(state), `elsewhere${next()}`);
    const tree = join(target, "tree");
    mkdirSync(tree, { recursive: true });
    writeFileSync(join(tree, "work.txt"), "kept\n");
    const locked = join(target, "locked");
    mkdirSync(locked);
    chmodSync(locked, 0o000);
    unlock.push(locked);
    const kept = join(dir, "check-0");
    mkdirSync(dir, { recursive: true });
    symlinkSync(target, kept);
    expect(await job.drop(kept)).toBe(false);
    expect(f.calls().map((a) => a[1])).toEqual([tree]);
    const other = await job.fresh("check-1");
    symlinkSync(tree, join(other, "alias"));
    expect(await job.drop(other)).toBe(true);
    expect(existsSync(other)).toBe(false);
    // The kept scope's real folder and all in it are where they were.
    expect(readFileSync(join(tree, "work.txt"), "utf8")).toBe("kept\n");
    expect(existsSync(locked)).toBe(true);
    expect(existsSync(join(kept, "tree"))).toBe(true);
    expect(f.calls()).toHaveLength(1);
  },
);

test.skipIf(noRoot)(
  "c11, c12: a scope left unreadable from earlier is logged, kept, and not made again",
  async () => {
    const { f, lines, job, state, dir } = jobOf(base, "E3");
    const scope = join(dir, "agent");
    mkdirSync(join(scope, "tree"), { recursive: true });
    const locked = join(scope, "locked");
    mkdirSync(locked);
    chmodSync(locked, 0o000);
    unlock.push(locked);
    await expect(job.fresh("agent")).rejects.toThrow("agent not made again");
    const scan = lines.filter((l) => l.startsWith("end-of-run scan failed for "));
    expect(scan).toHaveLength(1);
    expect(scan[0]).toMatch(new RegExp(`^end-of-run scan failed for ${locked}: .+`));
    expect(lines).toContain(
      `scope agent not made again: ${scope} was kept after an end-of-run scan error`,
    );
    // The copy it shows got the command before the step failed; it stays on disk.
    expect(existsSync(join(scope, "tree"))).toBe(true);
    expect(f.calls().map((a) => a[1])).toEqual([join(scope, "tree")]);
    // Readable again, a later job of the Run still leaves it to recovery...
    chmodSync(locked, 0o755);
    const later = jobOf(base, "E3", state);
    await expect(later.job.fresh("agent")).rejects.toThrow("not made again");
    expect(existsSync(join(scope, "tree"))).toBe(true);
    // ...which removes it without a second call for the copy (the ledger has it).
    await later.final();
    expect(later.f.calls()).toEqual([]);
    expect(f.calls()).toHaveLength(1);
    expect(existsSync(dir)).toBe(false);
  },
);

test.skipIf(noRoot)(
  "c2, c10: a coordinator job claimed again over an earlier scope it cannot read ends that copy and fails",
  async () => {
    const state = join(base, `state-coord${next()}`);
    const configDir = join(state, "config");
    const f = fake(base);
    mkdirSync(join(configDir, "worker"), { recursive: true, mode: 0o700 });
    writeFileSync(
      join(configDir, "worker", "routing.json"),
      JSON.stringify({ end_of_run: f.setting }),
    );
    const lines: string[] = [];
    const end = { setting: f.setting, log: (l: string) => lines.push(l) };
    const script = `echo "v2 it is." > "$HMU_COORDINATE_REPLY"`;
    const [, first] = coordinator(state, configDir, script, end, true);
    await coordinatePass(first);
    const dir = runDir(state, "ask", "M1");
    const tree = join(dir, "coordinate", "tree");
    expect(existsSync(tree)).toBe(true);
    // A sibling of the earlier claim's tree that cannot be read.
    const locked = join(dir, "coordinate", "locked");
    mkdirSync(locked);
    chmodSync(locked, 0o000);
    unlock.push(locked);
    const [ends, again] = coordinator(state, configDir, script, end);
    await coordinatePass(again);
    // The job failed with the logged reason, and the tree it found got its one call.
    expect(ends).toHaveLength(1);
    expect(String(ends[0]?.failed)).toContain("coordinate not made again");
    expect(f.calls().map((a) => a[1])).toEqual([tree]);
    expect(
      lines.filter((l) => l === `end-of-run command 1 ok for ${tree}: (no output)`),
    ).toHaveLength(1);
    expect(lines.some((l) => l.startsWith(`end-of-run scan failed for ${locked}: `))).toBe(true);
    // Kept whole for recovery.
    expect(existsSync(tree)).toBe(true);
    expect(existsSync(join(dir, "coordinate", "reply.txt"))).toBe(true);
    expect(existsSync(locked)).toBe(true);
  },
);
