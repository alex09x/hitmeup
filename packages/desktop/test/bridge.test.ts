/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The window's network side against a real server (crates/hitmeup-desktop
// tests/bridge.rs): it names the projects and their chat lists, puts a DM to
// the viewer among the things for you, loads the chat the window opens, keeps
// what the composer sent (saying so) and sends it; a refusal and an uncertain
// head reach the window with their actions working.

import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { messages } from "@hitmeup/client";
import { type Entry, newId, Outbox, session } from "@hitmeup/desktop-core";
import { sidebarOf } from "@hitmeup/desktop-core/src/present.ts";
import { startTestHmud } from "@hitmeup/server/src/testing.ts";
import type { Event } from "../src/protocol.ts";
import { bridgeOf, cli, desktopOf, until } from "./server-support.ts";

setDefaultTimeout(60_000);
const srv = startTestHmud();
afterAll(() => srv.stop());

const entryIn = (e: Event, id: string): Entry | undefined =>
  e.e === "outbox" && e.result.ok
    ? (e.result.value as Entry[]).find((x) => x.id === id)
    : undefined;

const bodies = async (c: ReturnType<typeof session.clientOf>, pid: string, chat: string) => {
  const p = (await messages.chat(c, pid, chat)) as { items: { body: string }[] };
  return p.items.map((m) => m.body);
};

test("the network side lists, follows, loads and sends", async () => {
  const { s, dir, pid } = await desktopOf(srv, "alex");
  const bobAcc = srv.createAccount("bob");
  srv.addProjectMember(pid, bobAcc, "member");
  const bob = await cli(srv, bobAcc);
  const { b, event } = bridgeOf(s, dir);
  try {
    const projects = await event((e) => (e.e === "projects" ? e.projects : undefined));
    expect(projects).toEqual([[pid, "shop"]]);
    await event((e) => (e.e === "status" && e.line === "connected" ? true : undefined));
    // The project's members, for "jump anywhere".
    const members = await event((e) =>
      e.e === "members" && e.project === pid ? e.members : undefined,
    );
    expect((members as { items: { name: string }[] }).items.map((m) => m.name).sort()).toEqual([
      "alex",
      "bob",
    ]);
    // bob's DM: the chat list names it, and it is for alex.
    await messages.send(bob, pid, { chat: "dm:@alex", body: "can you look?" });
    await until("the DM is for alex", () => b.net.live.forYou().length === 1);
    const row = await event((e) =>
      e.e === "chats" ? sidebarOf(e.project, e.chats).direct[0] : undefined,
    );
    expect(row.label).toBe("bob");
    // Opened: loaded into the live state, and said so.
    b.handle({ c: "open", row });
    const loaded = await event((e) => (e.e === "chat_loaded" ? e.key : undefined));
    expect(loaded).toEqual(row.key);
    expect(b.net.live.chat(row.key)?.length).toBe(1);
    // Sent from the composer: kept (said at once), then on the server.
    const seven = newId();
    b.handle({
      c: "send",
      submission: seven,
      project: pid,
      request: { chat: row.reference, body: "on it" },
    });
    const kept = await event((e) => (e.e === "kept" ? e : undefined));
    expect(kept).toEqual({ e: "kept", submission: seven, result: { ok: true, value: seven } });
    await until("the reply is in the chat", () => b.net.live.chat(row.key)?.length === 2);
    expect(await bodies(bob, pid, row.reference)).toContain("on it");
  } finally {
    b.close();
  }
});

test("a refusal and an uncertain head reach the window", async () => {
  const { s, dir, pid } = await desktopOf(srv, "carl", "lab");
  const alex = session.clientOf(s);
  // Before the app starts: a message tried a day ago with no answer, and one behind it in the same chat.
  const dayAgo = Date.now() - 24 * 3_600_000;
  const o = Outbox.open(dir, s.device_id, s.username);
  const unsure = o.add(pid, { chat: "#all", body: "maybe sent" }, dayAgo);
  const behind = o.add(pid, { chat: "#all", body: "behind it" }, dayAgo);
  expect(o.nextTry(dayAgo)?.id).toBe(unsure);
  o.close();
  const { b, event } = bridgeOf(s, dir);
  try {
    // Uncertain, never sent again on its own; the one behind it waits.
    const e = await event((x) => {
      const en = entryIn(x, unsure);
      return en?.state.state === "uncertain" ? en : undefined;
    });
    expect(e.state.state === "uncertain" && e.state.released).toBe(false);
    // A message to a chat that does not exist: kept, then refused for good.
    const one = newId();
    b.handle({
      c: "send",
      submission: one,
      project: pid,
      request: { chat: "#nope", body: "lost?" },
    });
    const id = await event((x) =>
      x.e === "kept" && x.submission === one && x.result.ok ? x.result.value : undefined,
    );
    const refused = await event((x) => {
      const en = entryIn(x, id);
      return en?.state.state === "failed" ? en : undefined;
    });
    expect(refused.state.state === "failed" && refused.state.code).not.toBe("");
    // Discard it: gone from the outbox.
    b.handle({ c: "outbox", action: { act: "cancel", id } });
    await event((x) =>
      x.e === "outbox" && x.result.ok && !(x.result.value as Entry[]).some((y) => y.id === id)
        ? true
        : undefined,
    );
    expect(await bodies(alex, pid, "#all")).toEqual([]);
    // The person stops the uncertain one: the one behind it goes.
    b.handle({ c: "outbox", action: { act: "stop", id: unsure } });
    await event((x) => (entryIn(x, behind)?.state.state === "sent" ? true : undefined));
    // And sends it again, as a new message.
    b.handle({ c: "outbox", action: { act: "resend", id: unsure } });
    await until("both are in #all", async () => (await bodies(alex, pid, "#all")).length === 2);
    expect((await bodies(alex, pid, "#all")).sort()).toEqual(["behind it", "maybe sent"]);
  } finally {
    b.close();
  }
});
