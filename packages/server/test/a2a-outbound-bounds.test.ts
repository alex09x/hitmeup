/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Outbound A2A bounds against a scripted remote (hitmeup-server
// tests/a2a_outbound_bounds.rs): an agent whose owner left gets no answer;
// the notes for files left out count when the slot for the whole text is
// reserved; a poll must answer in the context its task was accepted in;
// artifact keys can't collide.

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { principalByName } from "@hitmeup/store/src/project/principals.ts";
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
  setup,
  task,
  until,
} from "./a2a-stub.ts";
import { agent, token } from "./agent.ts";
import { call, type Json, ok } from "./team.ts";

test("an agent whose owner left gets no answer", async () => {
  const [t, stub] = await setup();
  const g = gate();
  stub.push("SendMessage", { result: { task: task("T1", "C", "TASK_STATE_WORKING", []) } });
  const done = task("T1", "C", "TASK_STATE_COMPLETED", [["m1", "late work"]]);
  const held: Reply = { gated: g, reply: { result: done } };
  stub.push("GetTask", held);
  // bob's agent asks; bob leaves while its task runs.
  const tok = await token(t.srv, await agent(t, t.bob, "worker", 7));
  const m1 = String(((await t.sent(tok, { chat: "dm:@stub", body: "do it" })).message as Json).id);
  await until(t, 0, "accepted", () => entry(t, m1).state === "accepted");
  t.srv.clock.advance(3_000);
  const round = runOnce(t.srv.state);
  for (let i = 0; i < 200 && calls(stub, "GetTask").length === 0; i++) await pause(5);
  const bob = principalByName(getProjectDb(t.srv.state.projects, t.pid), "bob")?.id ?? "";
  await ok(call(t.srv, "DELETE", `/v1/projects/shop/members/${bob}`, t.alex));
  g.open(10);
  await round;
  await until(t, 1_000, "the entry ends", () => entry(t, m1).state !== "accepted");
  // Nothing came in that a rejoin could bring back.
  const c = new Database(projectPath(t.srv.state.projects, t.pid), { readonly: true });
  expect(
    c.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM messages WHERE body='late work'").get()
      ?.n,
  ).toBe(0);
  c.close();
});

test("notes for files left out count when the text slot is reserved", async () => {
  const [t, stub] = await setup({ bodyChars: 300, bodyBytes: 1_200, attachmentsPerMessage: 10 });
  const parts: Json[] = [{ text: "short" }];
  for (let i = 0; i < 30; i++)
    parts.push({ url: `${stub.base}/f/f-${String(i).padStart(2, "0")}.txt` });
  stub.push("SendMessage", { result: { message: { messageId: "a1", role: "ROLE_AGENT", parts } } });
  await ask(t, "many files");
  await until(t, 0, "the answer", async () => (await answers(t)).length > 0);
  const got = (await answers(t))[0]?.message as Json;
  const names = (got.attachments as Json[]).map((a) => a.name);
  expect([names.length, names[9]]).toEqual([10, "answer.md"]);
  // Only the kept are fetched.
  expect(stub.files.length).toBe(9);
});

test("a poll must answer in the accepted context", async () => {
  const [t, stub] = await setup();
  stub.push("SendMessage", { result: { task: task("T1", "C1", "TASK_STATE_WORKING", []) } });
  stub.push("GetTask", { result: task("T1", "C2", "TASK_STATE_COMPLETED", [["m2", "elsewhere"]]) });
  const m1 = await ask(t, "go");
  await until(t, 0, "accepted", () => entry(t, m1).state === "accepted");
  expect(entry(t, m1).remote_context_id).toBe("C1");
  await until(t, 3_000, "failed", () => entry(t, m1).state === "failed");
  await until(t, 0, "alex is told", async () => (await bodies(t)).length > 0);
  const got = await bodies(t);
  expect(got.length).toBe(1);
  expect(got[0]).toContain("another task");
});

test("artifact keys never collide", async () => {
  const [t, stub] = await setup();
  stub.push("SendMessage", {
    result: { task: task("a:b", "C", "TASK_STATE_COMPLETED", [], [["c", "first"]]) },
  });
  stub.push("SendMessage", {
    result: { task: task("a", "C", "TASK_STATE_COMPLETED", [], [["b:c", "second"]]) },
  });
  const m1 = await ask(t, "one");
  await until(t, 0, "first done", () => entry(t, m1).state === "completed");
  const m2 = await ask(t, "two");
  await until(t, 0, "second done", () => entry(t, m2).state === "completed");
  await until(t, 0, "both answers", async () => (await bodies(t)).length === 2);
  expect((await bodies(t)).sort()).toEqual(["first", "second"]);
});
