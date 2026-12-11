/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The candidate's patch-id helper of the Queue, on a real repository.

import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { patchId, samePatch } from "../src/queue-patch.ts";
import { Git } from "../src/runner-git.ts";

const LINES = Array.from({ length: 12 }, (_, i) => `line ${i + 1}\n`).join("");

async function repo() {
  const d = mkdtempSync(join(tmpdir(), "hmu-patch-"));
  const g = new Git(["PATH", "HOME"], { name: "Test Owner", email: "owner@example.org" });
  const work = join(d, "work");
  mkdirSync(work);
  const plain = async (list: string[]) => Git.said(await g.run(work, undefined, list), list);
  await plain(["init", "--quiet", "-b", "main"]);
  const commit = async (text: string, name: string) => {
    writeFileSync(join(work, "NOTES.md"), text);
    await plain(["add", "--all"]);
    await plain(["commit", "--quiet", "-m", name]);
    return plain(["rev-parse", "HEAD"]);
  };
  return { d, g, work, commit, git: (...a: string[]) => plain(a) };
}

test("the same change over a shifted context has the same id, a changed line another", async () => {
  const r = await repo();
  const a = await r.commit(LINES, "a");
  const b = await r.commit(LINES.replace("line 10\n", "line ten\n"), "b");
  // The same edit of line 10 after three lines were put on top: other offsets, other blobs.
  const shifted = `x\ny\nz\n${LINES}`;
  const c = await r.commit(shifted, "c");
  const d2 = await r.commit(shifted.replace("line 10\n", "line ten\n"), "d");
  const e = await r.commit(shifted.replace("line 10\n", "line TEN\n"), "e");
  const mirror = join(r.work, ".git");
  const id = (x: string, y: string, n: string) => patchId(r.g, mirror, x, y, join(r.d, n));
  const first = await id(a, b, "1");
  expect(await id(c, d2, "2")).toBe(first);
  expect(await id(d2, e, "3")).not.toBe(first);
  expect(await id(c, e, "4")).not.toBe(first);
  expect(await samePatch(r.g, mirror, [a, b], [c, d2], join(r.d, "s1"))).toBe(true);
  expect(await samePatch(r.g, mirror, [a, b], [c, e], join(r.d, "s2"))).toBe(false);
});

test("a git failure makes the comparison false, not an error", async () => {
  const r = await repo();
  const a = await r.commit(LINES, "a");
  const b = await r.commit(`${LINES}more\n`, "b");
  const mirror = join(r.work, ".git");
  const missing = "f".repeat(40);
  expect(await samePatch(r.g, mirror, [a, b], [missing, b], join(r.d, "s"))).toBe(false);
  // The same commit twice is an empty patch: no id, so no claim of equality.
  expect(await samePatch(r.g, mirror, [a, a], [a, a], join(r.d, "t"))).toBe(false);
});
