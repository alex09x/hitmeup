/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Flaky tests: one mark and one Request per test and repository, however many
// Tickets or passes see the test fail and then pass.

import { expect, test } from "bun:test";
import { workRequests } from "../src/project/work.ts";
import { workFlakyTests, workMarkFlaky } from "../src/project/work-flaky.ts";
import { ALL, lineIn, newBoard } from "./board-support.ts";

function mark(b: ReturnType<typeof newBoard>, test: string, ticket: string, repo = "web") {
  const [now, line] = b.tick();
  const n = line.slice(1);
  return workMarkFlaky(
    b.db,
    repo,
    test,
    ticket,
    b.by(now),
    { id: `RQ${n}`, code: `fl${n}`, title: `Flaky test: ${test}`, text: "x", chat_id: ALL },
    lineIn(ALL, line, line, now),
  );
}

test("the first mark of a test makes its one Request", () => {
  const b = newBoard();
  const r = mark(b, "parses empty input", "site#1");
  expect(r.mark.created).toBe(true);
  expect(r.mark.seen).toBe(1);
  expect(r.request?.title).toBe("Flaky test: parses empty input");
  expect(workRequests(b.db, []).map((x) => x.id)).toEqual([r.request?.id ?? ""]);
});

test("the same test seen flaky again, on any Ticket, makes no second Request", () => {
  const b = newBoard();
  const first = mark(b, "parses empty input", "site#1");
  const again = mark(b, "parses empty input", "site#1");
  const other = mark(b, "parses empty input", "site#2");
  for (const r of [again, other]) {
    expect(r.mark.created).toBe(false);
    expect(r.request).toBeNull();
    expect(r.mark.request_id).toBe(first.request?.id ?? null);
  }
  expect(other.mark.seen).toBe(3);
  expect(workRequests(b.db, [])).toHaveLength(1);
  expect(workFlakyTests(b.db, "web")).toEqual([
    { test: "parses empty input", request_id: first.request?.id ?? null, seen: 3 },
  ]);
});

test("another test, or the same name in another repository, has its own Request", () => {
  const b = newBoard();
  mark(b, "a", "site#1");
  mark(b, "b", "site#1");
  mark(b, "a", "site#1", "api");
  expect(workRequests(b.db, [])).toHaveLength(3);
  expect(workFlakyTests(b.db, "web").map((t) => t.test)).toEqual(["a", "b"]);
});
