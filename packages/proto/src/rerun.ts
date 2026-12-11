/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The reviewer's request to run test files again several times, one at a
// time, and the result the Runner hands back (rerun.json).

import { z } from "zod";

/** The most repeats one request may ask for. */
export const REPEAT_MAX = 10;
/** The most repeat requests one review Run may make. */
export const MAX_REQUESTS_PER_REVIEW = 3;
/** The most test files one request may name. */
export const REPEAT_TESTS_MAX = 20;
/** The longest repository-relative test path, in characters. */
export const REPEAT_PATH_MAX = 512;
/** The longest failure tail of one repeat, in characters. */
export const REPEAT_TAIL_MAX = 4000;

const NUL = String.fromCharCode(0);

/** The reason `p` is not a plain relative test path; undefined if it is one. */
function pathError(p: string): string | undefined {
  if (p === "" || p.length > REPEAT_PATH_MAX) {
    return `A test path is 1 to ${REPEAT_PATH_MAX} characters.`;
  }
  if (p.includes(NUL)) return "A test path must not contain a NUL character.";
  if (p.startsWith("-")) return "A test path must not start with a dash.";
  if (p.startsWith("/") || /^[A-Za-z]:/.test(p) || p.includes("\\")) {
    return "A test path must be relative to the repository, with / separators.";
  }
  if (p.split("/").some((part) => part === ".." || part === "." || part === "")) {
    return "A test path must be a plain relative path without .., . or empty parts.";
  }
  return undefined;
}

const testPath = z.string().superRefine((p, ctx) => {
  const e = pathError(p);
  if (e) ctx.addIssue({ code: "custom", message: e });
});

export const RepeatRequestShape = z.strictObject({
  tests: z
    .array(testPath, { error: "The tests are a list of test file paths." })
    .min(1, "Name at least one test file.")
    .max(REPEAT_TESTS_MAX, `Name at most ${REPEAT_TESTS_MAX} test files.`),
  times: z
    .number({ error: "times is a whole number." })
    .int("times is a whole number.")
    .min(1, "times is at least 1.")
    .max(REPEAT_MAX, `times is at most ${REPEAT_MAX}.`),
  one_by_one: z.boolean({ error: "one_by_one is true or false." }).default(true),
});
export type RepeatRequest = z.infer<typeof RepeatRequestShape>;

/** The plain refusal text for a repeat request `v` (parsed JSON), or undefined if it is valid. */
export function repeatRequestError(v: unknown): string | undefined {
  const r = RepeatRequestShape.safeParse(v);
  if (r.success) return undefined;
  const i = r.error.issues[0];
  if (!i) return "The repeat request is not valid.";
  if (i.code === "unrecognized_keys") {
    return `The repeat request has an unknown field: ${i.keys.join(", ")}.`;
  }
  const where = i.path.length > 0 && typeof i.path[0] === "string" ? `${i.path[0]}: ` : "";
  return i.message === "Invalid input" ? `${where}the value is not valid.` : i.message;
}

const count = z.number().int().nonnegative();
const load = z.number().nonnegative();

export const LoadShape = z.strictObject({
  load1: load,
  load5: load,
  load15: load,
  cpus: count,
});
export type Load = z.infer<typeof LoadShape>;

export const RepeatResultShape = z.strictObject({
  n: z.number().int().min(1).max(REPEAT_MAX),
  exit: z.number().int(),
  secs: z.number().nonnegative(),
  passed: z.array(testPath).max(REPEAT_TESTS_MAX),
  failed: z.array(testPath).max(REPEAT_TESTS_MAX),
  tail: z.string().max(REPEAT_TAIL_MAX),
  load: z.strictObject({ before: LoadShape, after: LoadShape }),
});
export type RepeatResult = z.infer<typeof RepeatResultShape>;

export const RepeatResultsShape = z.strictObject({
  repeats: z.array(RepeatResultShape).max(REPEAT_MAX),
});
export type RepeatResults = z.infer<typeof RepeatResultsShape>;
