/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The review command run by the Runner: a stub program, no network, no ocr.

import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Git } from "../src/runner-git.ts";
import { countRemarks, OCR_FILE, type OcrInput, runOcr } from "../src/runner-ocr.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "hmu-ocr-test-"));
const git = () => new Git(["PATH", "HOME"], { name: "T", email: "t@example.org" });
const plain = async (dir: string, list: string[]) =>
  Git.said(await git().run(dir, undefined, list), list);

/** A bare mirror with two commits (base, head). */
async function repo() {
  const root = tmp();
  const seed = join(root, "seed");
  await plain(root, ["init", "--quiet", seed]);
  writeFileSync(join(seed, "a.txt"), "one\n");
  await plain(seed, ["add", "."]);
  await plain(seed, ["commit", "--quiet", "-m", "one"]);
  const base = await plain(seed, ["rev-parse", "HEAD"]);
  writeFileSync(join(seed, "a.txt"), "two\n");
  await plain(seed, ["commit", "--quiet", "-am", "two"]);
  const head = await plain(seed, ["rev-parse", "HEAD"]);
  const mirror = join(root, "mirror.git");
  await plain(root, ["clone", "--quiet", "--bare", seed, mirror]);
  return { root, mirror, base, head };
}

const input = async (command: OcrInput["command"], over: Partial<OcrInput> = {}) => {
  const r = await repo();
  const scope = join(r.root, "scope");
  const i: OcrInput = {
    git: git(),
    mirror: r.mirror,
    base: r.base,
    head: r.head,
    scope,
    command,
    maxOutput: 1 << 20,
    ...over,
  };
  return { r, scope, i };
};

const leftover = () =>
  readdirSync(tmpdir()).filter((n) => n.startsWith("hmu-ocr-") && !n.startsWith("hmu-ocr-test-"));

describe("runOcr", () => {
  test("keeps whitespace-only stderr in the output file", async () => {
    const { i } = await input({ argv: ["sh", "-c", "echo out; printf '  \\n' >&2"] });
    const res = await runOcr(i);
    expect(res.record.ran).toBe(true);
    expect(readFileSync(res.file ?? "", "utf8")).toBe("out\n\n--- stderr ---\n  \n");
  });

  test("prints complete output in a Git copy where BASE..HEAD resolves", async () => {
    const script =
      'git rev-list --count "$0..$1"; git rev-parse HEAD; pwd; echo "$0 $1"; echo 3 remarks';
    const { r, scope, i } = await input({ argv: ["sh", "-c", script, "BASE", "HEAD"] });
    const res = await runOcr(i);
    expect(res.record.ran).toBe(true);
    expect(res.record.remarks).toBe(3);
    expect(res.record.secs).toBeGreaterThanOrEqual(0);
    expect(res.file).toBe(join(scope, OCR_FILE));
    const text = readFileSync(res.file as string, "utf8").split("\n");
    expect(text[0]).toBe("1");
    expect(text[1]).toBe(r.head);
    expect(text[3]).toBe(`${r.base} ${r.head}`);
    expect(text[4]).toBe("3 remarks");
    expect(readdirSync(scope)).toEqual([OCR_FILE]);
    expect(existsSync(text[2] ?? "")).toBe(false);
  });

  test("no command, non-zero exit, missing program, timeout: ran false, no throw, nothing left", async () => {
    const before = leftover().length;
    const cases: [OcrInput["command"], string][] = [
      [undefined, "no review command"],
      [{ argv: ["sh", "-c", "echo bad >&2; exit 3"] }, "status 3"],
      [{ argv: ["/nonexistent/hmu-ocr-stub"] }, "cannot start"],
      [{ argv: ["sleep", "5"], timeout_s: 1 }, "ran longer than 1 s"],
    ];
    for (const [command, why] of cases) {
      const { scope, i } = await input(command);
      const res = await runOcr(i);
      expect(res.record.ran).toBe(false);
      expect(res.record.reason).toContain(why);
      expect(res.file).toBeUndefined();
      expect(existsSync(scope) ? readdirSync(scope) : []).toEqual([]);
    }
    expect(leftover().length).toBe(before);
  });

  test("a cancel ends it; a missing mirror is a record", async () => {
    const { i } = await input(
      { argv: ["sleep", "5"] },
      { cancel: Promise.resolve("the Run was ended") },
    );
    expect((await runOcr(i)).record.reason).toContain("the Run was ended");
    const bad = await input({ argv: ["true"] }, { mirror: join(tmp(), "none.git") });
    const res = await runOcr(bad.i);
    expect(res.record.ran).toBe(false);
    expect(res.record.reason).toContain("Git copy");
  });

  test("remark count", () => {
    expect(countRemarks("  \n")).toBe(0);
    expect(countRemarks("something")).toBe(1);
    expect(countRemarks("x\nFound 0 issues\n")).toBe(0);
    expect(countRemarks("7 findings")).toBe(7);
  });
});
