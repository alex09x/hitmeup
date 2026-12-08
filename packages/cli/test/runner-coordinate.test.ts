/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The coordinator's prompt carries the question, the Ticket, the Request and
// the whole thread as data, and names the reply file; the reply is read from
// the Run folder and an empty one is refused.

import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { coordinatePrompt, readReply } from "../src/runner-coordinate.ts";

const h = {
  job: { link: "L", ask: "A", message: "M", fence: 1 },
  question: { text: "1. Which API version?", author: "planner", author_project: "shopb" },
  ticket: { name: "site#1", title: "Need an API", text: "Add /v1/x", criteria: [{ id: "c1" }] },
  request: { code: "site", title: "The site", text: "Build the site", spec: "Goal: a site" },
  thread: [
    { position: 1, author: "Alex", author_project: "shop", text: "Need an API" },
    { position: 2, author: "planner", author_project: "shopb", text: "1. Which API version?" },
  ],
};

test("the prompt has the question, the Ticket, the Request and the whole thread", () => {
  const p = coordinatePrompt(h, "/tmp/x/reply.txt");
  expect(p).toContain("/tmp/x/reply.txt");
  expect(p).toContain("From planner (shopb):\n1. Which API version?");
  expect(p).toContain("site#1: Need an API");
  expect(p).toContain("site: The site\nBuild the site");
  expect(p).toContain("Spec:\nGoal: a site");
  expect(p).toContain("1. Alex (shop): Need an API\n2. planner (shopb): 1. Which API version?");
});

test("the reply is read from the folder; an empty one is refused", () => {
  const dir = mkdtempSync(join(tmpdir(), "coord-"));
  writeFileSync(join(dir, "reply.txt"), "  v2, drop the old route.\n");
  expect(readReply(dir)).toBe("v2, drop the old route.");
  writeFileSync(join(dir, "reply.txt"), "\n");
  expect(() => readReply(dir)).toThrow("empty reply");
});
