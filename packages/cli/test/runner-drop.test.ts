/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The end of a Run drops the build-node copies of the Run folder first.

import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dropCopies } from "../src/runner-drop.ts";
import type { Git } from "../src/runner-git.ts";
import { clean, runDir } from "../src/runner-place.ts";

const root = mkdtempSync(join(tmpdir(), "hmu-drop-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

let n = 0;
/** A fake prod-code: records its arguments and whether the folder was there. */
function fake(body: string): { bin: string; record: string } {
  const dir = join(root, `bin${n++}`);
  mkdirSync(dir);
  const bin = join(dir, "prod-code");
  const record = join(dir, "record");
  writeFileSync(
    bin,
    `#!/bin/sh\necho "$@" >> '${record}'\nif [ -d "$3" ]; then echo present >> '${record}'; fi\n${body}\n`,
    { mode: 0o755 },
  );
  return { bin, record };
}

const git = { drop: async () => {} } as unknown as Git;
const handoff = { run: { id: "RUN1" }, repo: { name: "shop" } };

function setup() {
  const state = join(root, `state${n++}`);
  const dir = runDir(state, "shop", "RUN1");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "f"), "x");
  return { state, dir };
}

const OPTS = { repos: {} } as never;

function checkout(dir: string, name: string, marker = ".git") {
  mkdirSync(join(dir, name, marker), { recursive: true });
}

test("the end of a Run drops the tree checkout, not the Run folder, before deleting it", async () => {
  const f = fake("exit 0");
  const { state, dir } = setup();
  checkout(dir, "tree");
  const lines: string[] = [];
  await clean(git, OPTS, state, handoff, { bin: f.bin, log: (l) => lines.push(l) });
  expect(readFileSync(f.record, "utf8")).toBe(`drop --path ${dir}/tree\npresent\n`);
  expect(existsSync(dir)).toBe(false);
  expect(lines).toEqual([]);
});

test("every checkout is dropped once; a plain subfolder is not", async () => {
  const f = fake("exit 0");
  const { state, dir } = setup();
  checkout(dir, "tree");
  checkout(dir, "extra");
  mkdirSync(join(dir, "plain"));
  writeFileSync(join(dir, "plain", "f"), "x");
  await clean(git, OPTS, state, handoff, { bin: f.bin, log: () => {} });
  const calls = readFileSync(f.record, "utf8")
    .split("\n")
    .filter((l) => l.startsWith("drop"));
  expect(calls).toEqual([`drop --path ${dir}/extra`, `drop --path ${dir}/tree`]);
});

test("removed answers give one count line and no warning", async () => {
  const f = fake("echo '10.0.0.1: removed'\necho '10.0.0.2: no such copy'\nexit 0");
  const lines: string[] = [];
  await dropCopies("/runs/x/tree", { bin: f.bin, log: (l) => lines.push(l) });
  expect(lines).toEqual(["runner: prod-code drop /runs/x/tree: 1 removed, 0 busy, 1 no such copy"]);
});

test("all nodes without a copy: a warning naming the checkout", async () => {
  const f = fake("echo '10.0.0.1: no such copy'\necho '10.0.0.2: no such copy'\nexit 0");
  const lines: string[] = [];
  await dropCopies("/runs/x/tree", { bin: f.bin, log: (l) => lines.push(l) });
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain("warning");
  expect(lines[0]).toContain("/runs/x/tree");
  expect(lines[0]).toContain("0 removed, 0 busy, 2 no such copy");
});

test("busy is repeated once with --wait 30 and the second counts are logged", async () => {
  const f = fake(
    `if [ "$4" = "--wait" ]; then echo '10.0.0.1: removed'; exit 0; fi\necho '10.0.0.1: busy'\nexit 1`,
  );
  const lines: string[] = [];
  await dropCopies("/runs/x/tree", { bin: f.bin, log: (l) => lines.push(l) });
  const calls = readFileSync(f.record, "utf8").trim().split("\n");
  expect(calls).toEqual(["drop --path /runs/x/tree", "drop --path /runs/x/tree --wait 30"]);
  expect(lines).toEqual(["runner: prod-code drop /runs/x/tree: 1 removed, 0 busy, 0 no such copy"]);
});

test("a still-busy second answer does not loop a third time", async () => {
  const f = fake("echo '10.0.0.1: busy'\nexit 1");
  const lines: string[] = [];
  await dropCopies("/runs/x/tree", { bin: f.bin, log: (l) => lines.push(l) });
  expect(readFileSync(f.record, "utf8").trim().split("\n")).toHaveLength(2);
  expect(lines).toEqual(["runner: prod-code drop /runs/x/tree: 0 removed, 1 busy, 0 no such copy"]);
});

test("no prod-code: one skipped line, the Run folder is still removed", async () => {
  const { state, dir } = setup();
  const lines: string[] = [];
  await clean(git, { repos: {} } as never, state, handoff, {
    bin: join(root, "missing", "prod-code"),
    log: (l) => lines.push(l),
  });
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain("skipped");
  expect(existsSync(dir)).toBe(false);
});

test("a prod-code that rejects the command: one skipped line", async () => {
  const f = fake("echo \"error: unrecognized subcommand 'drop'\" >&2\nexit 2");
  const { state, dir } = setup();
  const lines: string[] = [];
  await clean(git, { repos: {} } as never, state, handoff, {
    bin: f.bin,
    log: (l) => lines.push(l),
  });
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain("skipped");
  expect(existsSync(dir)).toBe(false);
});

test("a drop that exits non-zero is logged and the Run still ends", async () => {
  const f = fake("echo boom >&2\nexit 1");
  const { state, dir } = setup();
  const lines: string[] = [];
  await clean(git, { repos: {} } as never, state, handoff, {
    bin: f.bin,
    log: (l) => lines.push(l),
  });
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain("failed");
  expect(existsSync(dir)).toBe(false);
});

test("a drop that times out is killed, logged, and the Run still ends", async () => {
  const f = fake("exec sleep 30");
  const { state, dir } = setup();
  const lines: string[] = [];
  const t = Date.now();
  await clean(git, { repos: {} } as never, state, handoff, {
    bin: f.bin,
    timeoutMs: 200,
    log: (l) => lines.push(l),
  });
  expect(Date.now() - t).toBeLessThan(10_000);
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain("timed out");
  expect(existsSync(dir)).toBe(false);
});

test("a log that throws does not fail dropCopies", async () => {
  await dropCopies(root, {
    bin: join(root, "missing", "prod-code"),
    log: () => {
      throw new Error("log broke");
    },
  });
});
