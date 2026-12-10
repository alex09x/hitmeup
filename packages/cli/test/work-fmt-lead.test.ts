/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A Ticket that waits for the lead after its Runs failed in a row says so in
// `ticket show` and on its Request's Ticket line; one that waits for a person
// keeps its own words.

import { expect, test } from "bun:test";
import * as fmt from "../src/work-fmt.ts";

const ticket = { name: "site#1", state: "ready", title: "Write the page", rev: 7, waits: "lead" };

test("ticket show says the Ticket waits for the lead", () => {
  const out = fmt.ticket(ticket);
  expect(out).toContain("(waits for the lead)");
  expect(out).not.toContain("waits for a person");
});

test("the Ticket line of its Request says the same", () => {
  const out = fmt.request({
    code: "site",
    state: "building",
    chat: "c",
    tickets: [ticket],
    log: [],
  });
  expect(out).toContain("Write the page  (waits for the lead)");
});

test("a Ticket that waits for a person still says a person", () => {
  expect(fmt.ticket({ ...ticket, waits: "person" })).toContain("(waits for a person)");
});
