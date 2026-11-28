/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The network side's loads (crates/hitmeup-desktop tests/bridge_load.rs): the
// whole active work for you loads, past one page and past newer passive rows;
// a burst of frames costs one chat-list request at a time, and a dropped
// connection is reconnected without waiting for them; past its budget the
// inbox shows the newest and says more waits; a cut inbox fills again as its
// work is done or deleted.

import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { messages } from "@hitmeup/client";
import { session } from "@hitmeup/desktop-core";
import { sidebarOf } from "@hitmeup/desktop-core/src/present.ts";
import { startTestHmud } from "@hitmeup/server/src/testing.ts";
import { TestProxy } from "./proxy.ts";
import { bridgeOf, cli, desktopOf, until } from "./server-support.ts";

setDefaultTimeout(90_000);
const srv = startTestHmud();
afterAll(() => srv.stop());
let seq = 0;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A desktop with bob a member of its project: `waiting` DMs from bob, `news` to everyone; behind a proxy if asked. */
async function setUp(waiting: number, news = 0, proxied = false) {
  seq += 1;
  const d = await desktopOf(srv, `alex${seq}`, `shop${seq}`);
  const bobAcc = srv.createAccount(`bob${seq}`);
  srv.addProjectMember(d.pid, bobAcc, "member");
  const bob = await cli(srv, bobAcc);
  for (let i = 0; i < waiting; i++)
    await messages.send(bob, d.pid, { chat: `dm:@alex${seq}`, body: `work ${i}` });
  for (let i = 0; i < news; i++)
    await messages.send(bob, d.pid, { chat: "#all", body: `news ${i}` });
  const proxy = proxied ? new TestProxy(srv.url) : undefined;
  const s = proxy === undefined ? d.s : { ...d.s, server: proxy.url };
  return { ...d, s, bob, proxy };
}

test("all the work loads past a page and passive rows", async () => {
  const { s, dir } = await setUp(60, 60);
  const { b, event } = bridgeOf(s, dir);
  try {
    await event((e) => (e.e === "status" && e.line === "connected" ? true : undefined));
    await until("all 60 are for alex", () => b.net.live.forYou().length === 60);
  } finally {
    b.close();
  }
});

test("a burst does not hold up the reconnect", async () => {
  const { s, dir, pid, bob, proxy } = await setUp(0, 0, true);
  if (proxy === undefined) throw new Error("a proxy");
  const { b, event } = bridgeOf(s, dir);
  try {
    await event((e) => (e.e === "status" && e.line === "connected" ? true : undefined));
    await until("the first chat list", () => proxy.count("/chats HTTP") >= 1);
    // Every chat list now takes 2 s; 20 messages come.
    proxy.delay("/chats HTTP", 2_000);
    const before = proxy.count("/chats HTTP");
    for (let i = 0; i < 20; i++)
      await messages.send(bob, pid, { chat: "#all", body: `burst ${i}` });
    await until(
      "the burst is followed",
      () => b.net.live.cursor() !== undefined && proxy.count("/chats HTTP") > before,
    );
    // The connection drops: connected again in the backoff's time, not after one 2 s request per frame.
    const dropped = Date.now();
    proxy.dropAll();
    await event((e) => (e.e === "status" && e.line === "connected" ? true : undefined));
    expect(Date.now() - dropped).toBeLessThan(8_000);
    // One request at a time per project, however many frames.
    await sleep(5_000);
    expect(proxy.count("/chats HTTP") - before).toBeLessThanOrEqual(5);
  } finally {
    b.close();
    proxy.stop();
  }
});

test("the inbox follows its pages to the end", async () => {
  const { s, dir, proxy } = await setUp(60, 0, true);
  if (proxy === undefined) throw new Error("a proxy");
  const { b } = bridgeOf(s, dir, { tuning: { inboxPage: 25, inboxPages: 10 } });
  try {
    await until("all 60", () => b.net.live.forYou().length === 60);
    expect(proxy.count("/v1/inbox")).toBe(3);
    expect(b.net.live.forYouMore).toBe(false);
  } finally {
    b.close();
    proxy.stop();
  }
});

test("past its budget the inbox shows the newest and says more waits", async () => {
  const { s, dir, proxy } = await setUp(60, 0, true);
  if (proxy === undefined) throw new Error("a proxy");
  const { b, event } = bridgeOf(s, dir, { tuning: { inboxPage: 10, inboxPages: 3 } });
  try {
    const said = await event((e) =>
      e.e === "status" && e.line.includes("more wait") ? e.line : undefined,
    );
    expect(said).toContain("30");
    expect(b.net.live.forYou().length).toBe(30);
    expect(b.net.live.forYouMore).toBe(true);
    expect(b.net.live.forYou().some((f) => f.preview === "work 59")).toBe(true);
    await sleep(2_000);
    expect(proxy.count("/v1/inbox")).toBe(3);
    // One load per connect, no more.
    proxy.dropAll();
    await until("the next connect's load", () => proxy.count("/v1/inbox") === 6);
    await sleep(2_000);
    expect(proxy.count("/v1/inbox")).toBe(6);
  } finally {
    b.close();
    proxy.stop();
  }
});

test("a cut inbox fills again as its work is done", async () => {
  const { s, dir } = await setUp(60);
  const alex = session.clientOf(s);
  const { b } = bridgeOf(s, dir, { tuning: { inboxPage: 10, inboxPages: 3 } });
  try {
    await until("the newest 30", () => b.net.live.forYou().length === 30 && b.net.live.forYouMore);
    for (const f of [...b.net.live.forYou()])
      await messages.delivery(alex, f.project_id, f.message_id, "ack");
    await until(
      "the older 30 came in",
      () =>
        b.net.live.forYou().length === 30 &&
        b.net.live.forYou().some((f) => f.preview === "work 0"),
    );
  } finally {
    b.close();
  }
});

test("a cut inbox fills again when shown work is deleted in a loaded chat", async () => {
  const { s, dir, bob } = await setUp(60);
  const { b, event } = bridgeOf(s, dir, { tuning: { inboxPage: 10, inboxPages: 3 } });
  try {
    const row = await event((e) =>
      e.e === "chats" ? sidebarOf(e.project, e.chats).direct[0] : undefined,
    );
    await until("the newest 30", () => b.net.live.forYou().length === 30 && b.net.live.forYouMore);
    b.handle({ c: "open", row });
    await event((e) =>
      e.e === "chat_loaded" && JSON.stringify(e.key) === JSON.stringify(row.key) ? true : undefined,
    );
    for (const f of [...b.net.live.forYou()])
      await messages.remove(bob, f.project_id, f.message_id);
    await until(
      "the older 30 came in",
      () =>
        b.net.live.forYou().length === 30 &&
        b.net.live.forYou().some((f) => f.preview === "work 0"),
    );
  } finally {
    b.close();
  }
});
