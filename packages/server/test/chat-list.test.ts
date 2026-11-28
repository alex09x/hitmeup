/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The chat list (hitmeup-server tests/chat_list.rs). The A2A and retention
// cases come with those routes.

import { expect, test } from "bun:test";
import { testServer } from "./support.ts";
import { call, type Json, ok, type Team, team } from "./team.ts";

const chats = async (t: Team, token: string) =>
  (await ok(t.get(token, "/v1/projects/shop/chats"))).items ?? [];

const refs = (items: Json[]) =>
  items.map((i) =>
    i.kind === "dm"
      ? `dm:${(i.with as Json[]).map((w) => String(w.name)).join(",")}`
      : String(i.ref),
  );

function find(items: Json[], r: string): Json {
  const i = refs(items).indexOf(r);
  if (i < 0) throw new Error(`no ${r} in ${refs(items).join(" ")}`);
  return items[i] as Json;
}

const lastPreview = (o: Json) => (o.last as Json | null)?.preview ?? null;

/** bob posts `n` messages in #ops (`body` numbered, with `extra` fields). */
async function opsAfter(t: Team, n: number, body: string, extra: Json = {}) {
  for (let i = 0; i < n; i++) await t.sent(t.bob, { chat: "#ops", body: `${body} ${i}`, ...extra });
}

test("unread is distinct from an unfinished wake and excludes other people's chats", async () => {
  const t = await team();
  const wake = await t.sent(t.alex, { chat: "#ops", body: "@bob please review" });
  const id = String((wake.message as Json).id);
  await t.sent(t.carol, { chat: "#ops", body: "A plain group message" });
  await t.sent(t.bob, { chat: "#ops", body: "My own update" });
  await t.sent(t.alex, { chat: "dm:@carol", body: "A private message" });
  let ops = find(await chats(t, t.bob), "#ops");
  expect([ops.unread, ops.for_you]).toEqual([2, 1]);
  const rows = (await ok(t.get(t.bob, "/v1/projects/shop/chats/%23ops/messages"))).items ?? [];
  expect(rows.find((m) => m.id === id)?.my_delivery).toEqual({ unread: true, wake: true });
  expect(rows.find((m) => m.body === "My own update")?.my_delivery).toBeUndefined();
  await ok(call(t.srv, "POST", `/v1/projects/shop/deliveries/${id}/read`, t.bob));
  ops = find(await chats(t, t.bob), "#ops");
  expect([ops.unread, ops.for_you]).toEqual([1, 1]);
  await t.leave("ops", "bob");
  expect(refs(await chats(t, t.bob))).not.toContain("#ops");
});

test("a member's chats, newest first, with what is for them", async () => {
  const t = await team();
  expect(refs(await chats(t, t.alex))).toEqual(["#all", "#ops"]);
  // No seat in #ops.
  expect(refs(await chats(t, t.dave))).toEqual(["#all"]);
  await t.sent(t.carol, { chat: "#ops", body: "@alex deploy?" });
  const dm = await t.sent(t.bob, { chat: "dm:@alex", body: "hi alex\nsecond line" });
  await t.sent(t.dave, { chat: "#all", body: "lunch" });
  await t.sent(t.bob, { chat: "dm:@carol", body: "private" });
  const items = await chats(t, t.alex);
  expect(refs(items)).toEqual(["#all", "dm:bob", "#ops"]);
  const d = find(items, "dm:bob");
  expect(lastPreview(d)).toBe("hi alex second line");
  expect(((d.last as Json).from as Json).name).toBe("bob");
  // A DM is read by its id.
  expect(d.ref).toBe(d.id);
  expect(d.for_you).toBe(1);
  // The mention.
  expect(find(items, "#ops").for_you).toBe(1);
  expect(((find(items, "#ops").last as Json).from as Json).name).toBe("carol");
  expect(find(items, "#all").for_you).toBe(0);
  expect(JSON.stringify(items)).not.toContain("private");
  // Acknowledged: no longer for alex.
  const id = String((dm.message as Json).id);
  await ok(call(t.srv, "POST", `/v1/projects/shop/deliveries/${id}/ack`, t.alex));
  expect(find(await chats(t, t.alex), "dm:bob").for_you).toBe(0);
  // carol sees her DM with bob, not alex's.
  expect(refs(await chats(t, t.carol))).toEqual(["dm:bob", "#all", "#ops"]);
});

test("deleted, expired and before-join messages are never the newest", async () => {
  const t = await team();
  await t.sent(t.bob, { chat: "#ops", body: "kept" });
  const gone = await t.sent(t.bob, { chat: "#ops", body: "@alex gone" });
  await call(
    t.srv,
    "DELETE",
    `/v1/projects/shop/messages/${String((gone.message as Json).id)}`,
    t.bob,
  );
  const ops = async () => find(await chats(t, t.alex), "#ops");
  const o = await ops();
  expect([lastPreview(o), o.for_you]).toEqual(["kept", 0]);
  // A minute-long message, then past its minute (no cleanup ran).
  await t.sent(t.bob, { chat: "#ops", body: "short", ttl: "1m" });
  expect(lastPreview(await ops())).toBe("short");
  t.srv.clock.advance(60_001);
  expect(lastPreview(await ops())).toBe("kept");
  // A group read from the join on: what came before carol's seat is not seen by her.
  await ok(
    call(t.srv, "POST", "/v1/projects/shop/groups", t.alex, {
      name: "fj",
      history: "from_join",
      members: ["@bob"],
    }),
  );
  await t.sent(t.bob, { chat: "#fj", body: "before" });
  expect(refs(await chats(t, t.carol))).not.toContain("#fj");
  await t.join("fj", "carol", "member");
  expect(find(await chats(t, t.carol), "#fj").last).toBeNull();
  await t.sent(t.bob, { chat: "#fj", body: "after" });
  expect(lastPreview(find(await chats(t, t.carol), "#fj"))).toBe("after");
});

test("the newest visible message and open work are found behind expired ones", async () => {
  const srv = testServer();
  srv.state.msgLimits = { ...srv.state.msgLimits, inboxWake: 1_000 };
  const t = await team(srv);
  // One live mention, then more than a page of expired mentions.
  await t.sent(t.bob, { chat: "#ops", body: "@alex still here" });
  await opsAfter(t, 120, "@alex short", { ttl: "1m" });
  t.srv.clock.advance(60_001);
  const o = find(await chats(t, t.alex), "#ops");
  expect(lastPreview(o)).toBe("@alex still here");
  expect([o.for_you, o.for_you_more]).toEqual([1, false]);
});

test("open work over the cap is shown as a lower bound", async () => {
  const srv = testServer();
  srv.state.msgLimits = { ...srv.state.msgLimits, inboxWake: 1_000 };
  const t = await team(srv);
  await opsAfter(t, 101, "@alex look");
  const o = find(await chats(t, t.alex), "#ops");
  expect([o.for_you, o.for_you_more]).toEqual([100, true]);
  const c = find(await chats(t, t.carol), "#ops");
  expect([c.for_you, c.for_you_more]).toEqual([0, false]);
});

test("a DM names every participant, even one removed", async () => {
  const t = await team();
  await t.sent(t.alex, { chat: "dm:@bob,@carol", body: "three of us" });
  await t.sent(t.alex, { chat: "dm:@bob", body: "just us" });
  await ok(call(t.srv, "DELETE", "/v1/projects/shop/members/carol", t.alex));
  const items = await chats(t, t.alex);
  const dms = items.filter((i) => i.kind === "dm");
  expect(dms.length).toBe(2);
  for (const d of dms) {
    const w = d.with as Json[];
    // carol left: only bob is shown.
    expect(w.map((x) => x.name)).toEqual(["bob"]);
    const peers = d.peers as string[];
    expect(peers.length).toBe(lastPreview(d) === "three of us" ? 2 : 1);
    expect(peers).toContain(String(w[0]?.id));
  }
  // Groups have no peers.
  expect("peers" in find(items, "#all")).toBe(false);
});
