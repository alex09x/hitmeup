/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A Run's activity entries and the delegation envelope, as the Rust tests
// check them (activity.rs, and the rules of delegation.rs).

import { describe, expect, test } from "bun:test";
import { activity, delegation } from "../src/index.ts";

const { DROPPED, Entry, OUTPUT_MAX, TITLE_MAX, output, title } = activity;

describe("activity", () => {
  test("titles are one short line and entries are bounded", () => {
    expect(title("cargo  test\n  -p hmu")).toBe("cargo test -p hmu");
    expect([...title("x".repeat(200))]).toHaveLength(TITLE_MAX);
    const e = { n: 3, at: 1, kind: "edit", title: "src/main.rs", state: "done" };
    const ok = (v: unknown) => Entry.safeParse(v).success;
    expect(ok(e)).toBe(true);
    expect(ok({ ...e, title: "a\nb" })).toBe(false);
    expect(ok({ ...e, n: activity.MAX_ENTRIES })).toBe(false);
    expect(ok({ ...e, at: 0 })).toBe(false);
    expect(ok({ ...e, output: "ok\nall good" })).toBe(true);
    expect(ok({ ...e, output: "token=abc123" })).toBe(false);
  });

  test("output keeps its masked end by whole lines", () => {
    expect(output("a\r\nb\x1b[0m c\n")).toBe("a\nb[0m c");
    expect(output("Authorization: Bearer abc123")).toBe("Authorization: Bearer ***");
    const long = Array.from({ length: 2000 }, (_, i) => `line ${i}\n`).join("");
    const tail = output(long);
    expect([...tail].length).toBeLessThanOrEqual(OUTPUT_MAX);
    expect(tail.startsWith(`${DROPPED}\nline `)).toBe(true);
    expect(tail.endsWith("line 1999")).toBe(true);
    expect(output(tail)).toBe(tail);
    const end = output("x".repeat(OUTPUT_MAX * 2));
    expect(end.startsWith(DROPPED) && [...end].length <= OUTPUT_MAX).toBe(true);
    expect(output(end)).toBe(end);
  });
});

describe("delegation", () => {
  const sha = "a".repeat(40);
  const id = "01M8GAY999604H1GZEX6CAFYDM";
  const ref = (g: number) => `${delegation.refPrefix(id, g)}${"b".repeat(26)}`;
  const envelope = (event: unknown, generation = 2) => ({
    from: "a",
    to: "b",
    link: "l",
    op: 1,
    id,
    generation,
    ticket_id: "t",
    ticket_rev: 1,
    mapping: "main",
    expected_base: sha,
    event,
  });
  const ok = (v: unknown) => delegation.Envelope.safeParse(v).success;
  const brief = { title: "Fix", text: "", criteria: [{ id: "c1", text: "works" }] };

  test("an offer needs a bounded brief and evidence from the generation before", () => {
    expect(ok(envelope({ kind: "offer", brief }))).toBe(true);
    const parsed = delegation.Envelope.parse(envelope({ kind: "offer", brief }));
    expect(parsed.event).toMatchObject({
      mapping_rev: 0,
      brief: { feedback: null, previous: null },
    });
    expect(
      ok(envelope({ kind: "offer", brief: { ...brief, criteria: [{ id: "c2", text: "x" }] } })),
    ).toBe(false);
    expect(ok(envelope({ kind: "offer", brief: { ...brief, title: " " } }))).toBe(false);
    const previous = { head: sha, ref: ref(1) };
    expect(ok(envelope({ kind: "offer", brief: { ...brief, previous } }))).toBe(true);
    expect(ok(envelope({ kind: "offer", brief: { ...brief, previous } }, 1))).toBe(false);
    expect(
      ok(envelope({ kind: "offer", brief: { ...brief, previous: { head: sha, ref: ref(2) } } })),
    ).toBe(false);
  });

  test("a result lies in this generation's ref namespace", () => {
    expect(ok(envelope({ kind: "result", artifact: { head: sha, ref: ref(2) } }))).toBe(true);
    expect(ok(envelope({ kind: "result", artifact: { head: sha, ref: ref(1) } }))).toBe(false);
    expect(ok(envelope({ kind: "result", artifact: { head: "A".repeat(40), ref: ref(2) } }))).toBe(
      false,
    );
    expect(ok(envelope({ kind: "result", artifact: { head: sha, ref: `${ref(2)}x` } }))).toBe(
      false,
    );
  });

  test("reasons, statuses, bounds and unknown fields", () => {
    expect(ok(envelope({ kind: "refused", reason: "no" }))).toBe(true);
    expect(ok(envelope({ kind: "refused", reason: "x".repeat(501) }))).toBe(false);
    expect(ok(envelope({ kind: "status", state: "building" }))).toBe(true);
    expect(ok(envelope({ kind: "status", state: "building", reason: " " }))).toBe(false);
    expect(ok(envelope({ kind: "status", state: "paused" }))).toBe(false);
    expect(ok(envelope({ kind: "cancel" }))).toBe(true);
    expect(ok(envelope({ kind: "cancel", extra: 1 }))).toBe(false);
    expect(ok({ ...envelope({ kind: "cancel" }), op: 0 })).toBe(false);
    expect(ok({ ...envelope({ kind: "cancel" }), mapping: "Main" })).toBe(false);
    expect(ok({ ...envelope({ kind: "cancel" }), extra: 1 })).toBe(false);
  });
});
