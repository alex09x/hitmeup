/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The candidate of a review hand-off: an ordinary one has no landed fields; an
// unchanged returned one carries its landing, with paths only when known.

import { expect, test } from "bun:test";
import { CandidateLanded, ReviewCandidate } from "../src/handoff-landed.ts";

const ordinary = {
  id: "RUN1",
  ref: "refs/heads/hmu/ticket/site-1/run-1",
  base_sha: "b".repeat(40),
  head_sha: "a".repeat(40),
  family: "build-family",
  checks: [],
};

const landed = {
  branch: "hmu/group/g1",
  ticket: "site#1",
  note: "The group review of group g1 found: index.html: The title is missing.",
  head: "c".repeat(40),
  parent: "d".repeat(40),
};

test("a candidate without the landed fields is accepted", () => {
  const parsed = ReviewCandidate.safeParse(ordinary);
  expect(parsed.success).toBe(true);
  expect(parsed.data?.landed).toBeUndefined();
});

test("a candidate with a landed record is accepted, with or without paths", () => {
  for (const l of [landed, { ...landed, paths: ["index.html"] }]) {
    const parsed = ReviewCandidate.safeParse({ ...ordinary, landed: l });
    expect(parsed.success).toBe(true);
    expect(parsed.data?.landed?.note).toBe(landed.note);
  }
});

test("a landing that left no commit record is still a landed record", () => {
  expect(CandidateLanded.safeParse({ ...landed, head: null, parent: null }).success).toBe(true);
});

test("a landed record with a commit that is not a full id is refused", () => {
  expect(CandidateLanded.safeParse({ ...landed, head: "c".repeat(12) }).success).toBe(false);
  expect(CandidateLanded.safeParse({ ...landed, branch: "" }).success).toBe(false);
});
