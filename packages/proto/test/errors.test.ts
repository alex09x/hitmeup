/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The error body and the code catalogue, as the Rust tests check them
// (crates/hitmeup-proto/tests/proto.rs: error_json, statuses).

import { expect, test } from "bun:test";
import { ApiError } from "../src/error.ts";
import { ALL_ERROR_CODES, errorCode, httpStatus } from "../src/error-code.ts";

test("an error is the same JSON as the Rust server's", () => {
  const body = JSON.parse(JSON.stringify(ApiError.rateLimited(30))).error;
  expect(Object.keys(body)).toEqual([
    "code",
    "message",
    "hint",
    "retryable",
    "refetch",
    "retry_after_s",
    "docs",
  ]);
  expect(body).toMatchObject({
    code: "rate_limit.agent",
    retryable: true,
    refetch: false,
    retry_after_s: 30,
    docs: "https://hitmeup.sh/errors/rate_limit.agent",
  });
  expect(typeof body.hint).toBe("string");
  expect(typeof body.message).toBe("string");
  expect(JSON.parse(JSON.stringify(ApiError.authRequired())).error.retry_after_s).toBeNull();
});

test("each code has its status", () => {
  const cases: [string, number][] = [
    ["protocol.version", 426],
    ["auth.pending", 428],
    ["enroll.locked", 423],
    ["address.syntax", 400],
    ["agent.awaiting_approval", 409],
    ["work.run_gone", 410],
    ["work.stale", 409],
    ["work.blocked", 409],
    ["work.move_refused", 422],
    ["audience.changed", 409],
    ["name.taken", 409],
    ["auth.last_passkey", 409],
    ["rate_limit.auth", 429],
    ["request.invalid", 400],
    ["server.internal", 500],
  ];
  for (const [code, status] of cases) {
    const c = errorCode(code);
    expect(c).toBeDefined();
    expect(httpStatus(c as NonNullable<typeof c>)).toBe(status);
  }
  expect(ALL_ERROR_CODES).toHaveLength(52);
  expect(errorCode("stream.cursor_expired")).toBe("stream.cursor_expired");
  expect(errorCode("no.such")).toBeUndefined();
  expect(errorCode("toString")).toBeUndefined();
});
