/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The Runner's execution of a repeat request, with a fake runner of the check command.

import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Load } from "@hitmeup/proto";
import { Done } from "../src/runner-exec.ts";
import { NO_TEST_CHECK, RERUN_TEXT_MAX, type RepeatHost, runRepeats } from "../src/runner-rerun.ts";

const load = (n: number): Load => ({ load1: n, load5: 0.5, load15: 0.25, cpus: 8 });
const profile = (checks: string[][]) => ({ profile: { checks, timeout_s: 60 } });
const TEST = ["bun", "test", "{changed_paths}"];

/** A host whose command ends as `end` says; it records the commands and whether two ever overlapped. */
function fake(handoff: unknown, end: (argv: string[], i: number) => Done) {
  const calls: string[][] = [];
  const state = { running: 0, overlap: false };
  const host: RepeatHost = {
    handoff,
    async prepare(name) {
      const scope = mkdtempSync(join(tmpdir(), `rerun-${name}-`));
      return { dir: scope, scope, drop: () => rmSync(scope, { recursive: true, force: true }) };
    },
    async watched(argv) {
      if (++state.running > 1) state.overlap = true;
      await new Promise((r) => setTimeout(r, 2));
      calls.push(argv);
      state.running--;
      return [calls.length, end(argv, calls.length - 1)];
    },
  };
  return { host, calls, state };
}

const green = (argv: string[]) =>
  new Done(
    0,
    argv
      .slice(2)
      .map((f) => `${f}:\n(pass) a\n`)
      .join(""),
    "",
    undefined,
    1.2,
  );

describe("the repeat executor", () => {
  test("times 3 with two files one by one runs 6 processes in sequence", async () => {
    const f = fake(profile([["true"], TEST]), green);
    let n = 0;
    const text = await runRepeats(
      f.host,
      { tests: ["a/x.test.ts", "b/y.test.ts"], times: 3, one_by_one: true },
      () => load(n++),
    );
    expect(f.calls).toHaveLength(6);
    expect(f.calls[0]).toEqual(["bun", "test", "a/x.test.ts"]);
    expect(f.calls[1]).toEqual(["bun", "test", "b/y.test.ts"]);
    expect(f.state.overlap).toBe(false);
    expect(text).toContain("Repeat 3/3: passed");
  });

  test("not one by one runs all files in one process per repeat", async () => {
    const f = fake(profile([TEST]), green);
    await runRepeats(
      f.host,
      { tests: ["a.test.ts", "b.test.ts"], times: 2, one_by_one: false },
      () => load(0),
    );
    expect(f.calls).toEqual([
      ["bun", "test", "a.test.ts", "b.test.ts"],
      ["bun", "test", "a.test.ts", "b.test.ts"],
    ]);
  });

  test("a failed repeat shows its tail and later repeats still run", async () => {
    const f = fake(profile([TEST]), (argv, i) =>
      i === 0
        ? new Done(1, "a.test.ts:\n(fail) boom\n", "expected 1 got 2", undefined, 0.5)
        : green(argv),
    );
    const text = await runRepeats(
      f.host,
      { tests: ["a.test.ts"], times: 3, one_by_one: true },
      () => load(0),
    );
    expect(f.calls).toHaveLength(3);
    expect(text).toContain("Repeat 1/3: FAILED, exit 1");
    expect(text).toContain("failed 1: a.test.ts");
    expect(text).toContain("expected 1 got 2");
    expect(text).toContain("Repeat 2/3: passed");
    expect(text).toContain("Repeat 3/3: passed");
  });

  test("the text lists the load before and after each repeat and is bounded", async () => {
    const f = fake(
      profile([TEST]),
      () => new Done(1, "x".repeat(20000), "y".repeat(20000), undefined, 1),
    );
    let n = 0;
    const tests = Array.from({ length: 20 }, (_, i) => `dir/some-long-name-${i}.test.ts`);
    const big = await runRepeats(f.host, { tests, times: 10, one_by_one: true }, () => load(n++));
    expect([...big].length).toBeLessThanOrEqual(RERUN_TEXT_MAX + 10);
    for (let k = 1; k <= 10; k++) expect(big).toContain(`Repeat ${k}/10: FAILED`);
    expect(big.match(/load before:/g)).toHaveLength(10);
    const small = fake(profile([TEST]), green);
    n = 0;
    const text = await runRepeats(
      small.host,
      { tests: ["a.test.ts"], times: 2, one_by_one: true },
      () => load(n++),
    );
    expect(text).toContain(
      "load before: 0.00 0.50 0.25 on 8 CPUs; after: 1.00 0.50 0.25 on 8 CPUs",
    );
    expect(text).toContain(
      "load before: 2.00 0.50 0.25 on 8 CPUs; after: 3.00 0.50 0.25 on 8 CPUs",
    );
  });

  test("a plain check before a test check that names the placeholder does not refuse the repeat", async () => {
    const f = fake(profile([["sh", "-c", "true"], TEST]), green);
    const text = await runRepeats(f.host, { tests: ["a.test.ts"], times: 1, one_by_one: true });
    expect(text).not.toBe(NO_TEST_CHECK);
    expect(f.calls).toEqual([["bun", "test", "a.test.ts"]]);
  });

  test("a profile without the placeholder check is refused and nothing runs", async () => {
    const f = fake(profile([["true"], ["bun", "test"]]), green);
    const text = await runRepeats(f.host, { tests: ["a.test.ts"], times: 2, one_by_one: true });
    expect(text).toBe(NO_TEST_CHECK);
    expect(f.calls).toHaveLength(0);
  });
});
