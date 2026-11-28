/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The shell holds the network process's lines until the page listens: the
// first word (the saved sign-in) comes before the page has loaded, and lost,
// the window would never leave its start screen.

import { expect, test } from "bun:test";
import { LineGate } from "../src/shell/gate.ts";

test("lines before the page listens are held, then given in order", () => {
  const got: string[] = [];
  const gate = new LineGate((l) => got.push(l));
  gate.line('{"k":"hello"}');
  gate.line('{"k":"desk"}');
  expect(got).toEqual([]);
  gate.open();
  expect(got).toEqual(['{"k":"hello"}', '{"k":"desk"}']);
  // Listening: each line is given as it comes, after the held ones.
  gate.line('{"k":"stopped"}');
  expect(got).toEqual(['{"k":"hello"}', '{"k":"desk"}', '{"k":"stopped"}']);
});

test("a reloaded page: the gate holds again until it listens", () => {
  const got: string[] = [];
  const gate = new LineGate((l) => got.push(l));
  // Not open yet (the first page still loading): nothing to ask anew.
  expect(gate.close()).toBe(false);
  gate.line("first");
  gate.open();
  expect(gate.close()).toBe(true);
  gate.line("hello again");
  expect(got).toEqual(["first"]);
  gate.open();
  expect(got).toEqual(["first", "hello again"]);
});

test("a page reloaded after the network process stopped is told the stop", () => {
  const got: string[] = [];
  const gate = new LineGate((l) => got.push(l));
  gate.open();
  const stop = JSON.stringify({ k: "stopped", why: "gone" });
  gate.line(stop);
  // Nothing to ask of a stopped process: the new page gets the stop when it listens.
  expect(gate.close()).toBe(false);
  gate.open();
  expect(got).toEqual([stop, stop]);
});

test("listening twice gives nothing twice", () => {
  const got: string[] = [];
  const gate = new LineGate((l) => got.push(l));
  gate.line("a");
  gate.open();
  gate.open();
  expect(got).toEqual(["a"]);
});
