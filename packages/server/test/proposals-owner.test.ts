/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The owner's side of posting through a link (hitmeup-server
// tests/proposals_owner.rs): a request is taken only over the link instance
// it was queued over; what allows it is checked again inside the send's
// transaction; the op id is bound to the target group; the content obeys
// the local rules (NFC body limit, hop limit), and a breach is a signed,
// permanent refusal.

import { expect, test } from "bun:test";
import { BODY_CHARS, ulid } from "@hitmeup/proto";
import { isKind } from "@hitmeup/store";
import type { Authority } from "@hitmeup/store/src/project/fed-authority.ts";
import { fedKeyCurrent } from "@hitmeup/store/src/project/fed-keys.ts";
import { replicaSeatGrant } from "@hitmeup/store/src/project/group-directory.ts";
import { groupEvents } from "@hitmeup/store/src/project/group-log.ts";
import { groupByName } from "@hitmeup/store/src/project/groups.ts";
import { activeLink } from "@hitmeup/store/src/project/links.ts";
import { type NewMessage, sendMessageOnce } from "@hitmeup/store/src/project/messages.ts";
import { principalByName } from "@hitmeup/store/src/project/principals.ts";
import { remotePrincipal } from "@hitmeup/store/src/project/proposals.ts";
import { seated as isSeated } from "@hitmeup/store/src/project/seat-reads.ts";
import { fedPass } from "../src/fed/pass.ts";
import { getProjectDb } from "../src/projects.ts";
import { accept, fed, fedTeam, invite } from "./fed-support.ts";
import { call, type Json, ok, type Team } from "./team.ts";

async function pass(a: Team, b: Team, n = 1): Promise<void> {
  for (let i = 0; i < n; i++) {
    await fedPass(b.srv.state);
    await fedPass(a.srv.state);
  }
}

/** shop (A) shares #ops and #dev with home (B); B's bob is seated in #ops. */
async function seated() {
  const a = await fedTeam();
  const b = await fedTeam("home");
  await ok(
    call(a.srv, "POST", "/v1/projects/shop/groups", a.alex, { name: "dev", members: ["@bob"] }),
  );
  await ok(accept(b, { code: await invite(a, a.alex, { share: ["#ops", "#dev"] }) }));
  await b.join("shop-ops", "bob", "member");
  await ok(
    call(a.srv, "POST", "/v1/projects/shop/links/home/seats", a.alex, {
      group: "#ops",
      max_seats: 5,
    }),
  );
  const bdb = getProjectDb(b.srv.state.projects, b.pid);
  const adb = getProjectDb(a.srv.state.projects, a.pid);
  const local = groupByName(bdb, "shop-ops")?.id ?? "";
  const bbob = principalByName(bdb, "bob")?.id ?? "";
  for (let i = 0; i < 4 && replicaSeatGrant(bdb, local, bbob) === null; i++) await pass(a, b);
  const grant = replicaSeatGrant(bdb, local, bbob);
  const k = fedKeyCurrent(bdb);
  if (grant === null || k === null) throw new Error("not seated");
  const ops = groupByName(adb, "ops")?.id ?? "";
  const dev = groupByName(adb, "dev")?.id ?? "";
  const link = () => activeLink(adb, b.pid)?.id ?? "";
  const body = (op: string, text: string): Json => ({
    from: b.pid,
    link: link(),
    op_id: op,
    sender: bbob,
    grant_epoch: grant,
    body: text,
  });
  const raw = (g: string, v: Json) => fed(a, `groups/${g}/propose`, v, k.key_id, k.secret);
  const answer = async (g: string, v: Json): Promise<Json> => {
    const r = await raw(g, v);
    expect(r.status).toBe(200);
    return JSON.parse(String(((await r.json()) as Json).answer));
  };
  const posts = (g: string, text: string) =>
    groupEvents(adb, g, 0, 1000).filter(
      (e) =>
        e.kind === "message.created" && (e.body ?? "").includes(`"body":${JSON.stringify(text)}`),
    ).length;
  return { a, b, adb, bdb, ops, dev, bbob, grant, link, body, raw, answer, posts };
}

const caps = { fanout: 100, inbox_wake: 100, urgent_reserve: 10, sender_rate: null };

function newMessage(
  chat: string,
  sender: string,
  body: string,
  hops: number,
  authority: Authority | null,
  at = 1,
): NewMessage {
  const id = ulid();
  return {
    id,
    thread_id: id,
    chat_kind: "group",
    chat_id: chat,
    reply_to: null,
    sender_id: sender,
    kind: "text",
    body,
    selectors: "{}",
    refs: null,
    hops,
    priority: "normal",
    deliver_by: null,
    created_at: at,
    session_id: null,
    attachments: [],
    expires_at: null,
    collect_until: null,
    remote_targets: [],
    directory: null,
    authority,
  };
}

test("a request from an earlier link instance is not taken after a relink", async () => {
  const s = await seated();
  // Made under the first instance, delayed past a revoke and a relink.
  const old = s.body(ulid(), "late");
  await ok(call(s.a.srv, "DELETE", `/v1/projects/shop/links/${s.b.pid}`, s.a.alex));
  await call(s.b.srv, "DELETE", `/v1/projects/home/links/${s.a.pid}`, s.b.alex);
  await ok(accept(s.b, { code: await invite(s.a, s.a.alex, { share: ["#ops"] }) }));
  expect(old.link).not.toBe(s.link());
  expect((await s.raw(s.ops, old)).status).toBe(404);
  expect(s.posts(s.ops, "late")).toBe(0);
  s.a.srv.stop();
  s.b.srv.stop();
});

test("what allows a post is checked again inside the send", async () => {
  const s = await seated();
  const member = remotePrincipal(s.adb, s.b.pid, s.bbob) ?? "";
  const link = s.link();
  const lost = (grant: number) => {
    const auth: Authority = {
      kind: "seat",
      link_id: link,
      grant,
      op: "01JP0P00000000000000000000",
    };
    try {
      sendMessageOnce(
        s.adb,
        newMessage(s.ops, member, "raced", 0, auth),
        [],
        [],
        caps,
        null,
        () => "",
      );
      return false;
    } catch (e) {
      return isKind(e, "authority_lost");
    }
  };
  // As if the seat changed after the route's checks: another grant.
  expect(lost(s.grant + 1)).toBe(true);
  // As if the link were revoked after them.
  await ok(call(s.a.srv, "DELETE", `/v1/projects/shop/links/${s.b.pid}`, s.a.alex));
  expect(lost(s.grant)).toBe(true);
  expect(s.posts(s.ops, "raced")).toBe(0);
  s.a.srv.stop();
  s.b.srv.stop();
});

test("an op id is bound to its group", async () => {
  const s = await seated();
  const op = ulid();
  const first = await s.answer(s.ops, s.body(op, "same"));
  expect(first.status).toBe("accepted");
  // The same op id and text into #dev, where bob holds no seat yet: never acknowledged as #ops's message.
  const other = await s.answer(s.dev, s.body(op, "same"));
  expect([other.status, other.group_id, other.message_id]).toEqual(["refused", s.dev, undefined]);
  // Seated in #dev as well: the op id still belongs to #ops.
  await s.b.join("shop-dev", "bob", "member");
  await ok(
    call(s.a.srv, "POST", "/v1/projects/shop/links/home/seats", s.a.alex, {
      group: "#dev",
      max_seats: 5,
    }),
  );
  const ldev = groupByName(s.bdb, "shop-dev")?.id ?? "";
  for (
    let i = 0;
    i < 4 &&
    !(isSeated(s.adb, s.link(), s.dev, s.bbob) && replicaSeatGrant(s.bdb, ldev, s.bbob) !== null);
    i++
  ) {
    await pass(s.a, s.b);
  }
  const again = await s.answer(s.dev, {
    ...s.body(op, "same"),
    grant_epoch: replicaSeatGrant(s.bdb, ldev, s.bbob),
  });
  expect(again.status).toBe("refused");
  expect([s.posts(s.ops, "same"), s.posts(s.dev, "same")]).toEqual([1, 0]);
  // The same op id into #ops still answers with its message.
  expect((await s.answer(s.ops, s.body(op, "same"))).message_id).toBe(first.message_id);
  s.a.srv.stop();
  s.b.srv.stop();
});

test("the owner applies the local body and hop limits with a signed refusal", async () => {
  const s = await seated();
  // NFC: a decomposed é is one character; the longest body fits, one more doesn't.
  expect((await s.answer(s.ops, s.body(ulid(), "é".repeat(BODY_CHARS)))).status).toBe("accepted");
  expect((await s.answer(s.ops, s.body(ulid(), "é".repeat(BODY_CHARS + 1)))).status).toBe(
    "refused",
  );
  // A reply whose chain would pass the hop limit.
  const alex = principalByName(s.adb, "alex")?.id ?? "";
  const parent = newMessage(s.ops, alex, "deep", 8, null, s.a.srv.clock.nowMs());
  sendMessageOnce(s.adb, parent, [], [], caps, null, () => "");
  const a = await s.answer(s.ops, { ...s.body(ulid(), "too deep"), reply_to: parent.id });
  expect(a.status).toBe("refused");
  expect(String(a.reason)).toContain("hop limit");
  expect(s.posts(s.ops, "too deep")).toBe(0);
  s.a.srv.stop();
  s.b.srv.stop();
});
