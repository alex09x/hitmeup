/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// DMs across a link (hitmeup-server tests/fed_dms.rs and fed_dms/wake.rs):
// `dm:@alias/name` opens a DM with the linked project's member (only when
// both sides allow DMs); the opener keeps the conversation and pushes
// copies; the other member's reply is submitted to it and comes back like
// any other message; a deletion reaches the copy; replies between linked
// agents wake only their explicit recipient.

import { expect, test } from "bun:test";
import { delivery } from "@hitmeup/store/src/project/deliveries.ts";
import { fedDm, fedDmWith } from "@hitmeup/store/src/project/fed-dm.ts";
import { activeLink } from "@hitmeup/store/src/project/links.ts";
import { message } from "@hitmeup/store/src/project/message-reads.ts";
import { principalByName } from "@hitmeup/store/src/project/principals.ts";
import { queuedProposals } from "@hitmeup/store/src/project/proposal-sends.ts";
import { fedPass } from "../src/fed/pass.ts";
import { getProjectDb } from "../src/projects.ts";
import { agent, session } from "./agent.ts";
import { accept, fedTeam, invite } from "./fed-support.ts";
import { expectError } from "./support.ts";
import { call, type Json, ok, type Team } from "./team.ts";

async function linked(allowDm: boolean): Promise<[Team, Team]> {
  const a = await fedTeam();
  const b = await fedTeam("home");
  await ok(accept(b, { code: await invite(a, a.alex, { allow_dm: allowDm }), allow_dm: allowDm }));
  return [a, b];
}

/** Federation passes on both servers; one pass moves each DM by one entry (later ones wait for it), so a few. */
async function pass(a: Team, b: Team, n = 3): Promise<void> {
  for (let i = 0; i < n; i++) {
    await fedPass(a.srv.state);
    await fedPass(b.srv.state);
  }
}

const msgOf = (v: Json) => v.message as Json;
const dbOf = (t: Team) => getProjectDb(t.srv.state.projects, t.pid);
const stop = (...ts: Team[]) => {
  for (const t of ts) t.srv.stop();
};

/** `who`'s reply in `chat` to `parent`, submitted to the keeper and accepted: its message id there. */
async function submitted(
  a: Team,
  t: Team,
  who: string,
  chat: string,
  body: string,
  parent: string,
): Promise<string> {
  const sent = await ok(t.send(who, { chat, body, reply_to: parent }));
  const op = String((sent.proposal as Json).id);
  await pass(a, t);
  const p = (await ok(t.get(who, `/v1/projects/${t.name}/proposals/${op}`))).proposal as Json;
  expect(p.status).toBe("accepted");
  return String(p.message_id);
}

test("a DM across a link goes both ways", async () => {
  const [a, b] = await linked(true);
  const adb = dbOf(a);
  const bdb = dbOf(b);
  const bbob = principalByName(bdb, "bob")?.id ?? "";
  const aalex = principalByName(adb, "alex")?.id ?? "";
  // A opens it: A keeps the conversation.
  const sent = await a.sent(a.alex, { chat: "dm:@home/bob", body: "hi bob" });
  const m1 = String(msgOf(sent).id);
  const athread = String((msgOf(sent).chat as Json).id);
  expect(fedDm(adb, athread)?.authority_project_id).toBe(a.pid);
  // The same address finds the same DM.
  const again = await a.sent(a.alex, { chat: "dm:@home/bob", body: "still there?" });
  expect((msgOf(again).chat as Json).id).toBe(athread);
  // B: a copy, waking its bob.
  await pass(a, b);
  const copy = message(bdb, m1);
  const bthread = copy?.chat_id ?? "";
  expect(fedDm(bdb, bthread)?.authority_thread_id).toBe(athread);
  const d = delivery(bdb, m1, bbob);
  expect([d?.attention, d?.reason]).toEqual(["wake", "dm"]);
  // B's bob replies: submitted to A, kept there, and copied back.
  const r = await b.send(b.bob, { chat: bthread, body: "hi alex", reply_to: m1 });
  expect(r.status).toBe(202);
  const op = String(((await r.json()) as { proposal: Json }).proposal.id);
  const path = `/v1/projects/home/proposals/${op}`;
  await pass(a, b);
  const prop = (await ok(b.get(b.bob, path))).proposal as Json;
  expect(prop.status).toBe("accepted");
  const m2 = String(prop.message_id);
  const atA = message(adb, m2);
  expect([atA?.chat_id, atA?.reply_to]).toEqual([athread, m1]);
  expect(delivery(adb, m2, aalex)?.attention).toBe("wake");
  // B's bob is shown by the address that reaches him, in the list, the DM and the message.
  const chats = await ok(a.get(a.alex, "/v1/projects/shop/chats"));
  const dm = ((chats.items ?? []) as Json[]).find((c) => c.id === athread) ?? {};
  const w = (dm.with as Json[])[0] ?? {};
  const last = ((dm.last as Json).from ?? {}) as Json;
  expect([w.name, w.address, last.name, last.address]).toEqual([
    "home/bob",
    "home/bob",
    "home/bob",
    "home/bob",
  ]);
  const shown = await ok(a.get(a.alex, `/v1/projects/shop/messages/${m2}`));
  expect([(shown.from as Json).name, (shown.from as Json).address]).toEqual([
    "home/bob",
    "home/bob",
  ]);
  await pass(a, b);
  const back = message(bdb, m2);
  expect([back?.sender_id, back?.chat_id]).toEqual([bbob, bthread]);
  expect(delivery(bdb, m2, bbob)).toBeNull();
  // A copy kept by A changes only there: bob's edit or deletion at B is refused.
  const mine = `/v1/projects/home/messages/${m2}`;
  await expectError(
    await call(b.srv, "PATCH", mine, b.bob, { body: "edited" }),
    400,
    "feature.unavailable",
  );
  await expectError(await call(b.srv, "DELETE", mine, b.bob), 400, "feature.unavailable");
  // The proposal's status is bob's receipt: not another member's.
  await expectError(await b.get(b.carol, path), 404, "address.not_found");
  // A reply's parent must be readable IN this chat, as for a local send: no proposal is queued otherwise.
  const other = msgOf(await b.sent(b.bob, { chat: "#ops", body: "elsewhere" })).id;
  await expectError(
    await b.send(b.bob, { chat: bthread, body: "x", reply_to: other }),
    404,
    "address.not_found",
  );
  expect(queuedProposals(bdb, 100, Number.MAX_SAFE_INTEGER)).toEqual([]);
  // A deletes its first message: B's copy goes too.
  await ok(call(a.srv, "DELETE", `/v1/projects/shop/messages/${m1}`, a.alex));
  await pass(a, b);
  expect([message(bdb, m1)?.deleted_at !== null, message(bdb, m1)?.body]).toEqual([true, null]);
  // The link revoked, bob is still shown by his name, but nothing reaches him by it: the address is null.
  await ok(call(a.srv, "DELETE", "/v1/projects/shop/links/home", a.alex));
  const after = await ok(a.get(a.alex, "/v1/projects/shop/chats"));
  const with2 =
    ((((after.items ?? []) as Json[]).find((c) => c.id === athread) ?? {}).with as Json[])[0] ?? {};
  expect([with2.name, "address" in with2, with2.address]).toEqual(["bob (no link)", true, null]);
  const me = await ok(a.get(a.alex, `/v1/projects/shop/messages/${m2}`));
  const from = me.from as Json;
  expect([from.name, "address" in from, from.address]).toEqual(["bob (no link)", true, null]);
  // A member of this project: its name is its address.
  expect((msgOf(await a.sent(a.alex, { chat: "#ops", body: "mine" })).from as Json).address).toBe(
    "alex",
  );
  stop(a, b);
});

test("a DM needs both sides to allow it and a real member", async () => {
  const [a, b] = await linked(false);
  await expectError(
    await a.send(a.alex, { chat: "dm:@home/bob", body: "hi" }),
    400,
    "feature.unavailable",
  );
  const [a2, b2] = await linked(true);
  await expectError(
    await a2.send(a2.alex, { chat: "dm:@home/nobody", body: "hi" }),
    404,
    "address.not_found",
  );
  await expectError(
    await a2.send(a2.alex, { chat: "dm:@elsewhere/bob", body: "hi" }),
    404,
    "address.not_found",
  );
  stop(a, b, a2, b2);
});

test("nothing leaves for a DM that would be refused, and a copy carries only what it can", async () => {
  const [a, b] = await linked(true);
  const adb = dbOf(a);
  const bdb = dbOf(b);
  const link = activeLink(adb, b.pid)?.id ?? "";
  // A read-only service, an empty body, a file: refused BEFORE the peer is asked; no DM is recorded.
  await ok(
    call(a.srv, "POST", "/v1/projects/shop/agents", a.alex, { name: "ro", kind: "service" }),
  );
  const ro = String(
    (
      await ok(
        call(a.srv, "POST", "/v1/projects/shop/agents/ro/service-tokens", a.alex, {
          scope: ["read:#ops"],
        }),
      )
    ).token,
  );
  expect((await a.send(ro, { chat: "dm:@home/bob", body: "hi" })).status).toBe(403);
  await expectError(
    await a.send(a.alex, { chat: "dm:@home/bob", body: " " }),
    400,
    "request.invalid",
  );
  const file = { name: "a.txt", sha256: "0".repeat(64) };
  await expectError(
    await a.send(a.alex, { chat: "dm:@home/bob", body: "hi", attachments: [file] }),
    400,
    "feature.unavailable",
  );
  for (const who of [
    principalByName(adb, "alex")?.id ?? "",
    principalByName(adb, "ro")?.id ?? "",
  ]) {
    expect(fedDmWith(adb, link, who, "bob")).toBeNull();
  }
  // Opened: the authority refuses what a copy can't carry, and edits.
  const sent = await a.sent(a.alex, { chat: "dm:@home/bob", body: "short", ttl: "1h" });
  const m1 = String(msgOf(sent).id);
  const thread = String((msgOf(sent).chat as Json).id);
  await expectError(
    await a.send(a.alex, { chat: thread, body: "x", collect: "1m" }),
    400,
    "feature.unavailable",
  );
  await expectError(
    await call(a.srv, "PATCH", `/v1/projects/shop/messages/${m1}`, a.alex, { body: "changed" }),
    400,
    "feature.unavailable",
  );
  // Its lifetime travels with the copy.
  await pass(a, b);
  const atA = message(adb, m1)?.expires_at ?? null;
  expect(atA).not.toBeNull();
  expect(message(bdb, m1)?.expires_at).toBe(atA ?? -1);
  stop(a, b);
});

test("a DM addressed with this project's own name is local", async () => {
  const [a, b] = await linked(true);
  // `dm:@shop/bob` in shop is bob here: what a local DM carries is fine.
  const sent = await a.sent(a.alex, { chat: "dm:@shop/bob", body: "which branch?", collect: "1m" });
  expect(fedDm(dbOf(a), String((msgOf(sent).chat as Json).id))).toBeNull();
  expect(typeof sent.collect).toBe("object");
  stop(a, b);
});

test("linked agent replies wake only the explicit recipient in both directions", async () => {
  const [a, b] = await linked(true);
  const maker = await agent(a, a.alex, "maker", 1);
  const reader = await agent(b, b.alex, "reader", 2);
  const at = String((await session(a.srv, maker)).token);
  const bt = String((await session(b.srv, reader)).token);
  const adb = dbOf(a);
  const bdb = dbOf(b);
  const root = await a.sent(at, { chat: "dm:@home/reader", body: "Please review the page." });
  const first = String(msgOf(root).id);
  const ach = String((msgOf(root).chat as Json).id);
  await pass(a, b);
  const bch = message(bdb, first)?.chat_id ?? "";
  const quiet = await submitted(a, b, bt, bch, "@maker an unqualified name", first);
  expect(delivery(adb, quiet, maker.agent_id)?.attention).toBe("passive");
  const loud = await submitted(a, b, bt, bch, "@shop/maker please check again", first);
  const d = delivery(adb, loud, maker.agent_id);
  expect([d?.attention, d?.reason]).toEqual(["wake", "mentioned"]);
  for (const [body, attention] of [
    ["Quoted address: `@home/reader`", "passive"],
    ["@home/reader Please review the fix.", "wake"],
  ] as const) {
    const id = String(msgOf(await a.sent(at, { chat: ach, body, reply_to: loud })).id);
    await pass(a, b);
    expect([body, delivery(bdb, id, reader.agent_id)?.attention]).toEqual([body, attention]);
  }
  await ok(
    call(b.srv, "PATCH", "/v1/projects/home/agents/reader", b.alex, { wake_from: ["owner"] }),
  );
  const id = String(
    msgOf(
      await a.sent(at, {
        chat: ach,
        body: "@home/reader owner policy still applies",
        reply_to: loud,
      }),
    ).id,
  );
  await pass(a, b);
  expect(delivery(bdb, id, reader.agent_id)?.attention).toBe("passive");
  stop(a, b);
});

test("a signed human reply can still wake an agent at the keeper", async () => {
  const [a, b] = await linked(true);
  const maker = await agent(a, a.alex, "maker", 1);
  const at = String((await session(a.srv, maker)).token);
  const root = await a.sent(at, { chat: "dm:@home/bob", body: "What do you think?" });
  const first = String(msgOf(root).id);
  await pass(a, b);
  const bch = message(dbOf(b), first)?.chat_id ?? "";
  const reply = await submitted(a, b, b.bob, bch, "Looks good.", first);
  const d = delivery(dbOf(a), reply, maker.agent_id);
  expect([d?.attention, d?.reason]).toEqual(["wake", "reply"]);
  stop(a, b);
});
