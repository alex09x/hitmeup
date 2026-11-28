/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Ids, names, lifetimes and body limits, as the Rust tests check them
// (id.rs, name.rs, duration.rs, tests/proto.rs body_limits).

import { describe, expect, test } from "bun:test";
import {
  AccountId,
  ApiError,
  BODY_BYTES,
  BODY_CHARS,
  canonicalId,
  checkBody,
  DEFAULT_LIMITS,
  DeviceId,
  formatLifetime,
  MessageId,
  Name,
  newId,
  ProjectId,
  parseLifetime,
  parseName,
  shortest,
  TEXT_MAX,
} from "../src/index.ts";

describe("ids", () => {
  test("a new id parses back to itself and a non-ULID is refused", () => {
    const a = newId(AccountId);
    expect(AccountId.parse(a)).toBe(a);
    expect(JSON.stringify(a)).toBe(`"${a}"`);
    expect(AccountId.safeParse("nope").success).toBe(false);
    expect(DeviceId.safeParse("nope").success).toBe(false);
  });

  test("an id is upper case, as the Rust crate prints it", () => {
    const a = newId(AccountId);
    expect(AccountId.parse(a.toLowerCase())).toBe(a);
  });

  test("a canonical id carries its project", () => {
    const c = { project_id: newId(ProjectId), id: newId(MessageId) };
    expect(canonicalId(MessageId).parse(JSON.parse(JSON.stringify(c)))).toEqual(c);
  });
});

describe("names", () => {
  test("valid names are lowercased", () => {
    expect(parseName("Alice-1_x")).toBe("alice-1_x");
    expect(parseName("a".repeat(64))).toBe("a".repeat(64));
    expect(Name.parse("Ops")).toBe("ops" as Name);
  });

  test("invalid names and id-shaped names are address.syntax", () => {
    for (const bad of [
      "",
      "-a",
      "_a",
      "a b",
      "a/b",
      "a.b",
      "é",
      "a".repeat(65),
      "01jd7k3n8p5q2r9s4t6v8w0x1y",
    ]) {
      let caught: unknown;
      try {
        parseName(bad);
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(ApiError);
      expect((caught as ApiError).code).toBe("address.syntax");
      expect(Name.safeParse(bad).success).toBe(false);
    }
  });
});

describe("lifetimes", () => {
  test("non-ASCII input is refused", () => {
    for (const s of ["1日", "é", "30м", "1d\u{301}", "日", "１d"]) {
      expect(parseLifetime(s)).toBeUndefined();
    }
  });

  test("lifetimes round-trip", () => {
    expect(parseLifetime("30m")).toBe(1_800_000);
    expect(parseLifetime("12H")).toBe(43_200_000);
    expect(parseLifetime("90d")).toBe(7_776_000_000);
    expect(parseLifetime("forever")).toBeNull();
    // As Rust's i64 parse does, a leading + is taken.
    expect(parseLifetime("+5d")).toBe(5 * 86_400_000);
    for (const bad of ["", "d", "0d", "-1d", "1w", "36501d", "1.5h"]) {
      expect(parseLifetime(bad)).toBeUndefined();
    }
    expect(formatLifetime(7_776_000_000)).toBe("90d");
    expect(formatLifetime(5_400_000)).toBe("90m");
    expect(formatLifetime(null)).toBe("forever");
    expect(shortest(5, null)).toBe(5);
    expect(shortest(5, 3)).toBe(3);
    expect(shortest(null, null)).toBeNull();
  });
});

describe("body limits", () => {
  const tooLong = (body: string, limits = DEFAULT_LIMITS) => {
    try {
      checkBody(body, limits);
      return undefined;
    } catch (e) {
      return (e as ApiError).code;
    }
  };

  test("a body may be as long as a Ticket's text, counted in NFC characters", () => {
    expect(BODY_CHARS).toBe(TEXT_MAX);
    expect(tooLong("a".repeat(BODY_CHARS))).toBeUndefined();
    expect(tooLong("a".repeat(BODY_CHARS + 1))).toBe("limits.body_too_long");
    expect(tooLong("e\u{301}".repeat(BODY_CHARS))).toBeUndefined();
    expect(tooLong("e\u{301}".repeat(BODY_CHARS + 1))).toBe("limits.body_too_long");
    expect(tooLong("😀".repeat(BODY_CHARS))).toBeUndefined();
  });

  test("the byte cap applies to the original text", () => {
    const wide = { ...DEFAULT_LIMITS, bodyChars: BODY_BYTES };
    expect(tooLong("😀".repeat(BODY_BYTES / 4), wide)).toBeUndefined();
    expect(tooLong("😀".repeat(BODY_BYTES / 4 + 1), wide)).toBe("limits.body_too_long");
  });
});
