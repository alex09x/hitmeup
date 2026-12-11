/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What a reviewer on the `ts` profile is told about tests: install the
// dependencies once per copy of the repository, then run only the test files
// the candidate changed or the Ticket names. The Runner does not run either.

import { readFileSync } from "node:fs";
import { MAX_REQUESTS_PER_REVIEW, REPEAT_MAX } from "@hitmeup/proto";
import { at } from "./json.ts";
import { hasTestResult } from "./runner-check-tests.ts";
import { RERUN, RERUN_ENV } from "./runner-review-rerun.ts";

const TEST_FILE = /^(?:.*\/)?(?:tests?\/.*\.(?:ts|tsx|mjs|js)|[^/]*\.test\.(?:ts|mjs))$/;
const NAMED = /[A-Za-z0-9_@.][A-Za-z0-9_@./-]*\.(?:ts|tsx|mjs|js)\b/g;

/** Whether the repository-relative `path` is a test file. */
export function isTestFile(path: string): boolean {
  return TEST_FILE.test(path);
}

/** The paths a candidate changed, from the changed-path JSON-lines file; deleted ones are left out. */
export function changedPaths(file: string): string[] {
  const out: string[] = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (line === "") continue;
    try {
      const status = at(JSON.parse(line), "status");
      const path = at(JSON.parse(line), "path");
      if (typeof path === "string" && !(typeof status === "string" && status.startsWith("D")))
        out.push(path);
    } catch {
      // A line that is not JSON names no path.
    }
  }
  return out;
}

/** Test files named in the Ticket text and criteria of hand-off `h`. */
export function namedTests(h: unknown): string[] {
  const ticket = at(h, "ticket");
  const texts: unknown[] = [at(ticket, "text")];
  const criteria = at(ticket, "criteria");
  if (Array.isArray(criteria)) for (const c of criteria) texts.push(at(c, "text"));
  const found: string[] = [];
  for (const t of texts) {
    if (typeof t !== "string") continue;
    for (const m of t.matchAll(NAMED)) {
      const p = m[0].replace(/^\.\//, "");
      if (isTestFile(p)) found.push(p);
    }
  }
  return found;
}

const quote = (p: string) =>
  /^[A-Za-z0-9_@./-]+$/.test(p) ? p : `'${p.replaceAll("'", "'\\''")}'`;

/** The test files to run: changed test files first, then the ones the Ticket names, without repeats. */
export function testsToRun(h: unknown, changed: string[]): string[] {
  return [...new Set([...changed.filter(isTestFile), ...namedTests(h)])];
}

/** The builder's rule on the `ts` profile: install once per copy, run only the tests it touched. Empty for any other profile. */
export function tsBuilderTests(h: unknown): string {
  if (at(at(h, "profile"), "name") !== "ts") return "";
  return (
    "- This is a TypeScript (Bun) repository. Run `bun install --frozen-lockfile` once per copy of the repository on the node, before the first `bun test`; do not run it again for the same copy. " +
    "Then run only the tests of the packages and files you changed, for example `bun test packages/store` or `bun test path/to/file.test.ts`. Do not run the whole suite or a bare `bun test`.\n"
  );
}

/** The report's list of test files, asked of a builder on the `ts` profile; empty for any other profile. */
export function tsReportTests(h: unknown): string {
  if (at(at(h, "profile"), "name") !== "ts") return "";
  return ". The report must also have a section `Test files` that lists every test file you added or changed, one repository-relative path per line, or `none`; the reviewer takes exactly those files.";
}

/** The prompt section for hand-off `h` on the `ts` profile; empty for any other profile. */
export function tsTestSection(
  h: unknown,
  changed: string[],
  noResult = false,
  rerun = true,
): string {
  if (at(at(h, "profile"), "name") !== "ts") return "";
  const again = rerun ? REPEAT_WORDS : "";
  if (noResult)
    return (
      "This is a TypeScript (Bun) repository. Run `bun install --frozen-lockfile` once per copy of the repository on the node, before the first `bun test`; do not run it again for the same copy. Run the tests of the changed code itself, scoped to the affected packages or files; never run the whole suite or a bare `bun test`.\n" +
      again
    );
  const files = testsToRun(h, changed);
  const command =
    files.length > 0
      ? `Run exactly this command: bun test ${files.map(quote).join(" ")}`
      : "The change has no test file and the Ticket names none. Run no tests, and judge a test criterion by reading the code.";
  return (
    "This is a TypeScript (Bun) repository. Run `bun install --frozen-lockfile` once per copy of the repository on the node, before the first `bun test`; do not run it again for the same copy. " +
    "Then run only the test files the candidate changed or the Ticket names. " +
    `${command}\n` +
    "Never run the whole suite or a bare `bun test`, and do not widen the run to other test files.\n" +
    (hasTestResult(at(at(h, "candidate"), "checks"))
      ? "A check's test result in the evidence above already covers the test files it lists as passed or failed: do not rerun them, and do not give cannot_check for them. Run only a test file the result lists as skipped or does not list.\n"
      : "") +
    again
  );
}

/** The repeat request, told to the ts reviewer. */
const REPEAT_WORDS = `For a criterion of the form 'test X passes N times in a row, one at a time', do not give cannot_check, and do not judge it from one passing run: a single passing run is not enough for it. Write ${RERUN} (its path is in the environment variable ${RERUN_ENV}) with {"tests":["path/to/x.test.ts"],"times":N,"one_by_one":true}, where times is 1 to ${REPEAT_MAX} and every path is a test file of the candidate, then stop without a verdict. The Runner runs the test file(s) N times, one at a time, with its own test command, and sends you the result of every repeat with the machine load as your next prompt. Judge the criterion from those per-repeat results. At most ${MAX_REQUESTS_PER_REVIEW} repeat requests are served in one review.\n`;
