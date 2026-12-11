/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A lead Run's hand-off and its six decisions, with invented names only.

import { lead } from "@hitmeup/proto";

export const LEAD_RUN = "01HLEADLEADLEADLEADLEADLEA";
export const CANDIDATE = "01HCANDCANDCANDCANDCANDCAN";

/** A lead hand-off of the Ticket web#3 of an invented shop; `over` replaces top-level parts. */
export function leadHandoff(over: Record<string, unknown> = {}): Record<string, unknown> {
  return lead.Handoff.parse({
    run: {
      id: LEAD_RUN,
      fence: 7,
      purpose: "lead",
      lease_ms: 600_000,
      lease_remaining_ms: 590_000,
    },
    round: 1,
    rounds_max: 2,
    model: "",
    agent_tool_hints: "Run the tests on the build node with `nodekit exec -- bun test FILE`.",
    request: {
      name: "web",
      code: "web",
      title: "A team page",
      text: "Add a page that lists the team members of Acme Bakery.",
      spec: "A page /team lists each member by name.",
    },
    ticket: {
      name: "web#3",
      title: "Write the team page",
      text: "Add the page /team.",
      criteria: ["The page /team lists the members by name.", "Its tests pass."],
      profile: "web",
      blocked_by: [],
      cause: "cannot_check",
      candidate: CANDIDATE,
    },
    runs: [
      {
        id: "01HBUILDBUILDBUILDBUILDBUI",
        purpose: "build",
        state: "done",
        note: "Wrote the page and its test.",
        verdict: null,
        candidate: "01HBUILDBUILDBUILDBUILDBUI",
        at: 1,
      },
    ],
    words: [{ kind: "comment", author: "Dana", text: "Sort by first name.", at: 2 }],
    tickets: [{ name: "web#2", title: "The layout", state: "done" }],
    earlier: [],
    repo: { name: "bakery", url: "/tmp/bakery.git", base: "main", base_sha: "a".repeat(40) },
    ...over,
  }) as unknown as Record<string, unknown>;
}

const ticket = {
  title: "Write the team page",
  text: "Add the page /team, sorted by first name.",
  criteria: ["The page /team lists the members by first name."],
  profile: "web",
};

/** One valid decision of each kind. */
export const DECISIONS: Record<lead.DecisionKind, Record<string, unknown>> = {
  rewrite: { kind: "rewrite", reason: "The order was unclear.", ...ticket },
  split: {
    kind: "split",
    reason: "The page and its data land apart.",
    tickets: [
      { ...ticket, title: "The members' data", blocked_by: [] },
      { ...ticket, blocked_by: [1] },
    ],
  },
  replan: { kind: "replan", reason: "The plan misses the data source." },
  close: {
    kind: "close",
    reason: "web#2 already put the page in main.",
    outcome: "superseded",
    replaced_by: "web#2",
  },
  accept: {
    kind: "accept",
    reason: "I ran `bun test test/team.test.ts` on the build node: 3 passed.",
    candidate: CANDIDATE,
  },
  ask: {
    kind: "ask",
    reason: "The order is a choice of the owner.",
    question: "Which order?",
    options: ["By first name", "By last name"],
    recommended: 1,
  },
};
