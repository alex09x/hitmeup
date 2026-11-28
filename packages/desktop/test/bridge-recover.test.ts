/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The network side recovering (crates/hitmeup-desktop tests/bridge_recover.rs),
// the server behind a test proxy: started offline it keeps messages and
// connects once the server is back; projects joined and left during an outage
// are found again without any later message; a chat page that failed once is
// loaded again on its own; a revoked device is asked to sign in again; signed
// in again, the queue is taken over with its keys; a held-up takeover sends
// nothing and survives a restart.

import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { admin, messages } from "@hitmeup/client";
import { type Entry, newId, Outbox, session, takeover } from "@hitmeup/desktop-core";
import { sidebarOf } from "@hitmeup/desktop-core/src/present.ts";
import { startTestHmud } from "@hitmeup/server/src/testing.ts";
import type { Event } from "../src/protocol.ts";
import { TestProxy } from "./proxy.ts";
import { bridgeOf, cli, desktopOf, until } from "./server-support.ts";

setDefaultTimeout(90_000);
const srv = startTestHmud();
afterAll(() => srv.stop());
let seq = 0;
const connected = (e: Event) => (e.e === "status" && e.line === "connected" ? true : undefined);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const fresh = () => {
  seq += 1;
  return desktopOf(srv, `re${seq}`, `rec${seq}`);
};
const all = async (c: ReturnType<typeof session.clientOf>, pid: string) => {
  const p = (await messages.chat(c, pid, "#all")) as { items: { body: string; seq: number }[] };
  return [...p.items].sort((x, y) => x.seq - y.seq).map((m) => m.body);
};

test("started offline it keeps messages and connects when back", async () => {
  const d = await fresh();
  const proxy = new TestProxy(srv.url);
  proxy.down();
  const { b, event } = bridgeOf({ ...d.s, server: proxy.url }, d.dir);
  try {
    await event((e) => (e.e === "status" && e.line.startsWith("offline") ? true : undefined));
    // Offline, a message is kept at once.
    const one = newId();
    b.handle({
      c: "send",
      submission: one,
      project: d.pid,
      request: { chat: "#all", body: "written offline" },
    });
    const kept = await event((e) =>
      e.e === "kept" && e.submission === one ? e.result : undefined,
    );
    expect(kept.ok).toBe(true);
    // The server is back: the projects, a connection, the message sent.
    proxy.bringUp();
    const projects = await event((e) => (e.e === "projects" ? e.projects : undefined));
    expect(projects).toEqual([[d.pid, `rec${seq}`]]);
    await event(connected);
    await until("sent once the server was back", async () =>
      (await all(session.clientOf(d.s), d.pid)).includes("written offline"),
    );
  } finally {
    b.close();
    proxy.stop();
  }
});

test("projects joined and left in an outage are found again", async () => {
  const d = await fresh();
  // bob's garage, alex a member, with a DM for alex in it.
  const bobAcc = srv.createAccount(`rebob${seq}`);
  const bob = await cli(srv, bobAcc);
  const garage = ((await admin.createProject(bob, `garage${seq}`)) as { id: string }).id;
  const member = srv.addProjectMember(garage, d.acc, "member");
  await messages.send(bob, garage, { chat: `dm:@re${seq}`, body: "in the garage" });
  const proxy = new TestProxy(srv.url);
  const { b, event } = bridgeOf({ ...d.s, server: proxy.url }, d.dir);
  try {
    await event(connected);
    await until("the garage DM is for alex", () => b.net.live.forYou().length === 1);
    // The outage: alex leaves the garage and joins carol's lab; both quiet.
    proxy.down();
    await admin.removeMember(bob, garage, member);
    const carol = await cli(srv, srv.createAccount(`recarol${seq}`));
    const lab = ((await admin.createProject(carol, `lab${seq}`)) as { id: string }).id;
    srv.addProjectMember(lab, d.acc, "member");
    proxy.bringUp();
    const ids = await event((e) =>
      e.e === "projects" && e.projects.some(([id]) => id === lab)
        ? e.projects.map((p) => p[0])
        : undefined,
    );
    expect(ids.sort()).toEqual([d.pid, lab].sort());
    // The lab's chat list comes without any message in it.
    const rows = await event((e) =>
      e.e === "chats" && e.project === lab ? sidebarOf(e.project, e.chats) : undefined,
    );
    expect(rows.groups.some((r) => r.reference === "#all")).toBe(true);
    // Nothing of the garage is left.
    await until("the garage work is gone", () =>
      b.net.live.forYou().every((f) => f.project_id !== garage),
    );
  } finally {
    b.close();
    proxy.stop();
  }
});

test("a chat page that failed once loads again on its own", async () => {
  const d = await fresh();
  await messages.send(session.clientOf(d.s), d.pid, { chat: "#all", body: "hello" });
  const proxy = new TestProxy(srv.url);
  const { b, event } = bridgeOf({ ...d.s, server: proxy.url }, d.dir);
  try {
    await event(connected);
    const row = await event((e) =>
      e.e === "chats" ? sidebarOf(e.project, e.chats).groups[0] : undefined,
    );
    // Refused once (busy, try in 1 s). A connection merely dropped is not a failure here: Bun's fetch
    // sends an idempotent GET again on a fresh connection by itself.
    proxy.refuse("/messages?limit", 503, "server.busy", 1);
    b.handle({ c: "open", row });
    const failed = await event((e) => (e.e === "chat_failed" ? [e.key, e.gone] : undefined));
    expect(failed).toEqual([row.key, false]);
    proxy.allow();
    // No click: it is tried again and loads.
    const loaded = await event((e) => (e.e === "chat_loaded" ? e.key : undefined));
    expect(loaded).toEqual(row.key);
    expect(b.net.live.chat(row.key)?.length).toBe(1);
  } finally {
    b.close();
    proxy.stop();
  }
});

test("a revoked device is asked to sign in again", async () => {
  const d = await fresh();
  const proxy = new TestProxy(srv.url);
  const { b, event } = bridgeOf({ ...d.s, server: proxy.url }, d.dir);
  try {
    await event(connected);
    // Revoked from another device of alex's; the connection drops.
    const other = await cli(srv, d.acc);
    await other.revokeDevice(d.s.device_id);
    proxy.dropAll();
    const why = await event((e) => (e.e === "sign_in" ? e.why : undefined));
    expect(why).toContain("auth.");
  } finally {
    b.close();
    proxy.stop();
  }
});

/** The same account signed in again on the same server as a new device, its session kept in `dir`. */
async function againIn(dir: string, acc: { id: string }) {
  const p = await session.begin(srv.url, "studio-2");
  srv.approve(p.userCode, acc.id);
  return p.complete(dir, async () => {});
}

test("signed in again, the queue is taken over with its keys", async () => {
  const d = await fresh();
  const dayAgo = Date.now() - 24 * 3_600_000;
  const o = Outbox.open(d.dir, d.s.device_id, d.s.username);
  const unsure = o.add(d.pid, { chat: "#all", body: "maybe sent" }, dayAgo);
  const behind = o.add(d.pid, { chat: "#all", body: "behind it" }, dayAgo);
  o.nextTry(dayAgo);
  o.close();
  // D1 signed out: noted for its account before the next sign-in.
  takeover.handOver(d.dir, d.s.server, d.s.username, d.s.device_id);
  const s2 = await againIn(d.dir, d.acc);
  expect(s2.device_id).not.toBe(d.s.device_id);
  const { b, event } = bridgeOf(s2, d.dir);
  const find = (es: Entry[], id: string) => es.find((e) => e.id === id);
  try {
    const [a, bh] = await event((e) => {
      if (e.e !== "outbox" || !e.result.ok) return undefined;
      const es = e.result.value as Entry[];
      const x = find(es, unsure);
      const y = find(es, behind);
      return x !== undefined && y !== undefined ? [x, y] : undefined;
    });
    expect(a.first_try_at).not.toBeNull();
    expect(bh.state.state === "waiting" && bh.state.attempts).toBe(0);
    expect(existsSync(join(d.dir, `outbox-${d.s.device_id}.json`))).toBe(false);
    // It works on: stopped, the one behind it is sent from the new device.
    await event((e) =>
      e.e === "outbox" &&
      e.result.ok &&
      find(e.result.value as Entry[], unsure)?.state.state === "uncertain"
        ? true
        : undefined,
    );
    b.handle({ c: "outbox", action: { act: "stop", id: unsure } });
    await event((e) =>
      e.e === "outbox" &&
      e.result.ok &&
      find(e.result.value as Entry[], behind)?.state.state === "sent"
        ? true
        : undefined,
    );
  } finally {
    b.close();
  }
});

test("a takeover held up sends nothing and survives a restart", async () => {
  const d = await fresh();
  const held = Outbox.open(d.dir, d.s.device_id, d.s.username);
  held.add(d.pid, { chat: "#all", body: "older" }, 1);
  takeover.handOver(d.dir, d.s.server, d.s.username, d.s.device_id);
  const s2 = await againIn(d.dir, d.acc);
  const alex = session.clientOf(s2);
  const first = bridgeOf(s2, d.dir);
  try {
    await first.event((e) => (e.e === "takeover" && e.why !== undefined ? true : undefined));
    const one = newId();
    first.b.handle({
      c: "send",
      submission: one,
      project: d.pid,
      request: { chat: "#all", body: "newer" },
    });
    await first.event((e) =>
      e.e === "kept" && e.submission === one && e.result.ok ? true : undefined,
    );
    await sleep(2_000);
    expect(await all(alex, d.pid)).toEqual([]);
  } finally {
    // The app quits (its window gone).
    first.b.close();
  }
  await sleep(500);
  // Restarted with the new session only: the takeover is resumed.
  const again = bridgeOf(s2, d.dir);
  try {
    await again.event((e) => (e.e === "takeover" && e.why !== undefined ? true : undefined));
    held.close();
    await again.event((e) => (e.e === "takeover" && e.why === undefined ? true : undefined));
    await until("both went", async () => (await all(alex, d.pid)).length === 2);
    expect(await all(alex, d.pid)).toEqual(["older", "newer"]);
  } finally {
    again.b.close();
  }
});
