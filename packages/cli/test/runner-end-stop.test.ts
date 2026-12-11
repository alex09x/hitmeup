/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Recovery of a Run stopped with its worker (forget on the next start): copies
// ended before the stop, interrupted calls, a folder kept after a scan error.
// Every kind of Run: runner-end-every-kind.test.ts.

import { afterAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendLine } from "../src/runner-end-ledger.ts";
import { noRoot } from "./runner-end-fake-support.ts";
import { stopped } from "./runner-end-stop-support.ts";

const root = mkdtempSync(join(tmpdir(), "hmu-end-stop-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const calledFor = (t: ReturnType<typeof stopped>, p: string) =>
  t.f.calls().filter((a) => a[1] === p).length;

test("c6, c11: a copy with done is not passed again, by one recovery or two", async () => {
  const t = stopped(root, "stop-done", ["agent/tree", "check-0/tree"]);
  const ended = join(t.dir, "agent/tree");
  appendLine(t.ledger, `begin ${ended}`);
  appendLine(t.ledger, `done ${ended}`);
  await t.recover();
  await t.recover();
  expect(calledFor(t, ended)).toBe(0);
  expect(calledFor(t, join(t.dir, "check-0/tree"))).toBe(1);
  expect(existsSync(t.dir)).toBe(false);
});

test("c7: begin without done, the copy still on disk: one more call, with the note", async () => {
  const t = stopped(root, "stop-retry", ["agent/tree"]);
  const p = join(t.dir, "agent/tree");
  appendLine(t.ledger, `begin ${p}`);
  await t.recover();
  expect(calledFor(t, p)).toBe(1);
  const own = t.logs["stop-retry"] ?? [];
  expect(own).toContain(
    `end-of-run command 1 ok for ${p}: (no output) (retried after interruption)`,
  );
  expect(existsSync(t.dir)).toBe(false);
});

test("c8: begin without done, the copy already gone: no call, the line says so", async () => {
  const t = stopped(root, "stop-gone", ["check-0/tree"]);
  const gone = join(t.dir, "agent/tree");
  appendLine(t.ledger, `begin ${gone}`);
  await t.recover();
  expect(calledFor(t, gone)).toBe(0);
  expect(t.logs["stop-gone"]).toContain(
    `end-of-run command for ${gone} not repeated: copy already gone after interruption`,
  );
});

test.skipIf(noRoot)(
  "c9, c10, c11: a scan error keeps the Run; its line is in its own log",
  async () => {
    const t = stopped(root, "stop-scan", ["agent/tree"]);
    const locked = join(t.dir, "locked");
    mkdirSync(locked);
    chmodSync(locked, 0o000);
    try {
      await t.recover();
      // c9: everything stays.
      expect(readdirSync(t.dir).sort()).toEqual(["agent", "locked"]);
      // c10: the scan error is in the stopped Run's own log.
      expect(
        (t.logs["stop-scan"] ?? []).some((l) => l.startsWith("end-of-run scan failed for ")),
      ).toBe(true);
      expect(Object.keys(t.logs)).toEqual(["stop-scan"]);
      // c11: the retry does not call the command again for the path with done.
      await t.recover();
      expect(calledFor(t, join(t.dir, "agent/tree"))).toBe(1);
    } finally {
      chmodSync(locked, 0o755);
    }
  },
);
