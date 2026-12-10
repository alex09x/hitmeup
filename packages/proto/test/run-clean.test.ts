/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The schemas of the Run branch cleanup route: the request of the Queue, the
// list of closed Requests with their branches and `held` marks, the report.

import { expect, test } from "bun:test";
import { runClean } from "../src/index.ts";

const branch = {
  ticket: "site#1",
  ticket_state: "done",
  run: "01RUN",
  branch: "hmu/site-1/01run",
  held: false,
  held_by: null,
};

test("the request names a repository and nothing else", () => {
  expect(runClean.CleanupRequest.safeParse({ repo: "web" }).success).toBe(true);
  expect(runClean.CleanupRequest.safeParse({}).success).toBe(false);
  expect(runClean.CleanupRequest.safeParse({ repo: "" }).success).toBe(false);
  expect(runClean.CleanupRequest.safeParse({ repo: "web", extra: 1 }).success).toBe(false);
});

test("the list carries each branch with its held mark", () => {
  const list: runClean.CleanupList = {
    requests: [
      {
        request: "site",
        closed_by: "landed",
        branches: [branch, { ...branch, run: "02", held: true, held_by: "site#2" }],
      },
    ],
  };
  expect(runClean.CleanupList.parse(list)).toEqual(list);
  expect(runClean.CleanupList.parse({ requests: [] })).toEqual({ requests: [] });
});

test("the list refuses a branch without its mark, and an unknown reason of closing", () => {
  const { held: _held, ...unmarked } = branch;
  expect(
    runClean.CleanupList.safeParse({
      requests: [{ request: "site", closed_by: "landed", branches: [unmarked] }],
    }).success,
  ).toBe(false);
  expect(
    runClean.CleanupList.safeParse({
      requests: [{ request: "site", closed_by: "open", branches: [branch] }],
    }).success,
  ).toBe(false);
});

test("the report of a cleaned Request answers applied", () => {
  expect(runClean.CleanupDone.parse({ applied: true })).toEqual({ applied: true });
  expect(runClean.CleanupDone.safeParse({}).success).toBe(false);
});
