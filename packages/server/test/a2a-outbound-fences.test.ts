/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Outbound A2A fences against a scripted remote (hitmeup-server
// tests/a2a_outbound_fences.rs): a frozen request keeps no payload once its
// message is deleted or expired; a retry never sends a file no longer
// attached (its bytes still kept for another message); a revoke during
// preparation sends nothing, and during an answer's file fetches (or its
// wait for buffer room) stops them; an answer's files are stored one by one,
// each before the next is fetched.

import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { a2aRemote } from "@hitmeup/store/src/project/a2a-remotes.ts";
import { readyBlob } from "@hitmeup/store/src/project/blobs.ts";
import { runOnce, send } from "../src/a2a/outbound.ts";
import { tryHold } from "../src/a2a/parts.ts";
import { getProjectDb } from "../src/projects.ts";
import { run as retention } from "../src/routes/retention.ts";
import {
  answers,
  ask,
  bodies,
  calls,
  entry,
  type Gate,
  gate,
  pause,
  revoke,
  type Script,
  setup,
  until,
} from "./a2a-stub.ts";
import { call, type Json, ok, type Team } from "./team.ts";

const DAY = 86_400_000;
const sha = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex");
const db = (t: Team) => getProjectDb(t.srv.state.projects, t.pid);

/** The stub's first SendMessage answer: 503, try again in an hour. */
const later = (s: Script) => s.push("SendMessage", { status: 503, retryAfter: "3600" });

async function upload(t: Team, bytes: Uint8Array): Promise<string> {
  const id = sha(bytes);
  const r = await t.srv.send(`/v1/projects/shop/blobs/${id}`, {
    method: "PUT",
    headers: {
      "Hmu-Version": "1",
      authorization: `Bearer ${t.alex}`,
      "content-length": String(bytes.length),
    },
    body: new Uint8Array(bytes),
  });
  expect(r.ok).toBe(true);
  return id;
}

/** A worker round started (not awaited), and a wait until `cond`; the round, in an object (an async function returning a promise would wait for it). */
async function roundUntil(t: Team, cond: () => boolean): Promise<{ round: Promise<void> }> {
  const round = runOnce(t.srv.state);
  for (let i = 0; i < 400 && !cond(); i++) await pause(5);
  expect(cond()).toBe(true);
  return { round };
}

test("a deleted request keeps no payload and is not sent", async () => {
  const [t, stub] = await setup();
  later(stub);
  const m1 = await ask(t, "the secret plan");
  await until(t, 0, "tried once", () => entry(t, m1).attempts === 1);
  expect(entry(t, m1).request).toContain("the secret plan");
  await ok(call(t.srv, "DELETE", `/v1/projects/shop/messages/${m1}`, t.alex));
  const r = String(entry(t, m1).request);
  expect([r.includes("secret"), r.includes('"erased":true')]).toEqual([false, true]);
  t.srv.clock.advance(3_600_001);
  await until(t, 0, "failed", () => entry(t, m1).state === "failed");
  // Never sent again.
  expect(calls(stub, "SendMessage").length).toBe(1);
});

test("an expired request keeps no payload after the cleanup", async () => {
  const [t, stub] = await setup();
  later(stub);
  const v = await t.sent(t.alex, { chat: "dm:@stub", body: "short lived plan", ttl: "1h" });
  const m1 = String((v.message as Json).id);
  await until(t, 0, "tried once", () => entry(t, m1).attempts === 1);
  t.srv.clock.advance(3_600_001);
  retention(t.srv.db, t.srv.state.projects, t.srv.state.hub, t.srv.clock.nowMs());
  const r = String(entry(t, m1).request);
  expect([r.includes("short lived"), r.includes('"erased":true')]).toEqual([false, true]);
  await until(t, 0, "failed", () => entry(t, m1).state === "failed");
  expect(calls(stub, "SendMessage").length).toBe(1);
});

test("a retry never sends a file no longer attached", async () => {
  const [t, stub] = await setup();
  later(stub);
  const id = await upload(t, new TextEncoder().encode("the plans"));
  const file = [{ name: "p.txt", sha256: id }];
  // The same bytes stay kept for another message.
  await t.sent(t.alex, { chat: "dm:@bob", body: "copy", attachments: file });
  const v = await t.sent(t.alex, { chat: "dm:@stub", body: "see the file", attachments: file });
  const m1 = String((v.message as Json).id);
  await until(t, 0, "tried once", () => entry(t, m1).attempts === 1);
  // The DM keeps its files a day; a day and an hour later, the retry.
  const dm = ((v.message as Json).chat as Json).id;
  await ok(
    call(t.srv, "PUT", `/v1/projects/shop/chats/${dm}/retention`, t.alex, { attachments: "1d" }),
  );
  t.srv.clock.advance(DAY + 3_600_001);
  await until(t, 0, "failed", () => entry(t, m1).state === "failed");
  // The expired file never left; its bytes are still kept.
  expect(calls(stub, "SendMessage").length).toBe(1);
  expect(readyBlob(db(t), id)).not.toBeNull();
  await until(t, 0, "alex is told", async () =>
    (await bodies(t)).some((b) => b.includes("no longer kept")),
  );
});

test("a revoke during preparation sends nothing", async () => {
  const [t, stub] = await setup();
  later(stub);
  const m1 = await ask(t, "hold on");
  await until(t, 0, "tried once", () => entry(t, m1).attempts === 1);
  // The worker's snapshots, read before the revoke.
  const stale = entry(t, m1);
  const remote = a2aRemote(db(t), stale.remote_id);
  if (remote === null) throw new Error("the remote");
  await revoke(t);
  await send(t.srv.state, db(t), stale, remote);
  // Nothing after the revoke.
  expect([calls(stub, "SendMessage").length, entry(t, m1).state]).toEqual([1, "failed"]);
});

/** The stub answers with an agent message holding `names` as URL files, each fetch held at `g`. */
function filesAnswer(s: Script, names: string[], g: Gate): void {
  const parts = names.map((n) => ({ url: `${s.base}/f/${n}` }));
  s.push("SendMessage", { result: { message: { messageId: "a1", role: "ROLE_AGENT", parts } } });
  s.fileGate = g;
}

const revoked = ["A2A: the request failed: the remote agent was revoked"];

test("a revoke stops the answer's file fetches", async () => {
  const [t, stub] = await setup();
  const g = gate();
  filesAnswer(stub, ["one.txt", "two.txt"], g);
  await ask(t, "files please");
  const { round } = await roundUntil(t, () => stub.files.length === 1);
  await revoke(t);
  g.open(10);
  await round;
  await until(t, 0, "alex is told", async () => (await bodies(t)).length > 0);
  // No fetch after the revoke.
  expect(stub.files.length).toBe(1);
  expect(await bodies(t)).toEqual(revoked);
});

test("a revoke while waiting for buffer room starts no fetch", async () => {
  const [t, stub] = await setup();
  const g = gate();
  g.open(10);
  filesAnswer(stub, ["one.txt"], g);
  // Inbound requests hold all the shared room for file buffers.
  const held: (() => void)[] = [];
  for (let r = tryHold(t.srv.state); r !== null; r = tryHold(t.srv.state)) held.push(r);
  await ask(t, "files please");
  // The importer now waits for room; the remote is revoked meanwhile.
  const { round } = await roundUntil(t, () => calls(stub, "SendMessage").length === 1);
  await pause(20);
  await revoke(t);
  for (const r of held) r();
  await round;
  await until(t, 0, "alex is told", async () => (await bodies(t)).length > 0);
  expect(stub.files.length).toBe(0);
  // The room went back.
  const again: (() => void)[] = [];
  for (let r = tryHold(t.srv.state); r !== null; r = tryHold(t.srv.state)) again.push(r);
  expect(again.length).toBe(held.length);
  for (const r of again) r();
  expect(await bodies(t)).toEqual(revoked);
});

test("each fetched file is stored before the next is fetched", async () => {
  const [t, stub] = await setup();
  const g = gate();
  g.open(1);
  filesAnswer(stub, ["one.txt", "two.txt"], g);
  await ask(t, "files please");
  const { round } = await roundUntil(t, () => stub.files.length === 2);
  // The first file is stored, not buffered, while the second is fetched.
  expect(readyBlob(db(t), sha("content of one.txt"))).not.toBeNull();
  g.open(10);
  await round;
  await until(t, 0, "the answer", async () => (await bodies(t)).length > 0);
  const m = (await answers(t))[0]?.message as Json;
  expect((m.attachments as Json[]).map((a) => a.name)).toEqual(["one.txt", "two.txt"]);
});
