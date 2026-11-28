/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Reading, the inbox and delivery marks (hitmeup-server tests/messages.rs and
// tests/messages_limits.rs): the parts that read back what a send delivered.

import { expect, test } from "bun:test";
import { ulid } from "@hitmeup/proto";
import { sendMessage } from "@hitmeup/store/src/project/messages.ts";
import { principalByName } from "@hitmeup/store/src/project/principals.ts";
import { accountById } from "@hitmeup/store/src/server/accounts.ts";
import { getProjectDb } from "../src/projects.ts";
import { expectError, testServer } from "./support.ts";
import { bodies, call, type Json, ok, type Team, team } from "./team.ts";

const id = (v: Json) => String((v.message as Json).id);

/** bob in a second project `lab` of alex's; lab's id and bob's principal there. */
async function lab(t: Team): Promise<[string, string]> {
  const p = await ok(call(t.srv, "POST", "/v1/projects", t.alex, { name: "lab" }));
  const bob = accountById(t.srv.db, t.accounts[0] ?? "");
  if (bob === null) throw new Error("no bob");
  return [String(p.id), t.srv.addProjectMember(String(p.id), bob, "member")];
}

test("a role mention: who got what", async () => {
  const t = await team();
  const v = await t.sent(t.alex, { chat: "#ops", body: "Build 812 failed. %developer @dave" });
  expect((await t.inbox(t.bob, "?attention=wake")).length).toBe(1);
  expect((await t.inbox(t.carol, "?attention=wake")).length).toBe(0);
  expect((await t.inbox(t.carol, ""))[0]?.attention).toBe("passive");
  expect(await t.inbox(t.dave, "")).toEqual([]);
  await expectError(
    await t.get(t.dave, `/v1/projects/shop/messages/${id(v)}`),
    404,
    "address.not_found",
  );
  const m = await ok(t.get(t.bob, `/v1/projects/shop/messages/${id(v)}`));
  expect(m.body).toBe("Build 812 failed. %developer @dave");
  expect(m.my_delivery).toEqual({ unread: true, wake: true });
});

test("read and ack move forward only", async () => {
  const t = await team();
  const v = await t.sent(t.alex, { chat: "#ops", body: "deploy? %developer" });
  const path = (what: string) => `/v1/projects/shop/deliveries/${id(v)}/${what}`;
  expect((await ok(call(t.srv, "POST", path("read"), t.bob))).state).toBe("read");
  expect((await ok(call(t.srv, "POST", path("ack"), t.bob))).state).toBe("acked");
  // Read after ack keeps acked.
  expect((await ok(call(t.srv, "POST", path("read"), t.bob))).state).toBe("acked");
  expect(await t.inbox(t.bob, "")).toEqual([]);
  expect((await t.inbox(t.bob, "?state=all"))[0]?.state).toBe("acked");
  // No delivery of one's own message, none for outsiders.
  await expectError(await call(t.srv, "POST", path("ack"), t.alex), 404, "address.not_found");
  await expectError(await call(t.srv, "POST", path("ack"), t.dave), 404, "address.not_found");
  // People don't take deliveries.
  await expectError(await call(t.srv, "POST", path("take"), t.bob), 403, "scope.forbidden");
});

test("a DM's history is its participants'", async () => {
  const t = await team();
  const v = await t.sent(t.alex, { chat: "dm:@bob", body: "quick question" });
  const dm = String(((v.message as Json).chat as Json).id);
  await t.sent(t.bob, { chat: "dm:@alex", body: "sure" });
  const msgs = await ok(t.get(t.bob, `/v1/projects/shop/chats/${dm}/messages`));
  expect(bodies(msgs)).toEqual(["quick question", "sure"]);
  await expectError(
    await t.get(t.carol, `/v1/projects/shop/chats/${dm}/messages`),
    404,
    "address.not_found",
  );
  // An existing DM by its spec; reading never starts one.
  const bySpec = await ok(t.get(t.alex, "/v1/projects/shop/chats/dm:@bob/messages"));
  expect(bodies(bySpec).length).toBe(2);
  await expectError(
    await t.get(t.alex, "/v1/projects/shop/chats/dm:@carol/messages"),
    404,
    "address.not_found",
  );
});

test("a thread is its root and the replies the caller may read", async () => {
  const t = await team();
  const root = await t.sent(t.alex, { chat: "#ops", body: "root" });
  const reply = await t.sent(t.bob, { chat: "#ops", body: "reply", reply_to: id(root) });
  expect((reply.message as Json).thread).toBe(id(root));
  // A person's reply to a person wakes the parent's sender.
  expect((reply.notified as Json[]).map((n) => n.reason)).toEqual(["reply"]);
  const th = await ok(t.get(t.carol, `/v1/projects/shop/threads/${id(reply)}`));
  expect(bodies(th)).toEqual(["root", "reply"]);
  expect((th.thread_summary as Json).replies).toBe(1);
  await expectError(
    await t.get(t.dave, `/v1/projects/shop/threads/${id(root)}`),
    404,
    "address.not_found",
  );
  // A parent from another chat is not found.
  await expectError(
    await t.send(t.alex, { chat: "#*", body: "x", reply_to: id(root) }),
    404,
    "address.not_found",
  );
});

test("a keyed send delivers once", async () => {
  const t = await team();
  const headers = {
    "Hmu-Version": "1",
    "Idempotency-Key": "k1",
    authorization: `Bearer ${t.alex}`,
  };
  for (let i = 0; i < 2; i++) {
    const r = await t.srv.send("/v1/projects/shop/messages", {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ chat: "#ops", body: "once %developer" }),
    });
    expect(r.status).toBe(201);
  }
  const c = await ok(t.get(t.bob, "/v1/projects/shop/chats/%23ops/messages"));
  expect(bodies(c)).toEqual(["once %developer"]);
  expect((await t.inbox(t.bob, "")).length).toBe(1);
});

test("#all reads by the project id", async () => {
  const t = await team();
  await t.sent(t.carol, { chat: "#*", body: "lunch?" });
  const c = await ok(t.get(t.dave, `/v1/projects/shop/chats/${t.pid}/messages`));
  expect(bodies(c)).toEqual(["lunch?"]);
});

test("chat history pages", async () => {
  const t = await team();
  for (let i = 0; i < 5; i++) await t.sent(t.alex, { chat: "#*", body: `m${i}` });
  const v = await ok(t.get(t.bob, "/v1/projects/shop/chats/all/messages?limit=2"));
  expect(bodies(v)).toEqual(["m3", "m4"]);
  const w = await ok(t.get(t.bob, `/v1/projects/shop/chats/all/messages?limit=2&before=${v.next}`));
  expect(bodies(w)).toEqual(["m1", "m2"]);
});

test("fan-out limits: the refused send left nothing, an ack frees a slot", async () => {
  const srv = testServer();
  srv.state.msgLimits = { ...srv.state.msgLimits, fanout: 2, inboxWake: 2 };
  const t = await team(srv);
  await t.sent(t.alex, { chat: "#ops", body: "1 %developer @bob" });
  await t.sent(t.alex, { chat: "#ops", body: "2 %developer" });
  await expectError(
    await t.send(t.alex, { chat: "#ops", body: "3 %developer" }),
    429,
    "limits.inbox_full",
  );
  await t.sent(t.alex, { chat: "#ops", body: "fyi" });
  const woken = await t.inbox(t.bob, "?attention=wake");
  expect(woken.length).toBe(2);
  const first = String((woken[0]?.message as Json).id);
  await ok(call(t.srv, "POST", `/v1/projects/shop/deliveries/${first}/ack`, t.bob));
  await t.sent(t.alex, { chat: "#ops", body: "3 %developer" });
});

test("urgent messages have reserved inbox slots", async () => {
  const srv = testServer();
  srv.state.msgLimits = { ...srv.state.msgLimits, inboxWake: 2, inboxUrgentReserve: 1 };
  const t = await team(srv);
  for (let i = 0; i < 2; i++) await t.sent(t.alex, { chat: "dm:@bob", body: `n${i}` });
  await expectError(
    await t.send(t.alex, { chat: "dm:@bob", body: "normal" }),
    429,
    "limits.inbox_full",
  );
  await t.sent(t.alex, { chat: "dm:@bob", body: "u1", priority: "urgent" });
  await expectError(
    await t.send(t.alex, { chat: "dm:@bob", body: "u2", priority: "urgent" }),
    429,
    "limits.inbox_full",
  );
});

test("inbox pages enumerate every delivery across projects", async () => {
  const t = await team();
  await lab(t);
  const sent = new Set<string>();
  for (let i = 0; i < 5; i++) {
    sent.add(id(await t.sent(t.alex, { chat: "#ops", body: `shop ${i} %developer` })));
    const v = await ok(
      call(t.srv, "POST", "/v1/projects/lab/messages", t.alex, {
        chat: "dm:@bob",
        body: `lab ${i}`,
      }),
    );
    sent.add(id(v));
  }
  const seen = new Set<string>();
  let cursor: string | null = null;
  for (let page = 0; ; page++) {
    expect(page).toBeLessThan(20);
    const q: string =
      cursor === null
        ? "/v1/inbox?state=all&limit=3"
        : `/v1/inbox?state=all&limit=3&cursor=${cursor}`;
    const v = await ok(t.get(t.bob, q));
    for (const d of v.items ?? []) {
      const m = String((d.message as Json).id);
      // No duplicates.
      expect(seen.has(m)).toBe(false);
      seen.add(m);
    }
    // New arrivals between pages don't disturb the older enumeration.
    if (page === 1) await t.sent(t.alex, { chat: "#ops", body: "late %developer" });
    if (typeof v.next !== "string") break;
    cursor = v.next;
  }
  for (const m of sent) expect(seen.has(m)).toBe(true);
  await expectError(await t.get(t.bob, "/v1/inbox?cursor=***"), 400, "request.invalid");
});

test("inbox paging survives time running against seq", async () => {
  const t = await team();
  const [labId, bobLab] = await lab(t);
  const shop = getProjectDb(t.srv.state.projects, t.pid);
  const bobShop = principalByName(shop, "bob")?.id ?? "";
  /** A message straight into the store with a chosen time. */
  const put = (project: string, recipient: string, at: number) => {
    const pdb = getProjectDb(t.srv.state.projects, project);
    const alex = principalByName(pdb, "alex")?.id ?? "";
    const m = ulid();
    sendMessage(
      pdb,
      {
        id: m,
        chat_kind: "group",
        chat_id: project,
        thread_id: m,
        reply_to: null,
        sender_id: alex,
        kind: "text",
        body: `at ${at}`,
        selectors: "{}",
        refs: null,
        hops: 0,
        priority: "normal",
        deliver_by: null,
        created_at: at,
        session_id: null,
        attachments: [],
        expires_at: null,
        collect_until: null,
        remote_targets: [],
        directory: null,
        authority: null,
      },
      [],
      [{ principal_id: recipient, attention: "wake", reason: "dm" }],
    );
    return m;
  };
  // shop: seq 1 at t=300, then seq 2 at t=100 (a clock step back); lab: t=200.
  const now = t.srv.clock.nowMs();
  const want = new Set([
    put(t.pid, bobShop, now + 300),
    put(t.pid, bobShop, now + 100),
    put(labId, bobLab, now + 200),
  ]);
  const seen = new Set<string>();
  let q = "/v1/inbox?limit=2";
  for (;;) {
    const v = await ok(t.get(t.bob, q));
    for (const d of v.items ?? []) {
      const m = String((d.message as Json).id);
      expect(seen.has(m)).toBe(false);
      seen.add(m);
    }
    if (typeof v.next !== "string") break;
    q = `/v1/inbox?limit=2&cursor=${v.next}`;
  }
  // No delivery skipped.
  expect([...seen].sort()).toEqual([...want].sort());
});
