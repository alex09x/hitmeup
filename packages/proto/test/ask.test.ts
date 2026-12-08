/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The wire operations and API shapes of a cross-project ask.

import { describe, expect, test } from "bun:test";
import { ask, BODY_CHARS, TEXT_MAX, TITLE_MAX, ulid } from "../src/index.ts";

const askId = ulid();
const sha = "a".repeat(40);
const ticket = { name: "site#2", title: "Fix the footer" };
const author = { name: "Ann", project: "alpha" };

const envelope = (event: unknown) => ({
  from: "a",
  to: "b",
  link: "l",
  op: 1,
  ask: askId,
  event,
});
const accepts = (schema: { safeParse(v: unknown): { success: boolean } }, v: unknown) =>
  schema.safeParse(v).success;
const errorOf = (
  schema: { safeParse(v: unknown): { error?: { issues: { message: string }[] } } },
  v: unknown,
) => schema.safeParse(v).error?.issues[0]?.message;

const events: Record<string, unknown> = {
  offer: {
    kind: "offer",
    title: "Add a page",
    text: "",
    ticket,
    asked_by: "Ann",
    project_name: "alpha",
  },
  message: { kind: "message", message: ulid(), author, body: "hello" },
  state: { kind: "state", state: "building" },
  done: { kind: "done", commits: [{ title: "Add a page", sha }] },
  cancelled: { kind: "cancelled", note: "no longer needed" },
  withdrawn: { kind: "withdrawn" },
  answered: { kind: "answered", text: "No work needed: use the v2 route." },
  withdraw: { kind: "withdraw" },
};

describe("the answered outcome", () => {
  test("an answer needs words and keeps the message limits", () => {
    expect(accepts(ask.Envelope, envelope({ kind: "answered", text: "  " }))).toBe(false);
    expect(accepts(ask.Envelope, envelope({ kind: "answered" }))).toBe(false);
    expect(
      accepts(ask.Envelope, envelope({ kind: "answered", text: "x".repeat(BODY_CHARS + 1) })),
    ).toBe(false);
    const e = ask.Envelope.parse(envelope({ kind: "answered", text: " ok " })).event;
    expect(e.kind === "answered" && e.text).toBe("ok");
  });

  test("the outcome and the view carry it; a view without an answer still parses", () => {
    expect(ask.Outcome.parse("answered")).toBe("answered");
    const view = {
      id: askId,
      project: "beta",
      open: false,
      outcome: "answered",
      answer: "Use v2.",
    };
    expect(ask.AskView.parse(view).answer).toBe("Use v2.");
    expect(ask.AskView.parse({ ...view, answer: undefined }).answer).toBe(null);
  });

  test("a peer that does not know the kind refuses the envelope as a whole", () => {
    expect(accepts(ask.Envelope, envelope({ kind: "answered-later", text: "x" }))).toBe(false);
  });
});

describe("ask wire operations", () => {
  for (const [kind, event] of Object.entries(events)) {
    test(`a ${kind} operation is accepted`, () => {
      const parsed = ask.Envelope.parse(envelope(event));
      expect(String(parsed.event.kind)).toBe(kind);
    });
  }

  test("defaults: a message has no position yet, a cancel no note", () => {
    const m = ask.Envelope.parse(envelope(events.message)).event;
    expect(m.kind === "message" && m.pos).toBe(null);
    const c = ask.Envelope.parse(envelope({ kind: "cancelled" })).event;
    expect(c.kind === "cancelled" && c.note).toBe(null);
  });

  test("malformed envelopes and events are refused", () => {
    expect(accepts(ask.Envelope, envelope({ kind: "unknown" }))).toBe(false);
    expect(accepts(ask.Envelope, { ...envelope(events.withdraw), op: 0 })).toBe(false);
    expect(accepts(ask.Envelope, { ...envelope(events.withdraw), ask: "nope" })).toBe(false);
    expect(accepts(ask.Envelope, { ...envelope(events.withdraw), extra: 1 })).toBe(false);
    expect(accepts(ask.Envelope, envelope({ kind: "state", state: "paused" }))).toBe(false);
    expect(
      accepts(ask.Envelope, envelope({ kind: "done", commits: [{ title: "x", sha: "abc" }] })),
    ).toBe(false);
    expect(accepts(ask.Envelope, envelope({ ...(events.message as object), pos: 0 }))).toBe(false);
    expect(
      accepts(ask.Envelope, envelope({ ...(events.offer as object), secret: "A's data" })),
    ).toBe(false);
  });

  test("titles, texts and messages use the Ticket limits and error texts", () => {
    const offer = events.offer as object;
    const withTitle = (t: string) => envelope({ ...offer, title: t });
    expect(accepts(ask.Envelope, withTitle("😀".repeat(TITLE_MAX)))).toBe(true);
    expect(errorOf(ask.Envelope, withTitle("x".repeat(TITLE_MAX + 1)))).toBe(
      `\`title\` is longer than ${TITLE_MAX} characters.`,
    );
    expect(errorOf(ask.Envelope, withTitle("   "))).toBe("`title` is empty.");
    const withText = (t: string) => envelope({ ...offer, text: t });
    expect(accepts(ask.Envelope, withText("x".repeat(TEXT_MAX)))).toBe(true);
    expect(errorOf(ask.Envelope, withText("x".repeat(TEXT_MAX + 1)))).toBe(
      `\`text\` is longer than ${TEXT_MAX} characters.`,
    );
    expect(accepts(ask.Envelope, withText("a\0b"))).toBe(false);
    const msg = (b: string) => envelope({ ...(events.message as object), body: b });
    expect(accepts(ask.Envelope, msg("x".repeat(BODY_CHARS)))).toBe(true);
    expect(errorOf(ask.Envelope, msg("x".repeat(BODY_CHARS + 1)))).toBe(
      `Body has ${BODY_CHARS + 1} characters; the limit is ${BODY_CHARS}.`,
    );
    // Counted in NFC characters: decomposed text of BODY_CHARS letters fits.
    expect(accepts(ask.Envelope, msg("e\u{301}".repeat(BODY_CHARS)))).toBe(true);
    expect(accepts(ask.Envelope, msg("e\u{301}".repeat(BODY_CHARS + 1)))).toBe(false);
    // The original UTF-8 bytes are limited too: "a" + two marks is 5 bytes and
    // one NFC character, so BODY_CHARS of them fit the characters, not the bytes.
    const bytes = "a\u{323}\u{302}".repeat(BODY_CHARS);
    expect(errorOf(ask.Envelope, msg(bytes))).toMatch(/^Body is \d+ bytes; the limit is \d+\.$/);
    expect(errorOf(ask.Envelope, msg(""))).toBe("`body` is empty.");
  });
});

describe("ask acknowledgements", () => {
  const ack = { project: "b", link: "l", op: 1, ask: askId, outcome: "applied" };
  test("an acknowledgement carries the position or the Request", () => {
    expect(accepts(ask.Ack, ack)).toBe(true);
    expect(accepts(ask.Ack, { ...ack, pos: 3 })).toBe(true);
    expect(accepts(ask.Ack, { ...ack, request: { id: "r1", code: "site" } })).toBe(true);
    expect(accepts(ask.Ack, { ...ack, outcome: "late" })).toBe(true);
  });
  test("a refusal needs a reason; unknown outcomes and positions are refused", () => {
    expect(errorOf(ask.Ack, { ...ack, outcome: "refused" })).toBe("A refusal needs a reason.");
    expect(accepts(ask.Ack, { ...ack, outcome: "refused", reason: "No such link." })).toBe(true);
    expect(accepts(ask.Ack, { ...ack, outcome: "maybe" })).toBe(false);
    expect(accepts(ask.Ack, { ...ack, pos: -1 })).toBe(false);
    expect(accepts(ask.Ack, { ...ack, op: 0 })).toBe(false);
  });
});

describe("ask API bodies and views", () => {
  test("send: project, title and text, with an optional idempotency key", () => {
    const sent = ask.SendBody.parse({ project: " beta ", title: " Add a page " });
    expect(sent).toEqual({
      project: "beta",
      title: "Add a page",
      text: "",
      idempotency_key: null,
      previous: null,
    });
    expect(accepts(ask.SendBody, { project: "beta", title: "t", idempotency_key: "k-1" })).toBe(
      true,
    );
    expect(accepts(ask.SendBody, { project: "beta", title: "t", idempotency_key: "" })).toBe(false);
    expect(
      accepts(ask.SendBody, {
        project: "beta",
        title: "t",
        idempotency_key: "k".repeat(ask.KEY_MAX + 1),
      }),
    ).toBe(false);
    expect(accepts(ask.SendBody, { title: "t" })).toBe(false);
    expect(errorOf(ask.SendBody, { project: "beta", title: "" })).toBe("`title` is empty.");
    expect(errorOf(ask.SendBody, { project: "beta", title: "x".repeat(TITLE_MAX + 1) })).toBe(
      `\`title\` is longer than ${TITLE_MAX} characters.`,
    );
    expect(
      errorOf(ask.SendBody, { project: "beta", title: "t", text: "x".repeat(TEXT_MAX + 1) }),
    ).toBe(`\`text\` is longer than ${TEXT_MAX} characters.`);
  });

  test("withdraw takes no fields; a post takes one bounded body", () => {
    expect(accepts(ask.WithdrawBody, {})).toBe(true);
    expect(accepts(ask.WithdrawBody, { why: "x" })).toBe(false);
    expect(ask.PostBody.parse({ body: " hi " })).toEqual({ body: "hi", message: null });
    expect(accepts(ask.PostBody, { body: "hi", message: ulid() })).toBe(true);
    expect(accepts(ask.PostBody, { body: "hi", message: "x" })).toBe(false);
    expect(accepts(ask.PostBody, { body: "x".repeat(BODY_CHARS + 1) })).toBe(false);
    expect(accepts(ask.PostBody, { body: "  " })).toBe(false);
  });

  test("thread and ask/origin views", () => {
    const m = { message: ulid(), author, body: "hello", at: 5 };
    expect(accepts(ask.ThreadView, { ask: askId, messages: [m, { ...m, pos: 2 }] })).toBe(true);
    expect(accepts(ask.ThreadView, { ask: askId, messages: [{ ...m, at: -1 }] })).toBe(false);
    const view = { id: askId, project: "beta", open: true };
    const parsed = ask.AskView.parse({ ...view, waits_for: "beta/site", state: "shaping" });
    expect(parsed.outcome).toBe(null);
    expect(parsed.commits).toEqual([]);
    expect(accepts(ask.AskView, { ...view, state: "paused" })).toBe(false);
    expect(accepts(ask.AskView, { ...view, outcome: "link_revoked", open: false })).toBe(true);
    const origin = { ask: askId, project: "alpha", ticket, asked_by: "Ann" };
    expect(ask.OriginView.parse(origin).answer_lost).toBe(false);
    expect(accepts(ask.OriginView, { ...origin, members: ["x"] })).toBe(false);
  });
});

describe("the ask a Run ends with", () => {
  test("is the shape of a person's ask without the key, under the same limits", () => {
    const run = ask.RunAsk.parse({ project: " beta ", title: " Add a page ", text: " Please. " });
    expect(run).toEqual({ project: "beta", title: "Add a page", text: "Please.", previous: null });
    expect(ask.RunAsk.parse({ project: "beta", title: "t" }).text).toBe("");
    // A project and a title are needed; no other field is taken.
    expect(accepts(ask.RunAsk, { title: "t" })).toBe(false);
    expect(accepts(ask.RunAsk, { project: "beta", title: " " })).toBe(false);
    expect(accepts(ask.RunAsk, { project: "beta", title: "t", idempotency_key: "k" })).toBe(false);
    // The limits and the error texts are those of the send body.
    const long = { project: "beta", title: "x".repeat(TITLE_MAX + 1) };
    expect(errorOf(ask.RunAsk, long)).toEqual(String(errorOf(ask.SendBody, long)));
    const big = { project: "beta", title: "t", text: "x".repeat(TEXT_MAX + 1) };
    expect(errorOf(ask.RunAsk, big)).toEqual(String(errorOf(ask.SendBody, big)));
  });
});

describe("an objection refers to the previous ask", () => {
  const offer = events.offer as Record<string, unknown>;

  test("the offer carries it as an id; without one the key is absent, so old peers still parse", () => {
    const ref = ulid();
    const made = ask.Envelope.parse(envelope({ ...offer, previous: ref }));
    expect(made.event).toMatchObject({ kind: "offer", previous: ref });
    const plain = ask.Envelope.parse(envelope(offer));
    expect(Object.keys(plain.event)).not.toContain("previous");
    expect(accepts(ask.Envelope, envelope({ ...offer, previous: "nope" }))).toBe(false);
    expect(accepts(ask.Envelope, envelope({ ...offer, previous: null }))).toBe(false);
  });

  test("the send body and the Run's ask take it, null when absent", () => {
    const ref = ulid();
    expect(ask.SendBody.parse({ project: "b", title: "t", previous: ref }).previous).toBe(ref);
    expect(ask.SendBody.parse({ project: "b", title: "t" }).previous).toBeNull();
    expect(ask.RunAsk.parse({ project: "b", title: "t", previous: ref }).previous).toBe(ref);
    expect(ask.RunAsk.parse({ project: "b", title: "t" }).previous).toBeNull();
    expect(accepts(ask.SendBody, { project: "b", title: "t", previous: "x" })).toBe(false);
    expect(errorOf(ask.RunAsk, { project: "b", title: "t", previous: "x" })).toBe(
      "Give a valid id.",
    );
  });

  test("the chain has a limit", () => {
    expect(ask.CHAIN_MAX).toBeGreaterThan(1);
  });
});
