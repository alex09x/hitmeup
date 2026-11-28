/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Outbound A2A rules against a scripted remote (hitmeup-server
// tests/a2a_outbound_rules.rs): a retry asks exactly what the first try
// asked (frozen before the first send, even after another message set the
// DM's context); a revoke fences an answer still in flight; a notice reaches
// a full inbox (passive); an answer for another task or another call is
// never delivered; the remote's Retry-After is honored in both forms.

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { a2aRemoteContext } from "@hitmeup/store/src/project/a2a-outbox-state.ts";
import { runOnce } from "../src/a2a/outbound.ts";
import { getProjectDb, projectPath } from "../src/projects.ts";
import {
  answers,
  ask,
  bodies,
  calls,
  entry,
  gate,
  pause,
  type Reply,
  revoke,
  setup,
  task,
  until,
} from "./a2a-stub.ts";
import type { Json } from "./team.ts";

test("a retry asks exactly what the first try asked", async () => {
  const [t, stub] = await setup();
  // M1's answer is lost; M2 opens a context; then M1 is accepted.
  stub.push("SendMessage", { status: 503, retryAfter: "1" });
  stub.push("SendMessage", { result: { task: task("T2", "C", "TASK_STATE_WORKING", []) } });
  stub.push("SendMessage", { result: { task: task("T1", "C1", "TASK_STATE_COMPLETED", []) } });
  stub.push("GetTask", { result: task("T2", "C", "TASK_STATE_WORKING", []) });
  const m1 = await ask(t, "first");
  await until(t, 0, "M1 tried once", () => calls(stub, "SendMessage").length === 1);
  await ask(t, "second");
  await until(t, 0, "M2 accepted", () => calls(stub, "SendMessage").length === 2);
  const db = getProjectDb(t.srv.state.projects, t.pid);
  expect(a2aRemoteContext(db, entry(t, m1).thread_id)).toBe("C");
  await until(t, 2_000, "M1 tried again", () => calls(stub, "SendMessage").length >= 3);
  const sent = calls(stub, "SendMessage");
  // The same request.
  expect(sent[2]).toEqual(sent[0] as Json);
  expect("contextId" in ((sent[2] as Json).message as Json)).toBe(false);
  await until(t, 0, "M1 completed", () => entry(t, m1).state === "completed");
});

test("a revoke fences an answer in flight", async () => {
  const [t, stub] = await setup();
  const g = gate();
  stub.push("SendMessage", { result: { task: task("T1", "C", "TASK_STATE_WORKING", []) } });
  const late = task("T1", "C", "TASK_STATE_COMPLETED", [["m1", "secret answer"]]);
  const held: Reply = { gated: g, reply: { result: late } };
  stub.push("GetTask", held);
  const m1 = await ask(t, "go");
  await until(t, 0, "accepted", () => entry(t, m1).state === "accepted");
  // The poll is in flight: a round waits at the gate.
  t.srv.clock.advance(3_000);
  const round = runOnce(t.srv.state);
  for (let i = 0; i < 200 && calls(stub, "GetTask").length === 0; i++) await pause(5);
  await revoke(t);
  g.open(10);
  await round;
  await until(t, 1_000, "alex is told", async () => (await answers(t)).length > 0);
  // The answer in flight never came in.
  expect(await bodies(t)).toEqual(["A2A: the request failed: the remote agent was revoked"]);
  expect(entry(t, m1).notice).toBeNull();
});

test("a notice reaches a full inbox without waking", async () => {
  const [t, stub] = await setup({ inboxWake: 1, inboxUrgentReserve: 0 });
  stub.push("SendMessage", { error: -32602 });
  // alex's one wake slot is taken.
  await t.sent(t.bob, { chat: "dm:@alex", body: "busy?" });
  const m1 = await ask(t, "go");
  await until(t, 0, "alex is told", async () => (await answers(t)).length > 0);
  const n = (await answers(t))[0] as Json;
  expect([n.attention, (n.message as Json).kind]).toEqual(["passive", "event"]);
  expect(entry(t, m1).state).toBe("failed");
});

test("an answer for another task or call is never delivered", async () => {
  const [t, stub] = await setup();
  // Another call's id first (retried), then the task; its poll answers for another task.
  const other = task("T9", "C", "TASK_STATE_COMPLETED", [["x", "not yours"]]);
  stub.push("SendMessage", {
    raw: { jsonrpc: "2.0", id: "someone-else", result: { task: other } },
  });
  stub.push("SendMessage", { result: { task: task("T1", "C", "TASK_STATE_WORKING", []) } });
  stub.push("GetTask", { result: task("T2", "C", "TASK_STATE_COMPLETED", [["y", "foreign"]]) });
  const m1 = await ask(t, "go");
  await until(t, 0, "tried once", () => calls(stub, "SendMessage").length === 1);
  const e = entry(t, m1);
  // Another call's answer is retried.
  expect([e.state, e.attempts]).toEqual(["queued", 1]);
  await until(t, 3_000, "failed", () => entry(t, m1).state === "failed");
  await until(t, 0, "alex is told", async () => (await answers(t)).length > 0);
  const got = await bodies(t);
  expect(got.length).toBe(1);
  expect(got[0]).toContain("another task");
});

test("Retry-After is honored as seconds and as a date", async () => {
  const [t, stub] = await setup();
  const next = (id: string) => {
    const c = new Database(projectPath(t.srv.state.projects, t.pid), { readonly: true });
    const r = c
      .query<{ n: number }, [string]>(
        "SELECT next_attempt_at AS n FROM a2a_outbox WHERE message_id=?1",
      )
      .get(id);
    c.close();
    return r?.n ?? 0;
  };
  // An IMF-fixdate (`Sat, 28 Nov 2026 12:00:00 GMT`).
  stub.push("SendMessage", {
    status: 503,
    retryAfter: new Date(t.srv.clock.nowMs() + 120_000).toUTCString(),
  });
  let now = t.srv.clock.nowMs();
  const m1 = await ask(t, "date");
  await until(t, 0, "tried", () => entry(t, m1).attempts === 1);
  let wait = next(m1) - now;
  expect(wait >= 118_000 && wait <= 121_000).toBe(true);
  stub.replies.clear();
  stub.push("SendMessage", { status: 429, retryAfter: "30" });
  now = t.srv.clock.nowMs();
  const m2 = await ask(t, "seconds");
  await until(t, 0, "tried", () => entry(t, m2).attempts === 1);
  wait = next(m2) - now;
  expect(wait >= 29_000 && wait <= 31_000).toBe(true);
});
