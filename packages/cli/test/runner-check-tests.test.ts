/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The test result in a check's fact, and what the reviewer is told about it.

import { describe, expect, test } from "bun:test";
import { ranFact } from "../src/runner-check-fact.ts";
import { LIST_MAX, RESULT_MARK, RESULT_MAX } from "../src/runner-check-tests.ts";
import { Done } from "../src/runner-exec.ts";
import { reviewPrompt } from "../src/runner-review.ts";

const BUN = [
  "packages/a/test/one.test.ts:",
  "(pass) one works [1.00ms]",
  "",
  "packages/a/test/two.test.ts:",
  "(pass) two works [1.00ms]",
  "(fail) two breaks [2.00ms]",
  "",
  " 1 pass",
  " 1 fail",
].join("\n");

const argv = ["bun", "test", "{changed_paths}"];
const ran = ["bun", "test", "packages/a/test/one.test.ts", "packages/a/test/two.test.ts"];

describe("the test result of a check's fact", () => {
  test("lists the passed and failed test files from bun test output", () => {
    const f = ranFact(argv, 1, new Done(1, "", BUN, undefined, 1), ran);
    const tail = String(f.tail);
    expect(tail).toContain(`${RESULT_MARK} passed 1: packages/a/test/one.test.ts`);
    expect(tail).toContain("failed 1: packages/a/test/two.test.ts");
  });

  test("a green run lists its files as passed", () => {
    const out = "packages/a/test/one.test.ts:\n(pass) x [1ms]\n";
    const f = ranFact(argv, 1, new Done(0, "", out, undefined, 1), ran.slice(0, 3));
    expect(String(f.tail)).toContain(`${RESULT_MARK} passed 1: packages/a/test/one.test.ts`);
    expect(String(f.tail)).not.toContain("failed");
  });

  test("is bounded in size", () => {
    const many = Array.from(
      { length: 60 },
      (_, i) => `packages/a/test/${"n".repeat(60)}${i}.test.ts`,
    );
    const out = many.map((f) => `${f}:\n(pass) x [1ms]\n`).join("\n");
    const f = ranFact(argv, 1, new Done(0, "", out, undefined, 1), ["bun", "test", ...many]);
    const result = String(f.tail).slice(String(f.tail).indexOf(RESULT_MARK));
    expect(result).toContain(`(+${60 - LIST_MAX} more)`);
    expect([...result].length).toBeLessThanOrEqual(RESULT_MAX + 10);
  });

  test("falls back to the exit code when the output cannot be parsed", () => {
    const ok = ranFact(argv, 1, new Done(0, "garbage", "", undefined, 1), ran);
    expect(String(ok.tail)).toContain(
      "by exit code the check passed for: packages/a/test/one.test.ts",
    );
    const bad = ranFact(argv, 1, new Done(3, "garbage", "", undefined, 1), ran);
    expect(String(bad.tail)).toContain("failed (exit 3)");
  });

  test("skipped neighbors are listed as having no result; no test files means no result", () => {
    const skipped = ["packages/a/test/late.test.ts"];
    const f = ranFact(argv, 1, new Done(0, "", BUN, undefined, 1), ran, skipped);
    expect(String(f.tail)).toContain("skipped, no result for them: packages/a/test/late.test.ts");
    const none = ranFact(["true"], 1, new Done(0, "ok", "", undefined, 1));
    expect(none.tail).toBe("ok");
  });
});

const hand = (tail: string) => ({
  ticket: { name: "a#1", title: "T", criteria: [] },
  request: { code: "a", title: "R", text: "t" },
  profile: { name: "ts" },
  candidate: { checks: [{ argv, exit: 0, secs: 1, tail }] },
});
const prompt = (tail: string) =>
  reviewPrompt(hand(tail), "/r/verdict.json", "h".repeat(40), ["c1"], "");

describe("the reviewer prompt", () => {
  test("carries a passing result and says to close 'existing tests pass' from it", () => {
    const out = "packages/a/test/one.test.ts:\n(pass) x\n";
    const f = ranFact(argv, 1, new Done(0, "", out, undefined, 1), ran.slice(0, 3));
    const p = prompt(String(f.tail));
    expect(p).toContain("packages/a/test/one.test.ts");
    expect(p).toContain("Close a criterion of the form 'existing tests still pass'");
    expect(p).toContain("Do not give cannot_check for it and do not ask for a person");
    expect(p).toContain("do not rerun them");
  });

  test("a failed file can give not_met and skipped tests give no result", () => {
    const skipped = ["packages/a/test/late.test.ts"];
    const f = ranFact(argv, 1, new Done(1, "", BUN, undefined, 1), ran, skipped);
    const p = prompt(String(f.tail));
    expect(p).toContain("failed 1: packages/a/test/two.test.ts");
    expect(p).toContain("not_met when a listed file failed");
    expect(p).toContain("skipped, no result for them: packages/a/test/late.test.ts");
    expect(p).toContain("has no result");
  });

  test("a candidate whose checks carry no result is told nothing new", () => {
    const p = prompt("ok");
    expect(p).not.toContain(RESULT_MARK);
    expect(p).not.toContain("existing tests still pass");
  });
});
