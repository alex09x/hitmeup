/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The event log of shared groups, at the owner (hitmeup-server
// tests/group_log.rs): a group shared by a link logs every message created,
// deleted or expired with the next gseq of ITS group (no gaps), keeps erased
// creations as redacted headers with their original digest, and queues each
// entry for the link.

import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { expireMessage } from "@hitmeup/store/src/project/edits.ts";
import {
  fedOutboxPending,
  type GroupEvent,
  groupEvents,
  sharedGroup,
} from "@hitmeup/store/src/project/group-log.ts";
import { groupByName } from "@hitmeup/store/src/project/groups.ts";
import { links } from "@hitmeup/store/src/project/links.ts";
import { principalByName } from "@hitmeup/store/src/project/principals.ts";
import { getProjectDb } from "../src/projects.ts";
import { closeDue } from "../src/routes/collections.ts";
import { accept, fedTeam, invite } from "./fed-support.ts";
import { call, type Json, ok, type Team } from "./team.ts";

const sha = (s: string | Uint8Array) => createHash("sha256").update(s).digest("hex");

async function send(t: Team, chat: string, extra: Json = {}): Promise<string> {
  const v = await t.sent(t.alex, { chat, body: `to ${chat}`, ...extra });
  return String((v.message as Json).id);
}

/** Two linked teams, A sharing `share` with B; A's project file. */
async function shared(share: string[], before?: (a: Team) => Promise<void>) {
  const [a, b] = [await fedTeam(), await fedTeam()];
  if (before !== undefined) await before(a);
  const code = await invite(a, a.alex, { share });
  await ok(accept(b, { code }));
  return { a, b, db: getProjectDb(a.srv.state.projects, a.pid) };
}

const gid = (db: ReturnType<typeof getProjectDb>, name: string) => groupByName(db, name)?.id ?? "";
const idOf = (db: ReturnType<typeof getProjectDb>, name: string) =>
  principalByName(db, name)?.id ?? "";
const close = (t: Team) =>
  closeDue(t.srv.db, t.srv.state.projects, t.srv.state.hub, t.srv.clock.nowMs(), 100);

test("a shared group logs creations, deletions and expiries", async () => {
  let before = "";
  const { a, db } = await shared(["#ops", "#dev"], async (a) => {
    await ok(
      call(a.srv, "POST", "/v1/projects/shop/groups", a.alex, { name: "dev", members: ["@bob"] }),
    );
    // Before any link: nothing is logged.
    before = await send(a, "#ops");
  });
  const [ops, dev] = [gid(db, "ops"), gid(db, "dev")];
  // Each group's directory comes first; no message from before the share.
  const msgs = (g: string): GroupEvent[] => {
    const all = groupEvents(db, g, 0, 100);
    const first = all[0];
    if (first !== undefined) expect([first.kind, first.gseq]).toEqual(["directory.changed", 1]);
    return all.filter((e) => e.kind !== "directory.changed");
  };
  expect(msgs(ops)).toEqual([]);
  const m1 = await send(a, "#ops");
  const m2 = await send(a, "#ops", { ttl: "1m" });
  const d1 = await send(a, "#dev");
  await send(a, "#all"); // not shared: not logged
  // Each group counts on its own.
  let log = msgs(ops);
  expect(log.map((e) => e.gseq)).toEqual([2, 3]);
  const dlog = msgs(dev);
  expect(dlog.map((e) => [e.gseq, e.message_id])).toEqual([[2, d1]]);
  for (const e of log) {
    expect(e.original_digest).toBe(sha(e.body ?? ""));
    expect([e.kind, e.epoch]).toEqual(["message.created", 1]);
  }
  const created1 = log[0] as GroupEvent;
  expect(created1.message_id).toBe(m1);
  // A deletion: its own gseq; the creation becomes a header.
  await ok(call(a.srv, "DELETE", `/v1/projects/shop/messages/${m1}`, a.alex));
  // An expiry, when the cleanup erases it: the same, reason expired.
  a.srv.clock.advance(120_000);
  expect(expireMessage(db, m2, a.srv.clock.nowMs())).toBe(true);
  // A message from before the share: deleted, logged without a creation.
  await ok(call(a.srv, "DELETE", `/v1/projects/shop/messages/${before}`, a.alex));
  // No gaps.
  expect(groupEvents(db, ops, 0, 100).map((e) => e.gseq)).toEqual([1, 2, 3, 4, 5, 6]);
  log = msgs(ops);
  const [c1, c2, del1, exp2, old] = log as [
    GroupEvent,
    GroupEvent,
    GroupEvent,
    GroupEvent,
    GroupEvent,
  ];
  expect([del1.kind, del1.creation_gseq]).toEqual(["message.deleted", 2]);
  expect(del1.body).toContain('"reason":"deleted"');
  expect([exp2.creation_gseq, exp2.message_id]).toEqual([3, m2]);
  expect(exp2.body).toContain('"reason":"expired"');
  expect([old.creation_gseq, old.message_id]).toEqual([null, before]);
  // Redacted headers: no payload, the same digest and event id.
  expect([c1.body, c1.redacted_by_gseq, c1.redaction_reason]).toEqual([null, 4, "deleted"]);
  expect([c1.original_digest, c1.event_id]).toEqual([created1.original_digest, created1.event_id]);
  expect([c2.body, c2.redacted_by_gseq]).toEqual([null, 5]);
  expect(sharedGroup(db, ops)).toEqual({ epoch: 1, head: 6 });
  // Each entry is queued for the link, in order.
  const link = links(db)[0]?.id ?? "";
  const queued = fedOutboxPending(db, 100)
    .filter((q) => q.group_id === ops)
    .map((q) => [q.link_id, q.gseq]);
  expect(queued).toEqual([1, 2, 3, 4, 5, 6].map((s) => [link, s]));
});

test("entries freeze the whole message and edits are versions", async () => {
  const { a, db } = await shared(["#ops"]);
  const ops = gid(db, "ops");
  const [bob, carol, alex] = [idOf(db, "bob"), idOf(db, "carol"), idOf(db, "alex")];
  // A file, a mention and a role notice.
  const bytes = new TextEncoder().encode("# build log\nall green\n");
  const file = sha(bytes);
  const up = await a.srv.send(`/v1/projects/shop/blobs/${file}`, {
    method: "PUT",
    headers: {
      "Hmu-Version": "1",
      "content-type": "text/markdown",
      "content-length": String(bytes.length),
      authorization: `Bearer ${a.alex}`,
    },
    body: bytes,
  });
  expect(up.ok).toBe(true);
  const m = await send(a, "#ops", {
    body: "@carol see the log",
    notify: "#ops[role=developer]",
    attachments: [{ name: "build.md", sha256: file }],
  });
  const e = groupEvents(db, ops, 0, 10)[1] as GroupEvent;
  const v = JSON.parse(e.body ?? "{}") as Json;
  expect((v.message as Json).id).toBe(m);
  // Frozen as resolved: the person mentioned and the role selector, each with the principals it reached.
  const mentions = v.mentions as Json[];
  expect(mentions).toContainEqual({
    kind: "principal",
    target: carol,
    principals: [{ project_id: a.pid, principal_id: carol }],
  });
  expect(mentions).toContainEqual({
    kind: "selector",
    target: "#ops[role=developer]",
    principals: [{ project_id: a.pid, principal_id: bob }],
  });
  expect(((v.files as Json[])[0] as Json).sha256).toBe(file);
  const targets = v.targets as Json[];
  const attention = (p: string) =>
    targets.find((x) => (x.principal as Json).principal_id === p)?.attention;
  expect([attention(carol), attention(bob)]).toEqual(["wake", "wake"]);
  // An edit: its own entry, after the creation (gseq 1 is the directory, 2 the creation).
  await ok(
    call(a.srv, "PATCH", `/v1/projects/shop/messages/${m}`, a.alex, {
      body: "@carol see the new log",
    }),
  );
  let log = groupEvents(db, ops, 0, 10);
  expect([log[2]?.kind, log[2]?.creation_gseq]).toEqual(["message.edited", 2]);
  expect(log[2]?.body).toContain("see the new log");
  const [dg1, dg2] = [log[1]?.original_digest, log[2]?.original_digest];
  // The deletion redacts the creation AND the edit; digests stay.
  await ok(call(a.srv, "DELETE", `/v1/projects/shop/messages/${m}`, a.alex));
  log = groupEvents(db, ops, 0, 10);
  expect(log.map((x) => x.gseq)).toEqual([1, 2, 3, 4]);
  expect(log[0]?.body).not.toBeNull();
  expect([log[1]?.body, log[1]?.redacted_by_gseq, log[2]?.body, log[2]?.redacted_by_gseq]).toEqual([
    null,
    4,
    null,
    4,
  ]);
  expect([log[1]?.original_digest, log[2]?.original_digest]).toEqual([dg1, dg2]);
  // A collection's digest: logged with its one target, the asker.
  await send(a, "#ops", { body: "@bob ready?", collect: "2m" });
  a.srv.clock.advance(3 * 60_000);
  expect(close(a)).toBe(1);
  const last = groupEvents(db, ops, 0, 10).at(-1) as GroupEvent;
  const d = JSON.parse(last.body ?? "{}") as Json;
  expect((d.message as Json).kind).toBe("digest");
  expect(d.targets).toEqual([
    { principal: { project_id: a.pid, principal_id: alex }, attention: "wake", reason: "digest" },
  ]);
});

test("retired deliveries are never frozen as targets", async () => {
  const { a, db } = await shared(["#ops"]);
  const ops = gid(db, "ops");
  await a.sent(a.bob, { chat: "#ops", body: "@carol ready?", collect: "2m" });
  await a.leave("ops", "bob");
  a.srv.clock.advance(3 * 60_000);
  expect(close(a)).toBe(1);
  await a.join("ops", "bob", "member");
  // The last message (bob's leaving and joining log directories too).
  const last = groupEvents(db, ops, 0, 20)
    .reverse()
    .find((e) => e.kind === "message.created") as GroupEvent;
  const v = JSON.parse(last.body ?? "{}") as Json;
  expect((v.message as Json).kind).toBe("digest");
  expect(v.targets).toEqual([]);
});
