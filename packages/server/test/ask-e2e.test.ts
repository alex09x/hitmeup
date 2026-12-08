/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// End to end, on two projects linked on ONE server (their words go through
// the same signed federation path as two servers'): the ask makes a Request in
// B's Inbox marked from A; a message of each side shows on both sides in the
// same order and in the handoffs of both sides' agents; B's Request done frees
// A's Ticket with the commits and the thread; cancelled in B, withdrawn from A,
// link revoked and a repeated send each end as they should.

import { expect, test } from "bun:test";
import {
  count,
  exec,
  get,
  inboxCode,
  passes,
  path,
  post,
  SEND,
  said,
  sendAsk,
  T1,
  unsent,
} from "./ask-fed.ts";
import { agentsOfB, onePair, readyInB, runClaim, shapeClaim } from "./ask-one.ts";
import { linkOf } from "./fed-support.ts";
import { allowed } from "./runs.ts";
import { call, type Json, ok, type Team } from "./team.ts";

const SHA = "e".repeat(40);
const WORDS = ["Which version?", "v1, in a week."];

/** The texts of a handoff's thread. */
const texts = (h: Json): unknown[] => ((h.ask as Json).thread as Json[]).map((m) => m.text);

/** B's Request `code` has landed its Ticket `title` with `SHA` and is moved to `to`. */
async function finish(b: Team, code: string, to: string, note?: string): Promise<void> {
  exec(b, "UPDATE work_tickets SET state='done'");
  exec(b, "PRAGMA foreign_keys=OFF");
  exec(
    b,
    `INSERT INTO work_queue(ticket_id,accepted_rev,candidate_id,repo,url,branch,phase,head_sha)
      SELECT id,1,'none','r','u','main','done','${SHA}' FROM work_tickets`,
  );
  exec(b, "PRAGMA foreign_keys=ON");
  const rev = (await get(b, b.alex, `/requests/${code}`)).rev;
  await ok(post(b, b.alex, `/requests/${code}/move`, { to, if_rev: rev, note }));
}

/** A asks B (key `k`) and both sides deliver: B's Request code. */
async function asked(a: Team, b: Team, k = "k1"): Promise<[Json, string]> {
  const sent = await sendAsk(a, b, k);
  await passes([a, b]);
  return [sent.ask as Json, await inboxCode(b)];
}

test("the ask makes one Request in B's Inbox marked from A, however often it is sent", async () => {
  const { a, b } = await onePair();
  const [ask, code] = await asked(a, b);
  const request = await get(b, b.alex, `/requests/${code}`);
  expect(request.state).toBe("inbox");
  expect(request.title).toBe(SEND.title);
  expect(request.origin).toEqual({
    ask: ask.id,
    project: "shop",
    ticket: { name: "site#1", title: "Write the page" },
    asked_by: "alex",
    answer_lost: false,
  });
  // A waits for it: its Ticket is held and shows B's Request and state.
  const t = await get(a, a.alex, T1);
  expect(t.state).toBe("backlog");
  expect(t.ask).toMatchObject({ open: true, state: "inbox", waits_for: `shopb/${code}` });
  // The same command again and further passes: the same ask, still one Request.
  expect(((await sendAsk(a, b, "k1")).ask as Json).id).toBe(ask.id);
  await passes([a, b], 3);
  expect(count(b, "SELECT count(*) AS n FROM work_requests")).toBe(1);
  expect(count(a, "SELECT count(*) AS n FROM work_asks")).toBe(1);
  // Another ask from the Ticket while this one is open is refused, and makes nothing.
  const other = await post(a, a.alex, `${T1}/ask`, {
    ...SEND,
    project: b.pid,
    idempotency_key: "k2",
  });
  expect(other.status).toBeGreaterThanOrEqual(400);
  await passes([a, b]);
  expect(count(b, "SELECT count(*) AS n FROM work_requests")).toBe(1);
  expect(unsent(a) + unsent(b)).toBe(0);
  a.srv.stop();
});

test("both sides see the thread in one order and both sides' agents are told; done frees A's Ticket", async () => {
  const { a, b, profile, builderA } = await onePair();
  const listA = allowed(profile);
  const [ask, code] = await asked(a, b);
  // The Ticket is not taken into work while it waits.
  expect((await runClaim(a, builderA, "early", listA)).run).toBeNull();
  // One message from each side.
  await ok(post(a, a.alex, `${T1}/ask/thread`, { body: WORDS[0] }));
  await passes([a, b]);
  await ok(post(b, b.alex, `/requests/${code}/thread`, { body: WORDS[1] }));
  await passes([a, b]);
  const expected = [
    [WORDS[0], "alex", "shop", 1],
    [WORDS[1], "alex", "shopb", 2],
  ];
  expect(said(await get(a, a.alex, `${T1}/ask/thread`))).toEqual(expected);
  expect(said(await get(b, b.alex, `/requests/${code}/thread`))).toEqual(expected);
  expect(unsent(a) + unsent(b)).toBe(0);

  // B's planner is told where the Request comes from and the whole thread.
  const { planner, builder, list } = await agentsOfB(b);
  const shape = await shapeClaim(b, planner, "plan", list);
  expect((shape.request as Json).code).toBe(code);
  expect(shape.ask).toMatchObject({
    direction: "in",
    origin: { project: "shop", ticket: "site#1", title: "Write the page", asked_by: "alex" },
  });
  expect(texts(shape)).toEqual(WORDS);
  expect(((shape.ask as Json).thread as Json[]).map((m) => m.author_project)).toEqual([
    "shop",
    "shopb",
  ]);
  // The planner's Run ends; B's Request is built; a Run of its Ticket has the same.
  exec(b, "UPDATE work_shape_runs SET state='done'");
  await readyInB(b, code);
  const build = await runClaim(b, builder, "build", list);
  expect(build.ask).toMatchObject({ direction: "in", origin: { project: "shop" } });
  expect(texts(build)).toEqual(WORDS);
  expect(build.ask_out).toBeUndefined();
  await passes([a, b]);
  expect(((await get(a, a.alex, T1)).ask as Json).state).toBe("building");

  // B's Request is done: A's Ticket is Ready with the outcome.
  await finish(b, code, "done");
  await passes([a, b]);
  const t = await get(a, a.alex, T1);
  expect(t.state).toBe("ready");
  expect(t.ask).toMatchObject({
    id: ask.id,
    open: false,
    outcome: "done",
    commits: [{ title: "Add the route", sha: SHA }],
  });
  // The next Run of A's Ticket is told the outcome, the commits and the thread.
  const next = await runClaim(a, builderA, "next", listA);
  expect(next.ask).toMatchObject({
    direction: "out",
    outcome: "done",
    request: code,
    commits: [{ title: "Add the route", sha: SHA }],
  });
  expect(texts(next)).toEqual(WORDS);
  expect(((next.ask as Json).thread as Json[]).map((m) => m.position)).toEqual([1, 2]);
  expect(unsent(a) + unsent(b)).toBe(0);
  a.srv.stop();
});

test("cancelled in B: A's Ticket is Ready with the last note, told to its next Run", async () => {
  const { a, b, profile, builderA } = await onePair();
  const [, code] = await asked(a, b);
  await ok(post(b, b.alex, `/requests/${code}/thread`, { body: WORDS[1] }));
  const rev = (await get(b, b.alex, `/requests/${code}`)).rev;
  await ok(
    post(b, b.alex, `/requests/${code}/move`, {
      to: "cancelled",
      if_rev: rev,
      note: "Not this quarter.",
    }),
  );
  await passes([a, b]);
  const t = await get(a, a.alex, T1);
  expect(t.state).toBe("ready");
  expect(t.ask).toMatchObject({ open: false, outcome: "cancelled", note: "Not this quarter." });
  const next = await runClaim(a, builderA, "next", allowed(profile));
  expect(next.ask).toMatchObject({
    direction: "out",
    outcome: "cancelled",
    note: "Not this quarter.",
  });
  expect(texts(next)).toEqual([WORDS[1]]);
  a.srv.stop();
});

test("withdrawn from A: A is free at once and B's Request is cancelled with the note", async () => {
  const { a, b } = await onePair();
  const [ask, code] = await asked(a, b);
  await ok(post(a, a.alex, `${T1}/ask/withdraw`, {}));
  const t = await get(a, a.alex, T1);
  expect(t.state).toBe("ready");
  expect(t.ask).toMatchObject({ id: ask.id, open: false, outcome: "withdrawn" });
  await passes([a, b]);
  const request = await get(b, b.alex, `/requests/${code}`);
  expect(request.state).toBe("cancelled");
  expect(JSON.stringify(request.log)).toContain("withdrawn by project shop");
  expect(unsent(a) + unsent(b)).toBe(0);
  // B's cancelled word does not change what A ended.
  expect(((await get(a, a.alex, T1)).ask as Json).outcome).toBe("withdrawn");
  a.srv.stop();
});

test("link revoked: A's wait ends as link revoked, B's Request stays, marked", async () => {
  const { a, b, profile, builderA } = await onePair();
  const [, code] = await asked(a, b);
  await ok(post(a, a.alex, `${T1}/ask/thread`, { body: WORDS[0] }));
  await passes([a, b]);
  await ok(call(a.srv, "DELETE", path(a, `/links/${linkOf(a).id}`), a.alex));
  await passes([a, b]);
  const t = await get(a, a.alex, T1);
  expect(t.state).toBe("ready");
  expect(t.ask).toMatchObject({ open: false, outcome: "link_revoked" });
  const request = await get(b, b.alex, `/requests/${code}`);
  expect(request.state).toBe("inbox");
  expect((request.origin as Json).answer_lost).toBe(true);
  // A's next Run is told, with the thread as it was (its handoff names the outcome `revoked`).
  const next = await runClaim(a, builderA, "next", allowed(profile));
  expect(next.ask).toMatchObject({ direction: "out", outcome: "revoked", request: code });
  expect(texts(next)).toEqual([WORDS[0]]);
  expect(unsent(a) + unsent(b)).toBe(0);
  a.srv.stop();
});
