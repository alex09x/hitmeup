/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Recovering (crates/hitmeup-desktop-core/tests/recover_rules.rs): what
// follows a failed call (sign in again, stop, or wait the backoff or the
// server's longer wait), and a project whose grant ended leaving nothing
// behind in the live state.

import { expect, test } from "bun:test";
import { ClientError } from "@hitmeup/client";
import { afterError, reconnectDelay } from "../src/follow.ts";
import type { ChatKey } from "../src/live.ts";
import { Live } from "../src/live-load.ts";

const server = (code: string, retryable: boolean, after: number | null = null) =>
  ClientError.fromServer({
    code,
    message: "m",
    hint: null,
    retryable,
    refetch: false,
    retry_after_s: after,
    docs: null,
    status: 503,
  });

test("a failure means sign in, stop or a typed wait", () => {
  expect(afterError(server("auth.invalid", false), 0).kind).toBe("sign_in");
  expect(afterError(server("auth.required", false), 3).kind).toBe("sign_in");
  expect(afterError(ClientError.config("bad CA"), 0)).toEqual({ kind: "stop", why: "bad CA" });
  // The server asks for a minute: not tried again within the backoff.
  expect(afterError(server("server.busy", true, 60), 1)).toEqual({ kind: "retry", ms: 60_000 });
  // A shorter ask than the backoff: the backoff.
  expect(afterError(server("server.busy", true, 1), 5)).toEqual({
    kind: "retry",
    ms: reconnectDelay(5),
  });
  // At most an hour.
  expect(afterError(server("server.busy", true, 86_400), 0)).toEqual({
    kind: "retry",
    ms: 3_600_000,
  });
  // Unreachable: the backoff.
  expect(afterError(ClientError.transport("refused"), 2)).toEqual({
    kind: "retry",
    ms: reconnectDelay(2),
  });
});

const msg = (project: string, id: string) => ({
  id,
  seq: 1,
  project_id: project,
  chat: { kind: "group", id: "G", name: "ops" },
  from: { name: "bob" },
  body: "hi",
  deleted: null,
  created_at: "2026-11-17T12:00:01Z",
});
const page = (project: string, id: string) => ({ items: [msg(project, id)] });
const work = (project: string, id: string) => ({
  attention: "wake",
  state: "delivered",
  retired: null,
  message: msg(project, id),
});

const A: ChatKey = ["A", "group:G"];
const B: ChatKey = ["B", "group:G"];

test("a project whose grant ended leaves nothing", () => {
  const l = new Live();
  l.finishChat(l.beginChat(A), page("A", "a1"));
  l.finishChat(l.beginChat(B), page("B", "b1"));
  l.finishInbox(l.beginInbox(), [{ items: [work("A", "a1"), work("B", "b1")] }]);
  // A load of A on its way when the grant ends.
  const late = l.beginChat(A);
  l.retainProjects(["B"]);
  expect(l.chat(A)).toBeUndefined();
  expect(l.chat(B)).toBeDefined();
  expect(l.forYou().map((f) => f.project_id)).toEqual(["B"]);
  // A stale load.
  expect(l.finishChat(late, page("A", "a2"))).toBe(false);
  expect(l.chat(A)).toBeUndefined();
});

test("only the load that owns a chat settles it", () => {
  // An old refusal after a newer success changes nothing.
  const l = new Live();
  let old = l.beginChat(A);
  let fresh = l.beginChat(A);
  expect(l.settleChat(fresh, { page: page("A", "a1") })).toBe("loaded");
  expect(l.settleChat(old, { gone: true })).toBe("stale");
  // The fresh chat stays.
  expect(l.chat(A)).toBeDefined();
  // Reversed: a newer refusal wins over an older success.
  old = l.beginChat(A);
  fresh = l.beginChat(A);
  expect(l.settleChat(fresh, { gone: true })).toBe("gone");
  expect(l.settleChat(old, { page: page("A", "a2") })).toBe("stale");
  expect(l.chat(A)).toBeUndefined();
  // A transient refusal settles nothing: try again; an older load still
  // owns the chat, and its page is the chat.
  old = l.beginChat(A);
  fresh = l.beginChat(A);
  expect(l.settleChat(fresh, { gone: false })).toBe("retry");
  expect(l.settleChat(old, { page: page("A", "a3") })).toBe("loaded");
  expect(l.chat(A)).toBeDefined();
});

test("an ended project fences first loads and the inbox", () => {
  // A chat never loaded, and the whole inbox.
  const l = new Live();
  const first = l.beginChat(A);
  const inbox = l.beginInbox();
  l.retainProjects(["B"]);
  expect(l.finishChat(first, page("A", "a1"))).toBe(false);
  expect(l.chat(A)).toBeUndefined();
  expect(l.finishInbox(inbox, [{ items: [work("A", "a1"), work("B", "b1")] }])).toBe(true);
  expect(l.forYou().map((f) => f.project_id)).toEqual(["B"]);
  // A project joined later is followed again.
  l.retainProjects(["A", "B"]);
  expect(l.finishChat(l.beginChat(A), page("A", "a1"))).toBe(true);
});

test("an inbox cut at its budget says more is waiting", () => {
  const l = new Live();
  expect(l.finishInbox(l.beginInbox(), [{ items: [work("B", "b1")] }], true)).toBe(true);
  expect(l.forYouMore).toBe(true);
  l.newEpoch();
  expect(l.forYouMore).toBe(false);
});
