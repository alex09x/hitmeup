/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Token and session scopes (hitmeup-server messaging/scope.rs tests).

import { expect, test } from "bun:test";
import type { Chat } from "../src/messaging/chat.ts";
import { allows, mayUpload } from "../src/messaging/scope.ts";

const chat = (kind: "group" | "dm", id: string): Chat => ({
  kind,
  id,
  name: "x",
  builtin: false,
  members: [],
  my_role: null,
});

test("only canonical post grants may upload", () => {
  expect(mayUpload(null)).toBe(true);
  expect(mayUpload(["post:g:G1"])).toBe(true);
  expect(mayUpload(["read:dm", "post:dm"])).toBe(true);
  expect(mayUpload(["post:#*"])).toBe(true);
  // Legacy or unknown stored items grant nothing.
  expect(mayUpload(["post:#ops"])).toBe(false);
  expect(mayUpload(["post:g:"])).toBe(false);
  expect(mayUpload(["read:#*"])).toBe(false);
});

test("grants are by verb and target", () => {
  const s = ["post:g:G1"];
  expect(allows(s, "post", chat("group", "G1"))).toBe(true);
  // Post is not read.
  expect(allows(s, "read", chat("group", "G1"))).toBe(false);
  expect(allows(s, "post", chat("group", "G2"))).toBe(false);
  // No DM grant.
  expect(allows(s, "post", chat("dm", "D1"))).toBe(false);
  const all = ["read:#*", "read:dm"];
  expect(allows(all, "read", chat("group", "G9"))).toBe(true);
  expect(allows(all, "read", chat("dm", "D1"))).toBe(true);
  expect(allows(all, "post", chat("dm", "D1"))).toBe(false);
  expect(allows(null, "post", chat("dm", "D1"))).toBe(true);
  // A legacy name-based item grants nothing.
  expect(allows(["post:#ops"], "post", chat("group", "G1"))).toBe(false);
});
