/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The release report of an interrupted Run and the attempt-fenced claim body.

import { expect, test } from "bun:test";
import { groups } from "../src/index.ts";

test("c1: an interrupted report is a failure that needs no reason", () => {
  const r = groups.ReleaseReport.safeParse({ attempt: 2, ok: false, interrupted: true });
  expect(r.success).toBe(true);
  expect(r.data?.steps).toEqual([]);
  // Steps may come with it.
  expect(
    groups.ReleaseReport.safeParse({
      attempt: 1,
      ok: false,
      interrupted: true,
      steps: [{ name: "tag" }],
    }).success,
  ).toBe(true);
});

test("c1: an interrupted success is refused, and a plain failure still needs its reason", () => {
  expect(groups.ReleaseReport.safeParse({ attempt: 1, ok: true, interrupted: true }).success).toBe(
    false,
  );
  expect(groups.ReleaseReport.safeParse({ attempt: 1, ok: false }).success).toBe(false);
  expect(
    groups.ReleaseReport.safeParse({ attempt: 1, ok: false, interrupted: false }).success,
  ).toBe(false);
  expect(
    groups.ReleaseReport.safeParse({ attempt: 1, ok: false, interrupted: false, why: "x" }).success,
  ).toBe(true);
  expect(groups.ReleaseReport.safeParse({ attempt: 1, ok: true }).success).toBe(true);
});

test("c1: the claim body takes no attempt or a positive one and no other key", () => {
  expect(groups.ReleaseClaim.safeParse({}).success).toBe(true);
  expect(groups.ReleaseClaim.safeParse({ attempt: 2 }).data).toEqual({ attempt: 2 });
  expect(groups.ReleaseClaim.safeParse({ attempt: 0 }).success).toBe(false);
  expect(groups.ReleaseClaim.safeParse({ attempt: 1.5 }).success).toBe(false);
  expect(groups.ReleaseClaim.safeParse({ attempt: 1, extra: true }).success).toBe(false);
});
