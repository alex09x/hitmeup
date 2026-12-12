/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The Ticket reviewer is told which findings block acceptance and that the
// others become follow-up work without returning the Ticket.

import { expect, test } from "bun:test";
import { review } from "@hitmeup/proto";
import { FINDINGS_RULES, verdictTail } from "../src/runner-review.ts";

test("the reviewer marks each finding blocking or nonblocking by the rules", () => {
  const tail = verdictTail("/r/verdict.json", ["c1"]);
  expect(tail).toContain(FINDINGS_RULES);
  for (const blocking of [
    "a criterion that is not met",
    "a failing check or test",
    "a crash",
    "loss of data or work",
    "corrupted state",
    "a security hole",
    "a violation of the repository's rules",
  ])
    expect(FINDINGS_RULES).toContain(blocking);
  expect(FINDINGS_RULES).toContain("Nonblocking (false): rare edge cases, races and improvements");
  expect(FINDINGS_RULES).toContain("follow-up Ticket");
  // The example in the prompt is a valid verdict with the flag.
  const shape = tail.split("\n")[1] ?? "";
  const v = review.Verdict.parse(JSON.parse(shape));
  expect(v.findings[0]?.blocking).toBe(true);
  expect(review.verdictError(v, ["c1"])).toBeUndefined();
});
