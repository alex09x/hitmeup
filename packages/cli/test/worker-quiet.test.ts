/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The quiet-window decision: wait, hold, go or limit.

import { expect, test } from "bun:test";
import { quiet } from "../src/worker-quiet.ts";

const base = { threshold: 0, limit: 600, holdLast: 60 };

test("the default threshold 0 goes only when no Run is active", () => {
  expect(quiet({ ...base, active: 0, waited: 0 })).toBe("go");
  expect(quiet({ ...base, active: 1, waited: 0 })).toBe("wait");
});

test("a higher threshold goes at or below it", () => {
  const t = { ...base, threshold: 2 };
  expect(quiet({ ...t, active: 3, waited: 10 })).toBe("wait");
  expect(quiet({ ...t, active: 2, waited: 10 })).toBe("go");
  expect(quiet({ ...t, active: 0, waited: 10 })).toBe("go");
});

test("a count that falls to the threshold before the limit goes, even inside the hold", () => {
  expect(quiet({ ...base, active: 2, waited: 100 })).toBe("wait");
  expect(quiet({ ...base, active: 2, waited: 570 })).toBe("hold");
  expect(quiet({ ...base, active: 0, waited: 570 })).toBe("go");
});

test("the limit with Runs still active is `limit`", () => {
  expect(quiet({ ...base, active: 3, waited: 600 })).toBe("limit");
  expect(quiet({ ...base, active: 3, waited: 9000 })).toBe("limit");
});

test("the hold starts exactly quiet_hold_last_s before the limit, not earlier", () => {
  expect(quiet({ ...base, active: 1, waited: 539 })).toBe("wait");
  expect(quiet({ ...base, active: 1, waited: 540 })).toBe("hold");
  expect(quiet({ ...base, active: 1, waited: 599 })).toBe("hold");
});

test("a hold of 0 seconds never holds", () => {
  expect(quiet({ ...base, holdLast: 0, active: 1, waited: 599 })).toBe("wait");
});
