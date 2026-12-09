/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Batch intake of GitHub issues (no Rust counterpart): one poll hands in
// everything new in one call. The new Requests make one batch; the same
// issues handed in again make nothing. With grouping off the Requests are
// ordinary (an auto one is taken into Shaping); with it on they wait unsorted
// for the grouper and start no work.

import { expect, test } from "bun:test";
import { get, send } from "./board.ts";
import { machineOf, sessionOf } from "./catalog.ts";
import { ready } from "./runs.ts";
import { expectError } from "./support.ts";
import { call, type Json, ok, team } from "./team.ts";

const BATCH = "/v1/worker/projects/shop/repos/web/issues/batch";

const issue = (n: number, author = "Acme"): Json => ({
  number: n,
  title: `Issue ${n}`,
  text: "It is broken.",
  url: `https://github.com/acme/shop/issues/${n}`,
  author,
});

async function stand(grouping: boolean, auto = true) {
  const t = await team();
  await ready(t);
  await ok(
    send(t, "PUT", t.alex, "/repos/web/link", {
      github: "https://github.com/Acme/Shop",
      issues_intake: true,
      issues_auto: auto,
    }),
  );
  await ok(call(t.srv, "PUT", "/v1/projects/shop/settings/grouping", t.alex, { value: grouping }));
  const machine = await sessionOf(t.srv, await machineOf(t.srv, t.alex, 71));
  const hand = (issues: Json[]) => call(t.srv, "POST", BATCH, machine, { issues });
  const batches = async () => (await get(t, t.alex, "/issue-batches")).items as Json[];
  const requests = async () =>
    ((await get(t, t.alex, "/requests")).items as Json[]).filter((r) => r.issue_number != null);
  return { t, hand, batches, requests, machine };
}

test("one call with several issues makes one batch holding a Request per issue", async () => {
  const s = await stand(false);
  const r = await s.hand([issue(1), issue(2), issue(3)]);
  expect(r.status).toBe(201);
  const out = await ok(Promise.resolve(r));
  expect(out.created).toBe(3);
  expect(out.failed).toEqual([]);
  const b = await s.batches();
  expect(b).toHaveLength(1);
  expect(b[0]?.id).toBe(out.batch as string);
  expect((b[0]?.items as Json[]).map((i) => i.issue_number)).toEqual([1, 2, 3]);
  const reqs = await s.requests();
  expect(reqs).toHaveLength(3);
  expect((b[0]?.items as Json[]).map((i) => i.request_id).sort()).toEqual(
    reqs.map((x) => x.id as string).sort(),
  );
});

test("handing the same issues in again makes no Request and no batch entry; a later issue is a batch of its own", async () => {
  const s = await stand(false);
  await ok(Promise.resolve(await s.hand([issue(1), issue(2)])));
  const again = await s.hand([issue(1), issue(2)]);
  expect(again.status).toBe(200);
  const out = await ok(Promise.resolve(again));
  expect([out.batch, out.created]).toEqual([null, 0]);
  expect(await s.batches()).toHaveLength(1);
  expect(await s.requests()).toHaveLength(2);
  // One old and one new issue: the batch holds only the new one.
  await ok(Promise.resolve(await s.hand([issue(2), issue(3)])));
  const b = await s.batches();
  expect(b).toHaveLength(2);
  expect((b[0]?.items as Json[]).map((i) => i.issue_number)).toEqual([1, 2]);
  expect((b[1]?.items as Json[]).map((i) => i.issue_number)).toEqual([3]);
  expect(await s.requests()).toHaveLength(3);
});

test("grouping off: the Requests are ordinary, and an auto one starts as before", async () => {
  const s = await stand(false);
  await ok(Promise.resolve(await s.hand([issue(1)])));
  const b = await s.batches();
  expect(b[0]).toMatchObject({ grouping: false });
  expect((b[0]?.items as Json[])[0]?.state).toBe("ordinary");
  const [r] = await s.requests();
  expect(r?.state).toBe("shaping");
});

test("grouping on: the Requests wait unsorted in Inbox and start no work", async () => {
  const s = await stand(true);
  await ok(Promise.resolve(await s.hand([issue(1), issue(2, "stranger")])));
  const b = await s.batches();
  expect(b[0]).toMatchObject({ grouping: true });
  expect((b[0]?.items as Json[]).map((i) => i.state)).toEqual(["unsorted", "unsorted"]);
  const reqs = await s.requests();
  expect(reqs.map((r) => r.state)).toEqual(["inbox", "inbox"]);
});

test("an issue that is refused is named and does not hold back the others; intake off and non-admins are refused", async () => {
  const s = await stand(false);
  const r = await ok(Promise.resolve(await s.hand([issue(1), { ...issue(2), title: "" }])));
  expect(r.created).toBe(1);
  expect((r.failed as Json[]).map((f) => f.number)).toEqual([2]);
  await expectError(await s.hand([]), 400, "request.invalid");
  await ok(send(s.t, "PUT", s.t.alex, "/repos/web/link", { issues_intake: false }));
  await expectError(await s.hand([issue(5)]), 404, "address.not_found");
  const bob = await sessionOf(s.t.srv, await machineOf(s.t.srv, s.t.bob, 72));
  const denied = await call(s.t.srv, "POST", BATCH, bob, { issues: [issue(6)] });
  expect(denied.status).toBe(404);
});

test("a poll beyond 500 issues and beyond one message envelope is taken whole", async () => {
  const s = await stand(false, false);
  const text = "x".repeat(2000);
  const many = Array.from({ length: 600 }, (_, k) => ({ ...issue(k + 1), text }));
  const r = await s.hand(many);
  expect(r.status).toBe(201);
  const out = await ok(Promise.resolve(r));
  expect([out.created, out.failed]).toEqual([600, []]);
  expect(await s.batches()).toHaveLength(1);
  expect(await s.requests()).toHaveLength(600);
}, 60000);
