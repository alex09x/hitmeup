/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The server's wait is kept for reads too, and the outboxes of earlier
// devices are taken over first (crates/hitmeup-desktop tests/bridge_wait.rs
// and bridge_takeover.rs): a chat list, the inbox or a chat page answered
// "busy, wait 60 s" is not asked again before then, however many frames or
// reconnects mark it; a chain A → B → C moves both, oldest first, and nothing
// newer goes before them; a note that cannot be read holds sending and says
// why.

import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { messages } from "@hitmeup/client";
import { newId, Outbox, session, takeover } from "@hitmeup/desktop-core";
import { sidebarOf } from "@hitmeup/desktop-core/src/present.ts";
import { startTestHmud } from "@hitmeup/server/src/testing.ts";
import type { Event } from "../src/protocol.ts";
import { TestProxy } from "./proxy.ts";
import { bridgeOf, cli, desktopOf, until } from "./server-support.ts";

setDefaultTimeout(60_000);
const srv = startTestHmud();
afterAll(() => srv.stop());
let seq = 0;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const connected = (e: Event) => (e.e === "status" && e.line === "connected" ? true : undefined);
const fresh = () => {
  seq += 1;
  return desktopOf(srv, `wa${seq}`, `wait${seq}`);
};

test("a busy chat list waits while frames keep coming", async () => {
  const d = await fresh();
  const bobAcc = srv.createAccount(`wbob${seq}`);
  srv.addProjectMember(d.pid, bobAcc, "member");
  const bob = await cli(srv, bobAcc);
  const proxy = new TestProxy(srv.url);
  proxy.refuse("/chats HTTP", 503, "server.busy", 60);
  const { b, event } = bridgeOf({ ...d.s, server: proxy.url }, d.dir);
  try {
    await event(connected);
    await until("the list was asked", () => proxy.count("/chats HTTP") === 1);
    for (let i = 0; i < 10; i++) {
      await messages.send(bob, d.pid, { chat: "#all", body: `frame ${i}` });
      await sleep(150);
    }
    await sleep(2_000);
    expect(proxy.count("/chats HTTP")).toBe(1);
  } finally {
    b.close();
    proxy.stop();
  }
});

test("a busy inbox and page wait across reconnects", async () => {
  const d = await fresh();
  const proxy = new TestProxy(srv.url);
  proxy.refuse("/v1/inbox", 429, "rate.limited", 60);
  proxy.refuse("/messages?limit", 503, "server.busy", 60);
  const { b, event } = bridgeOf({ ...d.s, server: proxy.url }, d.dir);
  try {
    await event(connected);
    const row = await event((e) =>
      e.e === "chats" ? sidebarOf(e.project, e.chats).groups[0] : undefined,
    );
    // Opened by the person: asked once, refused, said so.
    b.handle({ c: "open", row });
    const failed = await event((e) => (e.e === "chat_failed" ? [e.key, e.gone] : undefined));
    expect(failed).toEqual([row.key, false]);
    await until("the inbox was asked", () => proxy.count("/v1/inbox") === 1);
    // Two reconnects mark both again: they wait.
    for (let i = 0; i < 2; i++) {
      proxy.dropAll();
      await event(connected);
    }
    await sleep(1_000);
    expect(proxy.count("/v1/inbox")).toBe(1);
    expect(proxy.count("/messages?limit")).toBe(1);
  } finally {
    b.close();
    proxy.stop();
  }
});

const all = async (c: ReturnType<typeof session.clientOf>, pid: string) => {
  const p = (await messages.chat(c, pid, "#all")) as { items: { body: string; seq: number }[] };
  return [...p.items].sort((x, y) => x.seq - y.seq).map((m) => m.body);
};

const held = (e: Event) => (e.e === "takeover" && e.why !== undefined ? e.why : undefined);

test("a chain of signed-out devices moves oldest first", async () => {
  // C is the device signed in now; A and B were signed out before it.
  const { s: c, dir, pid } = await fresh();
  const a = Outbox.open(dir, "DEVICE-A", c.username);
  a.add(pid, { chat: "#all", body: "from A" }, 1);
  const bOut = Outbox.open(dir, "DEVICE-B", c.username);
  bOut.add(pid, { chat: "#all", body: "from B" }, 2);
  bOut.close();
  takeover.handOver(dir, c.server, c.username, "DEVICE-A");
  takeover.handOver(dir, c.server, c.username, "DEVICE-B");
  const { b, event } = bridgeOf(c, dir);
  const alex = session.clientOf(c);
  try {
    // A's app still holds A: held; C's own message waits too.
    await event(held);
    b.handle({
      c: "send",
      submission: newId(),
      project: pid,
      request: { chat: "#all", body: "from C" },
    });
    await sleep(2_000);
    expect(await all(alex, pid)).toEqual([]);
    a.close();
    await event((e) => (e.e === "takeover" && e.why === undefined ? true : undefined));
    await until("all three went", async () => (await all(alex, pid)).length === 3);
    expect(await all(alex, pid)).toEqual(["from A", "from B", "from C"]);
    expect(takeover.pending(dir, c.server, c.username, c.device_id)).toEqual([]);
  } finally {
    b.close();
  }
});

test("an unreadable note holds sending and says why", async () => {
  const { s: c, dir, pid } = await fresh();
  writeFileSync(join(dir, "takeover.json"), "{ damaged");
  const { b, event } = bridgeOf(c, dir);
  const alex = session.clientOf(c);
  try {
    expect(await event(held)).toContain("Cannot read");
    b.handle({
      c: "send",
      submission: newId(),
      project: pid,
      request: { chat: "#all", body: "waits" },
    });
    await sleep(2_000);
    expect(await all(alex, pid)).toEqual([]);
    // Readable again (nothing noted): it goes.
    writeFileSync(join(dir, "takeover.json"), '{"pending": []}');
    await event((e) => (e.e === "takeover" && e.why === undefined ? true : undefined));
    await until("it went", async () => (await all(alex, pid)).length === 1);
    expect(await all(alex, pid)).toEqual(["waits"]);
  } finally {
    b.close();
  }
});
