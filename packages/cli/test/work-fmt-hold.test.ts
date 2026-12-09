/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A Request of an external author that waits for approval carries its mark in
// `request show` and in the list; one that does not, shows no mark.

import { expect, test } from "bun:test";
import * as fmt from "../src/work-fmt.ts";

const MARK = "[external author, waits for approval]";
const base = { code: "issue", state: "inbox", chat: "#ops", rev: 1, title: "Broken", tickets: [] };

test("the mark shows in request show and in the list", () => {
  const held = { ...base, approval: "pending", hold: "external author, waits for approval" };
  expect(fmt.request({ ...held, log: [] })).toContain(`#ops  ${MARK}`);
  expect(fmt.requests({ items: [held] })).toContain(MARK);
});

test("a Request that does not wait shows no mark", () => {
  const plain = { ...base, approval: "approved", hold: null };
  expect(fmt.request({ ...plain, log: [] })).not.toContain("external author");
  expect(fmt.requests({ items: [plain] })).not.toContain("external author");
});
