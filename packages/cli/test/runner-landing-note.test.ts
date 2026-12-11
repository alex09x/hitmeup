/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The reviewer's landing note in the commit message of a landing.

import { expect, test } from "bun:test";
import { ticketMessage, withLandingNote } from "../src/runner-git-author.ts";

const note = "Title reworded as the reviewer asked.";

test("without a note the message is unchanged", () => {
  const m = ticketMessage("The page", "web#1", 5);
  expect(withLandingNote(m, undefined)).toBe(m);
});

test("the note follows the Ticket line and precedes Fixes or Refs", () => {
  expect(withLandingNote(ticketMessage("The page", "web#1", 5), note)).toBe(
    `The page\n\nTicket: web#1\n\n${note}\nFixes #5`,
  );
  expect(withLandingNote(ticketMessage("The page", "web#1", 5, false), note)).toBe(
    `The page\n\nTicket: web#1\n\n${note}\nRefs #5`,
  );
  expect(withLandingNote(ticketMessage("The page", "web#1"), note)).toBe(
    `The page\n\nTicket: web#1\n\n${note}`,
  );
});

test("a second landing attempt does not add the note twice", () => {
  const once = withLandingNote(ticketMessage("The page", "web#1", 5), note);
  expect(withLandingNote(once, note)).toBe(once);
});

test("a note that is only the start of other body text still lands", () => {
  const m = ticketMessage("The page", "web#1", 5);
  expect(withLandingNote(m, "Ticket")).toBe("The page\n\nTicket: web#1\n\nTicket\nFixes #5");
  expect(withLandingNote(m, "The")).toBe("The page\n\nTicket: web#1\n\nThe\nFixes #5");
});

test("a note with an attribution or Ticket line is refused", () => {
  const m = ticketMessage("The page", "web#1");
  for (const bad of [
    "x\nCo-authored-by: A <a@b.example>",
    "🤖 Generated with a tool",
    "Ticket: x#2",
  ])
    expect(() => withLandingNote(m, bad)).toThrow();
});
