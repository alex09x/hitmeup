/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// How an ask ends from the asking side's word and with its link, on two
// linked projects: withdrawal cancels B's Request with its note and frees A's
// Ticket; a revoked link, from either side, ends A's wait as "link revoked",
// leaves B's Request as it is with the answer marked lost, and nothing of the
// link's outbox is tried again.

import { expect, test } from "bun:test";
import { newEgress } from "../src/egress.ts";
import {
  count,
  get,
  inboxCode,
  later,
  linkedPair,
  passes,
  path,
  post,
  sendAsk,
  T1,
  tell,
  unsent,
} from "./ask-fed.ts";
import { linkOf } from "./fed-support.ts";
import { call, type Json, ok, type Team } from "./team.ts";

const stop = (...ts: Team[]) => {
  for (const t of ts) t.srv.stop();
};

const sentOps = (t: Team) =>
  count(t, "SELECT count(*) AS n FROM work_ask_outbox WHERE sent_at IS NOT NULL");

test("withdrawal: B's Request is cancelled with the note, A's wait ends, and a repeat changes nothing", async () => {
  const [a, b] = await linkedPair();
  const sent = await sendAsk(a, b);
  await passes([a, b]);
  const code = await inboxCode(b);
  await ok(post(a, a.alex, `${T1}/ask/withdraw`, {}));
  // A's wait ends at once, without B's word.
  const t = await get(a, a.alex, T1);
  expect(t.state).toBe("ready");
  expect(t.ask).toMatchObject({ id: (sent.ask as Json).id, open: false, outcome: "withdrawn" });
  await passes([a, b]);
  const request = await get(b, b.alex, `/requests/${code}`);
  expect(request.state).toBe("cancelled");
  expect(JSON.stringify(request.log)).toContain("withdrawn by project shop");
  expect(unsent(a) + unsent(b)).toBe(0);
  // B's later words do not reopen what A ended.
  tell(b, (sent.ask as Json).id, { outcome: "cancelled", data: JSON.stringify({ note: "x" }) });
  await passes([a, b]);
  expect(((await get(a, a.alex, T1)).ask as Json).outcome).toBe("withdrawn");
  // A second withdrawal is refused: nothing is open.
  expect((await post(a, a.alex, `${T1}/ask/withdraw`, {})).status).toBeGreaterThanOrEqual(400);
  stop(a, b);
});

test("withdrawal while B is away is told when B returns, once", async () => {
  const [a, b] = await linkedPair();
  await sendAsk(a, b);
  await passes([a, b]);
  const code = await inboxCode(b);
  const reachable = a.srv.state.egress;
  a.srv.state.egress = newEgress([]);
  await ok(post(a, a.alex, `${T1}/ask/withdraw`, {}));
  await passes([a, b]);
  expect((await get(b, b.alex, `/requests/${code}`)).state).toBe("inbox");
  expect(unsent(a)).toBe(1);
  expect((await get(a, a.alex, T1)).state).toBe("ready");
  a.srv.state.egress = reachable;
  later(60_000, a, b);
  await passes([a, b]);
  expect((await get(b, b.alex, `/requests/${code}`)).state).toBe("cancelled");
  expect(unsent(a)).toBe(0);
  stop(a, b);
});

/** After the revoke: A's ask is over with "link revoked", B's Request is as it was, marked. */
async function afterRevoke(a: Team, b: Team, code: string): Promise<void> {
  const t = await get(a, a.alex, T1);
  expect(t.state).toBe("ready");
  expect(t.ask).toMatchObject({ open: false, outcome: "link_revoked" });
  const request = await get(b, b.alex, `/requests/${code}`);
  expect(request.state).toBe("inbox");
  expect((request.origin as Json).answer_lost).toBe(true);
  // Whatever was said or answered afterwards goes nowhere and is never tried.
  const before = [sentOps(a), sentOps(b)];
  tell(b, (t.ask as Json).id, { state: "building" });
  later(600_000, a, b);
  await passes([a, b]);
  later(600_000, a, b);
  await passes([a, b]);
  expect([sentOps(a), sentOps(b)]).toEqual(before);
  expect(unsent(a) + unsent(b)).toBe(0);
  expect(((await get(a, a.alex, T1)).ask as Json).outcome).toBe("link_revoked");
  expect((await get(b, b.alex, `/requests/${code}`)).state).toBe("inbox");
}

test("A revokes the link: its ask ends as link revoked, B's Request stays, marked", async () => {
  const [a, b] = await linkedPair();
  await sendAsk(a, b);
  await passes([a, b]);
  const code = await inboxCode(b);
  await ok(post(a, a.alex, `${T1}/ask/thread`, { body: "Hello." }));
  await ok(call(a.srv, "DELETE", path(a, `/links/${linkOf(a).id}`), a.alex));
  await afterRevoke(a, b, code);
  stop(a, b);
});

test("B revokes the link: A is told, its ask ends as link revoked, B's Request stays, marked", async () => {
  const [a, b] = await linkedPair();
  await sendAsk(a, b);
  await passes([a, b]);
  const code = await inboxCode(b);
  await ok(post(b, b.alex, `/requests/${code}/thread`, { body: "Started." }));
  await ok(call(b.srv, "DELETE", path(b, `/links/${linkOf(b).id}`), b.alex));
  await afterRevoke(a, b, code);
  stop(a, b);
});

test("a revoke notice that fails is kept and sent again until the peer has it", async () => {
  const [a, b] = await linkedPair();
  await sendAsk(a, b);
  await passes([a, b]);
  const code = await inboxCode(b);
  const reachable = b.srv.state.egress;
  b.srv.state.egress = newEgress([]);
  const res = await ok(call(b.srv, "DELETE", path(b, `/links/${linkOf(b).id}`), b.alex));
  expect(res.peer_told).toBe(false);
  // A does not know yet: its ask is still waiting.
  expect(((await get(a, a.alex, T1)).ask as Json).open).toBe(true);
  later(1_000, a, b);
  await passes([a, b]);
  expect(((await get(a, a.alex, T1)).ask as Json).open).toBe(true);
  b.srv.state.egress = reachable;
  later(3_600_000, a, b);
  await passes([a, b]);
  await afterRevoke(a, b, code);
  expect(count(b, "SELECT count(*) AS n FROM link_revoke_outbox WHERE sent_at IS NULL")).toBe(0);
  stop(a, b);
});

test("a revoke that does not reach the peer still abandons the sender's pending operations", async () => {
  const [a, b] = await linkedPair();
  a.srv.state.egress = newEgress([]);
  await sendAsk(a, b);
  await passes([a, b]);
  expect(unsent(a)).toBe(1);
  await ok(call(a.srv, "DELETE", path(a, `/links/${linkOf(a).id}`), a.alex));
  expect(unsent(a)).toBe(0);
  later(600_000, a, b);
  await passes([a, b]);
  expect(count(b, "SELECT count(*) AS n FROM work_requests")).toBe(0);
  expect(sentOps(a)).toBe(0);
  expect(((await get(a, a.alex, T1)).ask as Json).outcome).toBe("link_revoked");
  stop(a, b);
});
