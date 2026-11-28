/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Replicas of shared groups (hitmeup-server tests/replica.rs and the unit
// tests of fed/replica_tests.rs, fed/admission.rs and
// fed/replica_seats_tests.rs' acknowledgment check): what a page must hold
// to be applied, and two servers where the replica goes offline and catches
// up from the owner's log when it comes back.

import { expect, test } from "bun:test";
import { canonicalJson } from "@hitmeup/proto";
import { delivery } from "@hitmeup/store/src/project/deliveries.ts";
import { sharedGroup } from "@hitmeup/store/src/project/group-log.ts";
import { groupByName } from "@hitmeup/store/src/project/groups.ts";
import { message } from "@hitmeup/store/src/project/message-reads.ts";
import { principal, principalByName } from "@hitmeup/store/src/project/principals.ts";
import type { ReplicaGroup } from "@hitmeup/store/src/project/replica.ts";
import { replicaOf } from "@hitmeup/store/src/project/replica.ts";
import { applyPage, type Incoming } from "@hitmeup/store/src/project/replica-apply.ts";
import { publicOf, signWith } from "../src/ed25519.ts";
import { fenceOf } from "../src/fed/admission.ts";
import { fedPass } from "../src/fed/pass.ts";
import { entries } from "../src/fed/replica.ts";
import { acknowledged } from "../src/fed/replica-seats.ts";
import { getProjectDb } from "../src/projects.ts";
import { accept, fedTeam, invite, listenFed } from "./fed-support.ts";
import { type TestServer, testServer } from "./support.ts";
import { call, type Json, ok } from "./team.ts";

const replica = (): ReplicaGroup => ({
  owner_project_id: "O",
  group_id: "G",
  link_id: "L",
  local_group_id: "X",
  epoch: 1,
  watermark: 0,
});

const full = (gseq: number, epoch: number) => ({
  gseq,
  epoch,
  event_id: `E${gseq}`,
  kind: "message.created",
  message_id: "M",
  original_digest: "d",
  body: "{}",
});

const page = (after: number, until: number, head: number, list: unknown[]) => ({
  after,
  until,
  head,
  entries: list,
});
const seed = (b: number) => new Uint8Array(32).fill(b);
const pinned = (): [string, Uint8Array][] => [["k1", publicOf(seed(7))]];

/** A redacted entry at `gseq`, its header for `epoch`, signed with `s`. */
function redacted(gseq: number, epoch: number, s: Uint8Array) {
  const header = canonicalJson({
    authority: "O",
    group_id: "G",
    gseq,
    epoch,
    event_id: `E${gseq}`,
    kind: "message.deleted",
    message_id: "M",
    original_digest: "d",
    sender: { project_id: "O", principal_id: "S" },
    message_created_at: 10,
    reason: "expired",
  });
  return { gseq, header, header_sig: Buffer.from(signWith(s, header)).toString("base64") };
}

const refused = (f: () => unknown) => {
  try {
    f();
    return false;
  } catch {
    return true;
  }
};

test("a page within its bounds is taken", () => {
  const got = entries(page(0, 2, 5, [full(1, 1), full(2, 1)]), replica(), 1, pinned());
  expect(got.map((e) => e.gseq)).toEqual([1, 2]);
  expect(got[0]?.body).toBe("{}");
  expect(entries(page(3, 3, 3, []), replica(), 1, pinned())).toEqual([]);
});

test("a page out of its bounds is refused", () => {
  const bad = [
    { after: 0, until: 1, head: 1 },
    page(0, 2, 1, [full(1, 1), full(2, 1)]),
    page(2, 1, 5, []),
    page(0, 3, 5, [full(1, 1), full(2, 1)]),
    page(0, 1, 5, [full(1, 1), full(2, 1)]),
    page(0, 2, 5, [full(1, 1), full(3, 1)]),
    page(0, 2, 5, [full(2, 1), full(1, 1)]),
    page(1, 2, 5, [full(1, 1)]),
    { after: 0, head: 1, entries: [full(1, 1)] },
  ];
  for (const p of bad)
    expect([p, refused(() => entries(p, replica(), 1, pinned()))]).toEqual([p, true]);
  const many = Array.from({ length: 201 }, (_, i) => full(i + 1, 1));
  expect(refused(() => entries(page(0, 201, 201, many), replica(), 1, pinned()))).toBe(true);
});

test("every entry must be of the page epoch", () => {
  expect(
    refused(() => entries(page(0, 2, 2, [full(1, 1), full(2, 2)]), replica(), 1, pinned())),
  ).toBe(true);
  expect(
    refused(() => entries(page(0, 1, 1, [redacted(1, 2, seed(7))]), replica(), 1, pinned())),
  ).toBe(true);
});

test("a redacted header must be the owner's for this position", () => {
  const got = entries(page(0, 1, 1, [redacted(1, 1, seed(7))]), replica(), 1, pinned());
  expect([
    got[0]?.body,
    got[0]?.redaction_reason,
    got[0]?.sender,
    got[0]?.message_created_at,
  ]).toEqual([null, "expired", ["O", "S"], 10]);
  // Signed by another key; or a header of position 1 put at position 2.
  expect(
    refused(() => entries(page(0, 1, 1, [redacted(1, 1, seed(8))]), replica(), 1, pinned())),
  ).toBe(true);
  const moved = { ...redacted(1, 1, seed(7)), gseq: 2 };
  expect(refused(() => entries(page(1, 2, 2, [moved]), replica(), 1, pinned()))).toBe(true);
});

test("only a fence and an acknowledgment for this group and link count", () => {
  const good = { project_id: "O", group_id: "G", link_id: "OL", epoch: 1, head: 7, at: 5 };
  expect(fenceOf(good, replica(), "OL")).toEqual([1, 7]);
  for (const [k, v] of [
    ["project_id", "P"],
    ["group_id", "G2"],
    ["link_id", "OL2"],
    ["epoch", 0],
    ["head", -1],
    ["head", null],
  ] as const) {
    expect([k, refused(() => fenceOf({ ...good, [k]: v }, replica(), "OL"))]).toEqual([k, true]);
  }
  const ack = { project_id: "O", group_id: "G", link_id: "OL", epoch: 3, digest: "d", gen: 2 };
  expect(acknowledged(ack, replica(), "OL", 3, "d")).toBe(2);
  expect(acknowledged({ ...ack, gen: 0 }, replica(), "OL", 3, "d")).toBe(0);
  for (const [k, v] of [
    ["epoch", 4],
    ["digest", "e"],
    ["link_id", "X"],
    ["gen", -1],
    ["gen", null],
  ] as const) {
    expect([k, refused(() => acknowledged({ ...ack, [k]: v }, replica(), "OL", 3, "d"))]).toEqual([
      k,
      true,
    ]);
  }
});

/** The bodies of local group `gid` as `token` sees them, oldest first. */
async function bodies(srv: TestServer, token: string, gid: string): Promise<string[]> {
  const v = await ok(call(srv, "GET", `/v1/projects/shop/chats/${gid}/messages`, token));
  return ((v.items ?? []) as Json[])
    .map((m) => [Number(m.seq ?? 0), String(m.body ?? "")] as const)
    .sort((x, y) => x[0] - y[0])
    .map(([, b]) => b);
}

test("an offline replica catches up from the owner", async () => {
  const a = await fedTeam();
  const b = await fedTeam();
  await ok(accept(b, { code: await invite(a, a.alex, { share: ["#ops"] }) }));
  const adb = getProjectDb(a.srv.state.projects, a.pid);
  const ops = groupByName(adb, "ops")?.id ?? "";
  // B shows A's #ops as its local group shop-2-ops (A is "shop" here too), with B's admin in it.
  let bdb = getProjectDb(b.srv.state.projects, b.pid);
  const local = groupByName(bdb, "shop-2-ops")?.id;
  if (local === undefined) throw new Error("the replica group");
  const r = replicaOf(bdb, local);
  expect([r?.owner_project_id, r?.group_id]).toEqual([a.pid, ops]);

  const m1 = String(
    ((await a.sent(a.alex, { chat: "#ops", body: "hello from A" })).message as Json).id,
  );
  await fedPass(b.srv.state);
  expect(await bodies(b.srv, b.alex, local)).toEqual(["hello from A"]);
  // B's copy keeps A's id; it is a passive delivery for B's admin.
  expect(message(bdb, m1)).not.toBeNull();
  expect(delivery(bdb, m1, principalByName(bdb, "alex")?.id ?? "")?.attention).toBe("passive");
  // A post into a replica is a proposal to the owner: only with a seat the owner granted (none here).
  expect((await b.send(b.alex, { chat: "#shop-2-ops", body: "hi" })).status).toBe(403);

  // B goes offline.
  const dir = b.srv.state.config.data_dir;
  b.srv.stop();
  const m2 = String(
    ((await a.sent(a.alex, { chat: "#ops", body: "two (deleted)" })).message as Json).id,
  );
  await a.sent(a.alex, { chat: "#ops", body: "three" });
  await ok(call(a.srv, "DELETE", `/v1/projects/shop/messages/${m2}`, a.alex));
  const head = sharedGroup(adb, ops)?.head ?? 0;
  // The directory, then three creations and a deletion.
  expect(head).toBe(5);

  // Back: it catches up from the log, in order.
  const b2 = testServer(dir, b.srv.clock);
  listenFed(b2);
  bdb = getProjectDb(b2.state.projects, b.pid);
  await fedPass(b2.state);
  expect(replicaOf(bdb, local)?.watermark).toBe(head);
  expect((await bodies(b2, b.alex, local)).filter((x) => x !== "")).toEqual([
    "hello from A",
    "three",
  ]);
  // Created and deleted while away: a tombstone at its place (the header's sender and time), never its text.
  const t = message(bdb, m2);
  expect(t !== null && t.deleted_at !== null && t.body === null).toBe(true);
  const asender = message(adb, m2)?.sender_id;
  const rs = principal(bdb, t?.sender_id ?? "");
  expect([rs?.kind, rs?.name]).toEqual(["remote", `${a.pid}/${asender}`]);

  // A page that skips a position, or contradicts one, is refused.
  const rr = replicaOf(bdb, local);
  if (rr === null) throw new Error("no replica");
  const g = { owner: rr.owner_project_id, gid: rr.group_id };
  const entry = (gseq: number, event: string, kind: string, digest: string): Incoming => ({
    gseq,
    event_id: event,
    kind,
    message_id: null,
    original_digest: digest,
    body: null,
    sender: null,
    message_created_at: null,
    redaction_reason: null,
    proposal: null,
  });
  expect(
    refused(() =>
      applyPage(bdb, rr.link_id, g, rr.epoch, [entry(head + 2, "E", "message.deleted", "x")], 0),
    ),
  ).toBe(true);
  expect(
    refused(() =>
      applyPage(bdb, rr.link_id, g, rr.epoch, [entry(1, "OTHER", "message.created", "y")], 0),
    ),
  ).toBe(true);
  a.srv.stop();
  b2.stop();
});
