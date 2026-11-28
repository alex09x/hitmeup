/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The live state against a real server (crates/hitmeup-desktop-core/tests/
// live_server.rs): subscribe, then load; a DM sent while the inbox page is
// on its way is kept; an ack takes a thing away; after a reconnect the
// loads drop what was deleted or became unreadable while away; a message
// committed while a chat page is on its way is kept; a loaded chat follows
// edits, pins, deletions.

import { expect, setDefaultTimeout, test } from "bun:test";
import { admin, type Client, messages } from "@hitmeup/client";
import { follow } from "../src/follow.ts";
import type { Change, ChatKey } from "../src/live.ts";
import { Live } from "../src/live-load.ts";
import * as session from "../src/session.ts";
import { tempDir } from "./script.ts";
import { server, shop, shopOfOlga } from "./server.ts";

// Real servers and streams.
setDefaultTimeout(60_000);

/** Follow `subs` into `live` in the background: its changes, and how to stop it. */
function spawn(client: Client, live: Live, subs: string[]) {
  const changes: Change[] = [];
  const stop = new AbortController();
  const done = follow(client, live, subs, 30_000, (c) => changes.push(c), stop.signal).catch(
    () => {},
  );
  return {
    changes,
    stop: async () => {
      stop.abort();
      await done;
    },
  };
}

/** Until `cond` holds (5 s at most). */
async function until(what: string, cond: () => boolean): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (cond()) return;
    await Bun.sleep(50);
  }
  throw new Error(`never: ${what}`);
}

/** Until the follower says resync (subscribed): then load. */
const resync = (f: { changes: Change[] }) =>
  until("resync", () => f.changes.some((c) => c.kind === "resync"));

async function loadInbox(alex: Client, live: Live) {
  const load = live.beginInbox();
  live.finishInbox(load, [await messages.inbox(alex)]);
}

/** Load chat `r` (its ref) as `key`: whether it is readable. */
async function loadChat(alex: Client, live: Live, pid: string, r: string, key: ChatKey) {
  const load = live.beginChat(key);
  try {
    live.finishChat(load, await messages.chat(alex, pid, r));
    return true;
  } catch {
    live.abandon(load);
    live.dropChat(key);
    return false;
  }
}

async function dm(bob: Client, pid: string, body: string): Promise<string> {
  const v = (await messages.send(bob, pid, { chat: "dm:@alex", body })) as {
    message: { id: string };
  };
  return v.message.id;
}

const previews = (l: Live) => l.forYou().map((f) => f.preview);

test("for you is kept through loads, acks and a reconnect", async () => {
  const srv = server();
  const [s, bob, pid] = await shop(srv, tempDir());
  const alex = session.clientOf(s);
  const first = await dm(bob, pid, "before");
  const live = new Live();
  let f = spawn(alex, live, ["inbox"]);
  await resync(f);
  // Subscribed first, then the page; a DM after the page was read.
  const load = live.beginInbox();
  const page = await messages.inbox(alex);
  await dm(bob, pid, "after the page");
  await until("its notice", () => live.forYou().length === 1);
  live.finishInbox(load, [page]);
  expect(previews(live)).toEqual(["before", "after the page"]);
  await messages.delivery(alex, pid, first, "ack");
  await until("the ack", () => JSON.stringify(previews(live)) === '["after the page"]');
  // Away: one is deleted, another comes.
  await f.stop();
  const gone = await dm(bob, pid, "deleted while away");
  await messages.remove(bob, pid, gone);
  await dm(bob, pid, "while away");
  f = spawn(alex, live, ["inbox"]);
  await resync(f);
  await loadInbox(alex, live);
  await Bun.sleep(300);
  expect(previews(live)).toEqual(["after the page", "while away"]);
  await f.stop();
});

test("a reconnect drops what became unreadable while away", async () => {
  const srv = server();
  // alex is a plain member here (an owner may read every group).
  const [s, [olga, olgaToken], bob, pid] = await shopOfOlga(srv, tempDir());
  const alex = session.clientOf(s);
  const g = (await admin.createGroup(olga, pid, {
    name: "secret",
    members: ["@bob", "@alex"],
  })) as { id: string };
  const key: ChatKey = [pid, `group:${g.id}`];
  await messages.send(bob, pid, { chat: "#secret", body: "@alex the plan" });
  const live = new Live();
  const subs = ["inbox", `project:${pid}`];
  let f = spawn(alex, live, subs);
  await resync(f);
  await loadInbox(alex, live);
  expect(await loadChat(alex, live, pid, "#secret", key)).toBe(true);
  expect(live.forYou().length).toBe(1);
  await f.stop();
  // Away: the owner takes alex out of the group.
  const r = await fetch(`${srv.url}/v1/projects/${pid}/groups/secret/members/alex`, {
    method: "DELETE",
    headers: { "Hmu-Version": "1", Authorization: `Bearer ${olgaToken}` },
  });
  expect(r.ok).toBe(true);
  f = spawn(alex, live, subs);
  await resync(f);
  await loadInbox(alex, live);
  expect(await loadChat(alex, live, pid, "#secret", key)).toBe(false);
  // The unreadable mention and the unreadable chat are gone.
  expect(live.forYou()).toEqual([]);
  expect(live.chat(key)).toBeUndefined();
  await f.stop();
});

test("a loaded chat keeps what came during its load and follows changes", async () => {
  const srv = server();
  const [s, bob, pid] = await shop(srv, tempDir());
  const alex = session.clientOf(s);
  const first = await dm(bob, pid, "one");
  const m = (await messages.getMessage(alex, pid, first)) as { chat: { id: string } };
  const key: ChatKey = [pid, `dm:${m.chat.id}`];
  const live = new Live();
  const f = spawn(alex, live, ["inbox", `project:${pid}`]);
  await resync(f);
  // The chat's page is read; a message comes before it is taken in.
  const load = live.beginChat(key);
  const page = await messages.chat(alex, pid, m.chat.id);
  const second = await dm(bob, pid, "two");
  await until("its notice", () => live.forYou().some((x) => x.message_id === second));
  live.finishChat(load, page);
  const bodies = () => (live.chat(key) ?? []).map((x) => x.body);
  expect(bodies()).toEqual(["one", "two"]);
  await messages.edit(bob, pid, first, "one, edited");
  await until("the edit", () => bodies()[0] === "one, edited");
  await messages.pin(alex, pid, second, true);
  await until("the pin", () => live.chat(key)?.[1]?.pinned === true);
  await messages.remove(bob, pid, second);
  await until("the deletion", () => {
    const c = live.chat(key)?.[1];
    return c?.body === null && (c?.deleted ?? null) !== null;
  });
  await until("not for you", () => live.forYou().every((x) => x.message_id !== second));
  await f.stop();
});

test("an inbox-only connection follows its work being edited and deleted", async () => {
  const srv = server();
  const [s, bob, pid] = await shop(srv, tempDir());
  const alex = session.clientOf(s);
  const live = new Live();
  const f = spawn(alex, live, ["inbox"]);
  await resync(f);
  await loadInbox(alex, live);
  const id = await dm(bob, pid, "first words");
  await until("the DM", () => previews(live)[0] === "first words");
  await messages.edit(bob, pid, id, "better words");
  await until("the edit", () => previews(live)[0] === "better words");
  await messages.remove(bob, pid, id);
  await until("the deletion", () => live.forYou().length === 0);
  await f.stop();
});
