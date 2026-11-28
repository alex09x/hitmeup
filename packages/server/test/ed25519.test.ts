/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Strict ed25519 verification, as `verify_strict` in the Rust server.

import { expect, test } from "bun:test";
import { createPublicKey, sign } from "node:crypto";
import { smallOrder, verifyStrict } from "../src/ed25519.ts";
import { key } from "./agent.ts";

const raw = (k: ReturnType<typeof key>) =>
  new Uint8Array(
    (createPublicKey(k).export({ format: "der", type: "spki" }) as Buffer).subarray(-32),
  );

test("a real key's signature verifies, a changed message does not", () => {
  const k = key(7);
  const sig = new Uint8Array(sign(null, Buffer.from("hello"), k));
  expect(verifyStrict(raw(k), "hello", sig)).toBe(true);
  expect(verifyStrict(raw(k), "hellO", sig)).toBe(false);
});

test("keys and R of small order are refused", () => {
  // The identity: with it and R = identity, S = 0 "verifies" any message under a lax check.
  const identity = new Uint8Array(32);
  identity[0] = 1;
  expect(smallOrder(identity)).toBe(true);
  const forged = new Uint8Array(64);
  forged[0] = 1;
  expect(verifyStrict(identity, "anything", forged)).toBe(false);
  // The sign bit does not hide one.
  const signed = new Uint8Array(identity);
  signed[31] = 0x80;
  expect(smallOrder(signed)).toBe(true);
  expect(smallOrder(raw(key(7)))).toBe(false);
});
