/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A Request whose plan the reviewer sent to a person carries the decision
// mark in the list, the board and `request show`; an ordinary one does not.

import { expect, test } from "bun:test";
import * as fmt from "../src/work-fmt.ts";

const base = { code: "shop", state: "shaping", chat: "#ops", rev: 3, title: "Pages", tickets: [] };
const question = {
  text: "Which database holds the pages?",
  options: ["SQLite file", "Postgres server"],
  recommended: 2,
  why: "No storage is named.",
};
const asked = { ...base, card_kind: "decision", plan_question: question };

test("the decision mark shows in the list and the board", () => {
  expect(fmt.requests({ items: [asked] })).toContain("[decision: Which database holds the pages?]");
  expect(fmt.board({ requests: [asked] }, undefined, true)).toContain("[decision:");
});

test("request show gives the question, the options, the recommendation and the reason", () => {
  const out = fmt.request({ ...asked, log: [] });
  expect(out).toContain("[decision: Which database");
  expect(out).toContain("1) SQLite file\n");
  expect(out).toContain("2) Postgres server  (recommended)");
  expect(out).toContain("why: No storage is named.");
});

test("an ordinary Request shows no decision mark", () => {
  const plain = { ...base, card_kind: null, plan_question: null };
  expect(fmt.requests({ items: [plain] })).not.toContain("decision");
  expect(fmt.request({ ...plain, log: [] })).not.toContain("decision");
});
