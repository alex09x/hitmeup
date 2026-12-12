/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The short prompt of a rebase Run: only the conflict with the base, the saved result kept.

import { expect, test } from "bun:test";
import { handoffPrompt } from "../src/runner-prompt.ts";

const handoff = (run: Record<string, unknown>) => ({
  ticket: {
    name: "web#2",
    title: "The page",
    text: "Make the page open.",
    criteria: [{ id: "c1", text: "it opens" }],
    fix_round: 0,
    note: "The base moved and the candidate conflicts with it. Conflicted paths: NOTES.md.",
  },
  request: { code: "web", title: "Site", spec: "the long spec of the Request" },
  run,
  previous: { ref: "refs/x", head_sha: "b".repeat(40) },
  profile: { checks: [["bun", "run", "check"]] },
});

test("a rebase Run gets the short conflict-only prompt", () => {
  const p = handoffPrompt(
    "shop/builder",
    handoff({ purpose: "fix", rebase: true }),
    "/r/report.md",
  );
  expect(p).toContain("This is a short rebase Run.");
  expect(p).toContain("do not redo the work");
  expect(p).toContain("Conflicted paths: NOTES.md.");
  // None of the long brief: the Ticket text, the criteria, the Request, the fix round.
  expect(p).not.toContain("Make the page open.");
  expect(p).not.toContain("it opens");
  expect(p).not.toContain("the long spec of the Request");
  expect(p).not.toContain("This is a round of fixes");
  // The rules of the run still come last.
  expect(p).toContain("# Rules of this run");
  expect(p).toContain("/r/report.md");
});

test("an ordinary fix keeps the full prompt", () => {
  for (const run of [{ purpose: "fix" }, { purpose: "fix", rebase: false }]) {
    const p = handoffPrompt("shop/builder", handoff(run), "/r/report.md");
    expect(p).not.toContain("short rebase Run");
    expect(p).toContain("This is a round of fixes (round 0).");
    expect(p).toContain("Make the page open.");
    expect(p).toContain("the long spec of the Request");
  }
});

test("a rebase marker on a build is ignored", () => {
  const p = handoffPrompt("shop/builder", handoff({ purpose: "build", rebase: true }), "/r/r.md");
  expect(p).not.toContain("short rebase Run");
  expect(p).toContain("Make the page open.");
});
