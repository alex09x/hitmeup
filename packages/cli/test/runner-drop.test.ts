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

test("the end of a Run calls prod-code drop with the Run folder before deleting it", async () => {
  const f = fake("exit 0");
  const { state, dir } = setup();
  const lines: string[] = [];
  await clean(git, { repos: {} } as never, state, handoff, {
    bin: f.bin,
    log: (l) => lines.push(l),
  });
  expect(readFileSync(f.record, "utf8")).toBe(`drop --path ${dir}\npresent\n`);
  expect(existsSync(dir)).toBe(false);
  expect(lines).toEqual([]);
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
