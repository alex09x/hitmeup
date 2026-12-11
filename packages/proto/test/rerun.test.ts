/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The reviewer's repeat request and its result shape.

import { describe, expect, test } from "bun:test";
import {
  MAX_REQUESTS_PER_REVIEW,
  REPEAT_MAX,
  RepeatRequestShape,
  RepeatResultsShape,
  repeatRequestError,
} from "../src/index.ts";

const ok = { tests: ["test/a.test.ts"], times: 3 };

describe("repeat request", () => {
  test("constants", () => {
    expect(REPEAT_MAX).toBe(10);
    expect(MAX_REQUESTS_PER_REVIEW).toBe(3);
  });

  test("times 10 with one path parses and one_by_one defaults to true", () => {
    const r = RepeatRequestShape.parse({ tests: ["test/a.test.ts"], times: 10 });
    expect(r).toEqual({ tests: ["test/a.test.ts"], times: 10, one_by_one: true });
    expect(RepeatRequestShape.parse({ ...ok, one_by_one: false }).one_by_one).toBe(false);
    expect(repeatRequestError(ok)).toBeUndefined();
  });

  test("times out of range is refused with a text", () => {
    expect(repeatRequestError({ ...ok, times: 0 })).toBe("times is at least 1.");
    expect(repeatRequestError({ ...ok, times: 11 })).toBe("times is at most 10.");
    expect(repeatRequestError({ ...ok, times: 1.5 })).toBe("times is a whole number.");
    expect(repeatRequestError({ ...ok, times: "3" })).toBe("times is a whole number.");
  });

  test("empty and too long test lists are refused", () => {
    expect(repeatRequestError({ ...ok, tests: [] })).toBe("Name at least one test file.");
    const many = Array.from({ length: 21 }, (_, i) => `test/f${i}.test.ts`);
    expect(repeatRequestError({ ...ok, tests: many })).toBe("Name at most 20 test files.");
    expect(RepeatRequestShape.safeParse({ ...ok, tests: many.slice(0, 20) }).success).toBe(true);
  });

  test("paths with .., NUL or a leading dash are refused", () => {
    for (const bad of ["../x.test.ts", "a/../x.test.ts", "a\u0000b.test.ts", "-x.test.ts"]) {
      const e = repeatRequestError({ ...ok, tests: [bad] });
      expect(e).toBeString();
      expect(e).not.toBe("");
    }
    expect(repeatRequestError({ ...ok, tests: ["a/../x"] })).toContain("..");
    expect(repeatRequestError({ ...ok, tests: ["a\u0000b"] })).toContain("NUL");
    expect(repeatRequestError({ ...ok, tests: ["-x"] })).toContain("dash");
    expect(repeatRequestError({ ...ok, tests: ["/etc/x"] })).toContain("relative");
    expect(repeatRequestError({ ...ok, tests: [""] })).toContain("characters");
  });

  test("not an object and unknown fields are refused", () => {
    expect(repeatRequestError(null)).toBeString();
    expect(repeatRequestError({ ...ok, extra: 1 })).toContain("extra");
    expect(repeatRequestError({ times: 2 })).toBeString();
  });
});

describe("repeat result", () => {
  const load = { load1: 0.5, load5: 0.4, load15: 0.3, cpus: 8 };
  test("a result with load before and after parses", () => {
    const r = {
      repeats: [
        {
          n: 1,
          exit: 1,
          secs: 2.5,
          passed: ["a.test.ts"],
          failed: ["b.test.ts"],
          tail: "boom",
          load: { before: load, after: load },
        },
      ],
    };
    expect(RepeatResultsShape.parse(r)).toEqual(r);
  });
});
