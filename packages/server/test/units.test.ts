/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The unit tests of hitmeup-server limiter.rs, cookies.rs and
// routes/work_web/version.rs.

import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { ApiError } from "@hitmeup/proto";
import { DEFAULT_CONFIG } from "../src/config.ts";
import {
  ceremonyCookie,
  cookieValue,
  csrfCookie,
  RECOVERY_TTL_MS,
  SESSION_TTL_MS,
  sessionCookie,
} from "../src/cookies.ts";
import { hit, newLimiter } from "../src/limiter.ts";
import { versionOf } from "../src/web-version.ts";

const refused = (f: () => void): ApiError => {
  try {
    f();
  } catch (e) {
    if (e instanceof ApiError) return e;
    throw e;
  }
  throw new Error("expected a refusal");
};

test("the limiter: per key and per window", () => {
  const l = newLimiter(2, 100, 1000);
  hit(l, "a", 0);
  hit(l, "a", 10);
  expect(refused(() => hit(l, "a", 20)).retryAfterS).toBe(1);
  hit(l, "b", 20);
  hit(l, "a", 1000);
});

test("the limiter: distinct keys are bounded by the global budget", () => {
  const l = newLimiter(5, 50, 1000);
  for (let i = 0; i < 10_000; i += 1) {
    try {
      hit(l, `user-${i}-${"x".repeat(500)}`, i % 1000);
    } catch {}
  }
  expect(l.keys.size).toBeLessThanOrEqual(50);
  expect(refused(() => hit(l, "fresh", 999)).code).toBe("rate_limit.auth");
  // The next window admits again and drops the old buckets.
  hit(l, "fresh", 2000);
  expect(l.keys.size).toBe(1);
});

test("cookies: parsing and attributes", () => {
  const h = "a=1; hmu_session=tok; b=2";
  expect(cookieValue(h, "hmu_session")).toBe("tok");
  expect(cookieValue(h, "hmu")).toBeNull();
  const dev = { ...DEFAULT_CONFIG, egress_allow: [] };
  expect(sessionCookie(dev, "t", SESSION_TTL_MS)).toBe(
    "hmu_session=t; Path=/; SameSite=Strict; Max-Age=604800; HttpOnly",
  );
  expect(sessionCookie(dev, "t", RECOVERY_TTL_MS)).toContain("Max-Age=900;");
  const prod = { ...dev, public_url: "https://hmu.lan" };
  const s = sessionCookie(prod, "t", SESSION_TTL_MS);
  expect(s.startsWith("__Host-hmu_session=t; Path=/;") && s.endsWith("; Secure")).toBe(true);
  expect(csrfCookie(prod, "c", SESSION_TTL_MS)).not.toContain("HttpOnly");
  expect(ceremonyCookie(prod, "n").startsWith("__Secure-hmu_ceremony=n; Path=/v1;")).toBe(true);
});

const hashed = (files: [string, string][]) =>
  files.map(([n, b]) => [n, new Uint8Array(createHash("sha256").update(b).digest())] as const);
const of = (files: [string, string][]) => versionOf(hashed(files), null);

test("the web version follows names and contents", () => {
  const one = of([
    ["a.mjs", "x"],
    ["index.html", "y"],
  ]);
  expect(
    of([
      ["a.mjs", "x"],
      ["index.html", "y"],
    ]),
  ).toBe(one);
  expect(
    of([
      ["a.mjs", "z"],
      ["index.html", "y"],
    ]),
  ).not.toBe(one);
  expect(
    of([
      ["b.mjs", "x"],
      ["index.html", "y"],
    ]),
  ).not.toBe(one);
  expect(
    of([
      ["a.mjs", "xi"],
      ["ndex.html", "y"],
    ]),
  ).not.toBe(one);
  expect(of([["a.mjs", "x"]])).not.toBe(one);
});

test("the shell served decides the web version", () => {
  const now = hashed([
    ["a.mjs", "x"],
    ["index.html", "new"],
  ]);
  const bytes = (s: string) => new TextEncoder().encode(s);
  // A shell read before its replacement keeps the version of its bytes.
  expect(versionOf(now, bytes("old"))).toBe(
    of([
      ["a.mjs", "x"],
      ["index.html", "old"],
    ]),
  );
  expect(versionOf(now, bytes("new"))).toBe(versionOf(now, null));
  // A shell the scan did not see yet still counts.
  expect(versionOf(now.slice(0, 1), bytes("new"))).toBe(versionOf(now, null));
});
