/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Project Rules: limits, KYB key checks, revisions and the handoff block.

import { describe, expect, test } from "bun:test";
import {
  HandoffRules,
  kybKey,
  ReadRulesRequest,
  RULES_KEY_ERROR,
  RULES_KEYS_ERROR,
  RULES_KEYS_MAX,
  RULES_TEXT_ERROR,
  RULES_TEXT_MAX,
  Rules,
  RulesRevision,
  SaveRulesRequest,
} from "../src/index.ts";

const messages = (r: { error?: { issues: { message: string }[] } }) =>
  r.error?.issues.map((i) => i.message) ?? [];

describe("rules text", () => {
  test("the limit itself is accepted, one more is refused with its text", () => {
    expect(SaveRulesRequest.safeParse({ base: 0, text: "a".repeat(RULES_TEXT_MAX) }).success).toBe(
      true,
    );
    const r = SaveRulesRequest.safeParse({ base: 0, text: "a".repeat(RULES_TEXT_MAX + 1) });
    expect(r.success).toBe(false);
    expect(messages(r)).toContain(RULES_TEXT_ERROR);
  });
  test("characters are counted, not UTF-16 units", () => {
    expect(Rules.safeParse({ text: "😀".repeat(RULES_TEXT_MAX) }).success).toBe(true);
  });
  test("no rules is an empty text and no keys", () => {
    expect(Rules.parse({})).toEqual({ text: "", keys: [] });
  });
});

describe("KYB keys", () => {
  test("simple slugs are keys", () => {
    for (const k of ["prod-code-release-runbook", "a", "lesson-2026", "9x"]) {
      expect(kybKey(k)).toBe(true);
    }
  });
  test("malformed keys are refused with a clear text", () => {
    const bad = [
      "",
      "Upper",
      "has space",
      "-lead",
      "trail-",
      "a--b",
      "a/b",
      "ключ",
      "a".repeat(129),
    ];
    for (const k of bad) {
      expect(kybKey(k)).toBe(false);
      const r = Rules.safeParse({ keys: [k] });
      expect(r.success).toBe(false);
      expect(messages(r)).toContain(RULES_KEY_ERROR);
    }
  });
  test("too many keys are refused", () => {
    const ok = Array.from({ length: RULES_KEYS_MAX }, (_, i) => `key-${i}`);
    expect(Rules.safeParse({ keys: ok }).success).toBe(true);
    const r = Rules.safeParse({ keys: [...ok, "one-more"] });
    expect(r.success).toBe(false);
    expect(messages(r)).toContain(RULES_KEYS_ERROR);
  });
  test("a key named twice is refused", () => {
    expect(Rules.safeParse({ keys: ["a", "a"] }).success).toBe(false);
  });
});

describe("requests and revisions", () => {
  test("the save request needs a base and refuses unknown fields", () => {
    expect(SaveRulesRequest.safeParse({ text: "x" }).success).toBe(false);
    expect(SaveRulesRequest.safeParse({ base: -1, text: "x" }).success).toBe(false);
    expect(SaveRulesRequest.safeParse({ base: 1, text: "x", extra: 1 }).success).toBe(false);
    expect(SaveRulesRequest.parse({ base: 1, text: "x" }).keys).toEqual([]);
  });
  test("the read request defaults to the current rules", () => {
    expect(ReadRulesRequest.parse({})).toEqual({ history: false });
  });
  test("a revision has a number, an author, a time, a text and keys", () => {
    const rev = {
      revision: 2,
      author: "alex",
      at: "2026-12-08T10:00:00Z",
      text: "Build with bun.",
      keys: ["prod-code-release-runbook"],
    };
    const parsed: RulesRevision = RulesRevision.parse(rev);
    expect(parsed).toEqual(rev);
    expect(RulesRevision.safeParse({ ...rev, revision: 0 }).success).toBe(false);
    expect(RulesRevision.safeParse({ ...rev, at: "yesterday" }).success).toBe(false);
    expect(RulesRevision.safeParse({ ...rev, author: "a\nb" }).success).toBe(false);
  });
});

describe("the handoff rules block", () => {
  const base = { revision: 3, text: "Release by the runbook.", keys: ["runbook", "deploy"] };
  test("a found entry parses", () => {
    const r = HandoffRules.parse({
      ...base,
      entries: [{ key: "runbook", status: "found", text: "Step 1" }],
    });
    expect(r.entries[0]).toEqual({ key: "runbook", status: "found", text: "Step 1" });
  });
  test("a missing entry parses with its reason", () => {
    const r = HandoffRules.parse({
      ...base,
      entries: [{ key: "deploy", status: "missing", reason: "kyb: entry not found" }],
    });
    expect(r.entries[0]).toEqual({
      key: "deploy",
      status: "missing",
      reason: "kyb: entry not found",
    });
  });
  test("found and missing together, and no entries yet", () => {
    expect(
      HandoffRules.safeParse({
        ...base,
        entries: [
          { key: "runbook", status: "found", text: "Step 1" },
          { key: "deploy", status: "missing", reason: "timed out" },
        ],
      }).success,
    ).toBe(true);
    expect(HandoffRules.parse(base).entries).toEqual([]);
  });
  test("a missing entry without a reason, a stray field or a stray key is refused", () => {
    const entries = (e: object) => HandoffRules.safeParse({ ...base, entries: [e] }).success;
    expect(entries({ key: "deploy", status: "missing" })).toBe(false);
    expect(entries({ key: "deploy", status: "missing", reason: " " })).toBe(false);
    expect(entries({ key: "runbook", status: "found", text: "x", reason: "y" })).toBe(false);
    expect(entries({ key: "other", status: "found", text: "x" })).toBe(false);
  });
});
