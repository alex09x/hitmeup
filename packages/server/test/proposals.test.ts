/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Posting into another project's group (hitmeup-server tests/proposals.rs
// and the unit test of fed/proposals.rs): a seated member's post at the
// replica is a proposal; the owner checks the seat again, posts it as that
// member, and it returns to the replica through the log with its own member
// as the sender. The op id is the owner's idempotency key; a stale grant is
// refused with a signed answer.

import { expect, test } from "bun:test";
import { ulid } from "@hitmeup/proto";
import { delivery } from "@hitmeup/store/src/project/deliveries.ts";
import { fedKeyCurrent } from "@hitmeup/store/src/project/fed-keys.ts";
import { replicaSeatGrant } from "@hitmeup/store/src/project/group-directory.ts";
import { groupEvents } from "@hitmeup/store/src/project/group-log.ts";
import { groupByName } from "@hitmeup/store/src/project/groups.ts";
import { activeLink } from "@hitmeup/store/src/project/links.ts";
import { message } from "@hitmeup/store/src/project/message-reads.ts";
import { principal, principalByName } from "@hitmeup/store/src/project/principals.ts";
import type { Proposal } from "@hitmeup/store/src/project/proposals.ts";
import { fedPass } from "../src/fed/pass.ts";
import { outcomeOf } from "../src/fed/proposals.ts";
import { getProjectDb } from "../src/projects.ts";
import { accept, fed, fedTeam, invite } from "./fed-support.ts";
import { expectError } from "./support.ts";
import { call, type Json, ok, type Team } from "./team.ts";

async function pass(a: Team, b: Team, n = 1): Promise<void> {
  for (let i = 0; i < n; i++) {
    await fedPass(b.srv.state);
    await fedPass(a.srv.state);
  }
}

/** shop (A) shares #ops with home (B); B's bob is seated there. */
async function seated(): Promise<[Team, Team, string, string]> {
  const a = await fedTeam();
  const b = await fedTeam("home");
  await ok(accept(b, { code: await invite(a, a.alex, { share: ["#ops"] }) }));
  await b.join("shop-ops", "bob", "member");
  await ok(
    call(a.srv, "POST", "/v1/projects/shop/links/home/seats", a.alex, {
      group: "#ops",
      max_seats: 5,
    }),
  );
  const bdb = getProjectDb(b.srv.state.projects, b.pid);
  const local = groupByName(bdb, "shop-ops")?.id ?? "";
  const bbob = principalByName(bdb, "bob")?.id ?? "";
  for (let i = 0; i < 4 && replicaSeatGrant(bdb, local, bbob) === null; i++) await pass(a, b);
  expect(replicaSeatGrant(bdb, local, bbob)).not.toBeNull();
  const ops = groupByName(getProjectDb(a.srv.state.projects, a.pid), "ops")?.id ?? "";
  return [a, b, local, ops];
}

const proposalOf = (b: Team, op: string) =>
  ok(b.get(b.bob, `/v1/projects/home/proposals/${op}`)).then((v) => v.proposal as Json);

test("only the answer for this proposal settles it", () => {
  const p = {
    op_id: "01JOP00000000000000000000A",
    owner_project_id: "O",
    group_id: "G",
    link_id: "L",
    chat: "group",
  } as Proposal;
  const good = {
    project_id: "O",
    group_id: "G",
    link_id: "OL",
    op_id: "01JOP00000000000000000000A",
    status: "accepted",
    message_id: "01JMSG0000000000000000000A",
    gseq: 7,
  };
  expect(outcomeOf(good, p, "OL")).toEqual({
    accepted: { message_id: "01JMSG0000000000000000000A", gseq: 7 },
  });
  expect(outcomeOf({ ...good, status: "refused", reason: "no seat" }, p, "OL")).toEqual({
    refused: "no seat",
  });
  for (const [k, v] of [
    ["op_id", "01JOP00000000000000000000B"],
    ["link_id", "OL2"],
    ["group_id", "G2"],
    ["project_id", "P"],
    ["status", "maybe"],
    ["message_id", "../x"],
    ["gseq", 0],
  ] as const) {
    let thrown = false;
    try {
      outcomeOf({ ...good, [k]: v }, p, "OL");
    } catch {
      thrown = true;
    }
    expect([k, thrown]).toEqual([k, true]);
  }
});

test("a seated member's post is proposed, accepted and comes back", async () => {
  const [a, b, local, ops] = await seated();
  const adb = getProjectDb(a.srv.state.projects, a.pid);
  const bdb = getProjectDb(b.srv.state.projects, b.pid);
  const r = await b.send(b.bob, { chat: "#shop-ops", body: "@alex please review" });
  expect(r.status).toBe(202);
  const v = (await r.json()) as { proposal: Json };
  const op = String(v.proposal.id);
  expect(v.proposal.status).toBe("queued");
  await pass(a, b);
  const st8 = await proposalOf(b, op);
  expect(st8.status).toBe("accepted");
  const m = String(st8.message_id);
  // At the owner: from home's bob; its mention wakes the owner's alex.
  const msg = message(adb, m);
  expect(msg?.chat_id).toBe(ops);
  // Its log entry names the proposal (B matches its own operation by it).
  const created = groupEvents(adb, ops, 0, 100).find(
    (e) => e.kind === "message.created" && e.message_id === m,
  );
  expect(created?.proposal).toBe(op);
  expect(created?.body).toContain(`"proposal":"${op}"`);
  const sender = principal(adb, msg?.sender_id ?? "");
  const bbob = principalByName(bdb, "bob")?.id ?? "";
  expect([sender?.kind, sender?.name]).toEqual(["remote", `${b.pid}/${bbob}`]);
  const d = delivery(adb, m, principalByName(adb, "alex")?.id ?? "");
  expect([d?.attention, d?.reason]).toEqual(["wake", "mentioned"]);
  // Back at the replica: the copy, sent by B's own bob.
  await fedPass(b.srv.state);
  const copy = message(bdb, m);
  expect([copy?.sender_id, copy?.chat_id]).toEqual([bbob, local]);
  expect(delivery(bdb, m, bbob)).toBeNull();
  // The owner's alex replies: B's bob is woken by it.
  const reply = String(
    ((await a.sent(a.alex, { chat: "#ops", body: "done", reply_to: m })).message as Json).id,
  );
  await fedPass(b.srv.state);
  const d2 = delivery(bdb, reply, bbob);
  expect([d2?.attention, d2?.reason]).toEqual(["wake", "reply"]);
  // B's bob replies in the thread: the owner keeps the thread.
  const r2 = await b.send(b.bob, { chat: "#shop-ops", body: "thanks", reply_to: reply });
  const op2 = String(((await r2.json()) as { proposal: Json }).proposal.id);
  await pass(a, b);
  const p2 = await proposalOf(b, op2);
  expect(p2.status).toBe("accepted");
  expect(message(adb, String(p2.message_id))?.thread_id).toBe(m);
  a.srv.stop();
  b.srv.stop();
});

test("what a proposal may not carry or claim", async () => {
  const [a, b, local, ops] = await seated();
  // Only text and a reply; and only a granted seat posts.
  await expectError(
    await b.send(b.bob, { chat: "#shop-ops", body: "x", ttl: "1h" }),
    400,
    "feature.unavailable",
  );
  await expectError(
    await b.send(b.alex, { chat: "#shop-ops", body: "x", priority: "urgent" }),
    400,
    "request.invalid",
  );
  // A keyed retry is the same proposal.
  const keyed = async () => {
    const r = await b.srv.send("/v1/projects/home/messages", {
      method: "POST",
      headers: {
        "Hmu-Version": "1",
        "content-type": "application/json",
        "idempotency-key": "post-1",
        authorization: `Bearer ${b.bob}`,
      },
      body: JSON.stringify({ chat: "#shop-ops", body: "once" }),
    });
    expect(r.status).toBe(202);
    return (await r.json()) as { proposal: Json };
  };
  const [p1, p2] = [await keyed(), await keyed()];
  expect(p1.proposal.id).toBe(p2.proposal.id);
  // Direct calls, signed with B's key: a stale grant is refused with a signed answer; an op id answers a retry with the same message.
  const bdb = getProjectDb(b.srv.state.projects, b.pid);
  const bbob = principalByName(bdb, "bob")?.id ?? "";
  const k = fedKeyCurrent(bdb);
  if (k === null) throw new Error("no key");
  const what = `groups/${ops}/propose`;
  const answer = async (body: Json): Promise<Json> => {
    const r = await fed(a, what, body, k.key_id, k.secret);
    expect(r.status).toBe(200);
    return JSON.parse(String(((await r.json()) as Json).answer));
  };
  const grant = replicaSeatGrant(bdb, local, bbob);
  if (grant === null) throw new Error("no grant");
  const alink = activeLink(getProjectDb(a.srv.state.projects, a.pid), b.pid)?.id;
  const body = (op: string, g: number) => ({
    from: b.pid,
    link: alink,
    op_id: op,
    sender: bbob,
    grant_epoch: g,
    body: "hi",
  });
  expect((await answer(body(ulid(), grant + 5))).status).toBe("refused");
  const op = ulid();
  const first = await answer(body(op, grant));
  expect(first.status).toBe("accepted");
  expect((await answer(body(op, grant))).message_id).toBe(first.message_id);
  const posts = groupEvents(getProjectDb(a.srv.state.projects, a.pid), ops, 0, 100).filter(
    (e) => e.kind === "message.created" && (e.body ?? "").includes('"body":"hi"'),
  );
  expect(posts.length).toBe(1);
  // The same op id saying something else is refused.
  expect((await answer({ ...body(op, grant), body: "something else" })).status).toBe("refused");
  a.srv.stop();
  b.srv.stop();
});
