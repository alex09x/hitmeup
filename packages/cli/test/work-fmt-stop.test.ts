/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `hmu waiting` for a conversation between projects that stopped at the round
// limit: the rounds, the thread, what each side proposes, what to decide, and
// the commands; the same item on the asked side has nothing to decide.

import { expect, test } from "bun:test";
import { waiting } from "../src/work-fmt.ts";

const message = (n: number, who: string, project: string, body: string) => ({
  message: `M${n}`,
  author: { name: who, project },
  body,
  pos: n,
  at: n,
});

const stop = (side: "asking" | "asked") => ({
  rounds: 3,
  rounds_max: 3,
  side,
  asking_project: "shop",
  asked_project: "shopb",
  thread: [message(1, "planner", "shopb", "Which version?"), message(2, "alex", "shop", "v2.")],
  positions: {
    asked: { project: "shopb", text: "Use the v2 route." },
    asking: { project: "shop", text: "We need a new route." },
  },
  decide: side === "asking" ? ["accept", "work"] : [],
});

test("the asking side sees the thread, both positions, what to decide and the commands", () => {
  const text = waiting({
    items: [
      {
        kind: "ticket",
        name: "site#1",
        title: "Add the page",
        why: "The conversation with shopb stopped after 3 rounds with no plan and no agreement.",
        do: [
          "hmu -p shop ticket thread list site#1",
          "hmu -p shop ticket decide site#1 accept --if-rev 4",
          "hmu -p shop ticket decide site#1 work --if-rev 4",
        ],
        stop: stop("asking"),
      },
    ],
  });
  expect(text).toContain("site#1  Add the page");
  expect(text).toContain("Stopped after 3 of 3 rounds: no plan and no agreement.");
  expect(text).toContain("#1  planner (shopb): Which version?");
  expect(text).toContain("#2  alex (shop): v2.");
  expect(text).toContain("shop proposes: We need a new route.");
  expect(text).toContain("shopb proposes: Use the v2 route.");
  expect(text).toContain(
    "To decide: accept the answer of the asked project, or order it to do the work.",
  );
  expect(text).toContain("    hmu -p shop ticket decide site#1 accept --if-rev 4");
  expect(text).toContain("    hmu -p shop ticket decide site#1 work --if-rev 4");
});

test("the asked side sees the same conversation and that the asking project decides", () => {
  const text = waiting({
    items: [
      {
        kind: "request",
        name: "api",
        title: "Need an API",
        why: "shop decides.",
        do: ["hmu -p shopb request thread list api"],
        stop: stop("asked"),
      },
    ],
  });
  expect(text).toContain("Stopped after 3 of 3 rounds");
  expect(text).toContain("shop proposes: We need a new route.");
  expect(text).toContain("To decide: the asking project accepts the answer or orders the work.");
  expect(text).not.toContain("ticket decide");
});

test("an item with no stopped conversation prints as before", () => {
  const text = waiting({
    items: [{ kind: "request", name: "a", title: "T", why: "A new Request.", do: ["hmu x"] }],
  });
  expect(text).not.toContain("Stopped");
  expect(text).toBe("a  T\n  A new Request.\n    hmu x\n");
});
