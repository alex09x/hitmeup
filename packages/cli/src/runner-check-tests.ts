/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The short result of the tests a check ran, built from the check's own output
// (bun test: a `path:` header per file, then `(pass)` / `(fail)` lines). It is
// the evidence the reviewer closes 'existing tests still pass' from. When the
// output cannot be read, the exit code and the test files of the command give
// the result. Neighbor tests skipped for time are listed and give no result.

import { mask } from "@hitmeup/proto";
import { at } from "./json.ts";

/** The line the result starts with in the check's tail; the reviewer prompt looks for it. */
export const RESULT_MARK = "Test result:";
/** The most file names one list of the result shows. */
export const LIST_MAX = 20;
/** The most characters of the whole result. */
export const RESULT_MAX = 1500;

const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/;
const HEADER = /^(\S.*\.(?:test|spec)\.[cm]?[jt]sx?|\S.*\/tests?\/\S+\.[cm]?[jt]sx?):$/;

export interface TestResult {
  passed: string[];
  failed: string[];
  /** True when the per-file result came from the output; false: from the exit code. */
  parsed: boolean;
}

/** The test files named in a command line. */
export function testFilesOf(argv: string[]): string[] {
  return argv.filter((a) => TEST_FILE.test(a) || /(?:^|\/)tests?\/\S+\.[cm]?[jt]sx?$/.test(a));
}

/** Passed and failed test files from bun test `output`; parsed is false when it holds none. */
export function parseBunTest(output: string): TestResult {
  const passed = new Set<string>();
  const failed = new Set<string>();
  let file: string | undefined;
  for (const raw of output.split("\n")) {
    const line = raw.trimEnd();
    const h = HEADER.exec(line);
    if (h) {
      file = h[1] as string;
      continue;
    }
    if (file === undefined) continue;
    if (line.startsWith("(fail)")) failed.add(file);
    else if (line.startsWith("(pass)")) passed.add(file);
  }
  for (const f of failed) passed.delete(f);
  return { passed: [...passed], failed: [...failed], parsed: passed.size + failed.size > 0 };
}

function list(names: string[]): string {
  const shown = names.slice(0, LIST_MAX).join(" ");
  return names.length > LIST_MAX ? `${shown} (+${names.length - LIST_MAX} more)` : shown;
}

/**
 * The result text of a check that ended with `exit` (null: stopped), whose
 * output was `output`, whose command named `files`, and which left out the
 * neighbor tests `skipped`. Empty when the check ran no test file.
 */
export function testResult(
  output: string,
  exit: number | null,
  files: string[],
  skipped: string[] = [],
): string {
  const r = parseBunTest(output);
  const parts: string[] = [];
  if (r.parsed) {
    if (r.passed.length > 0) parts.push(`passed ${r.passed.length}: ${list(r.passed)}`);
    if (r.failed.length > 0) parts.push(`failed ${r.failed.length}: ${list(r.failed)}`);
    if (exit !== 0 && r.failed.length === 0)
      parts.push(`the check did not end green (exit ${exit ?? "none"}), see the output`);
  } else if (files.length > 0) {
    let how = `failed (exit ${exit})`;
    if (exit === 0) how = "passed";
    else if (exit === null) how = "did not finish (stopped), no result";
    parts.push(`output not readable per file; by exit code the check ${how} for: ${list(files)}`);
  }
  if (skipped.length > 0) parts.push(`skipped, no result for them: ${list(skipped)}`);
  if (parts.length === 0) return "";
  const text = `${RESULT_MARK} ${parts.join("; ")}`;
  const cut = [...mask(text)];
  return cut.length > RESULT_MAX ? `${cut.slice(0, RESULT_MAX).join("")} [cut]` : cut.join("");
}

/** Whether a check of the hand-off's `checks` carries a test result in its tail. */
export function hasTestResult(checks: unknown): boolean {
  return (
    Array.isArray(checks) &&
    checks.some((c) => {
      const tail = at(c, "tail");
      return typeof tail === "string" && tail.includes(`\n${RESULT_MARK} `);
    })
  );
}
