/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What B's `/fed/v1/{p}/asks` does with what A sends: an operation with a bad
// signature, an unknown or inactive link, or another project's name is
// refused and changes nothing; the same operation twice is applied once; and
// the answer is signed for exactly that operation.

import { expect, test } from "bun:test";
import { ulid } from "@hitmeup/proto";
import { read } from "@hitmeup/store/src/conn.ts";
import { revokeLink } from "@hitmeup/store/src/project/links.ts";
import { current } from "../src/fed/keys.ts";
import { getProjectDb } from "../src/projects.ts";
import { count, get, linkedPair, type Peer, passes, sendAsk, T1, tell } from "./ask-fed.ts";
import { FAKE, fed, linkOf, PEER_LINK, unsigned } from "./fed-support.ts";
import type { Json, Team } from "./team.ts";

const stop = (...ts: Team[]) => {
  for (const t of ts) t.srv.stop();
};

const OFFER = {
  kind: "offer",
  title: "Need an API",
  text: "Add /v1/x please.",
  ticket: { name: "site#1", title: "Write the page" },
  asked_by: "alex",
  project_name: "shop",
};

/** The envelope A sends B for `event` as operation `op` of ask `ask`. */
const envelope = (a: Team, b: Team, ask: string, op: number, event: unknown): Json => ({
  from: a.pid,
  to: b.pid,
  link: linkOf(b).id,
  op,
  ask,
  event,
});

/** `body` signed with A's own key and posted to B. */
function signed(a: Team, b: Team, body: unknown): Promise<Response> {
  const [id, seed] = current(getProjectDb(a.srv.state.projects, a.pid), a.srv.clock.nowMs());
  return fed(b, "asks", body, id, seed);
}

/** The signed answer's content. */
async function answer(r: Response): Promise<Json> {
  expect(r.status).toBe(200);
  const v = (await r.json()) as { answer: string };
  return JSON.parse(v.answer) as Json;
}

const nothing = (b: Peer) => {
  expect(count(b, "SELECT count(*) AS n FROM work_requests")).toBe(0);
  expect(count(b, "SELECT count(*) AS n FROM work_ask_origins")).toBe(0);
  expect(count(b, "SELECT count(*) AS n FROM work_ask_messages")).toBe(0);
};

test("a bad signature, an unknown or inactive link, or another project changes nothing", async () => {
  const [a, b] = await linkedPair();
  const ask = ulid();
  const body = envelope(a, b, ask, 1, OFFER);
  // Unsigned, and signed with a key that is not A's.
  expect((await unsigned(b, "asks", body)).status).toBe(401);
  const [keyId] = current(getProjectDb(a.srv.state.projects, a.pid), a.srv.clock.nowMs());
  expect((await fed(b, "asks", body, keyId, new Uint8Array(32).fill(7))).status).toBe(401);
  expect((await fed(b, "asks", body, "nokey", new Uint8Array(32).fill(7))).status).toBe(401);
  // A link instance B does not have, a sender that is not the link's peer, and a body for another project.
  expect((await signed(a, b, { ...body, link: PEER_LINK })).status).toBe(404);
  expect((await signed(a, b, { ...body, from: FAKE })).status).toBe(404);
  expect((await signed(a, b, { ...body, to: a.pid })).status).toBe(404);
  // Not an envelope at all.
  expect((await signed(a, b, { ...body, event: { kind: "offer" } })).status).toBe(400);
  expect((await signed(a, b, { ...body, ask: "not-an-id" })).status).toBe(400);
  nothing(b);
  // The same body, signed by A, is taken; once the link is revoked it no longer is.
  const r = await answer(await signed(a, b, body));
  expect(r).toMatchObject({ project: b.pid, link: linkOf(b).id, op: 1, ask, outcome: "applied" });
  revokeLink(getProjectDb(b.srv.state.projects, b.pid), linkOf(b).id, b.srv.clock.nowMs());
  expect((await signed(a, b, envelope(a, b, ulid(), 2, OFFER))).status).toBe(404);
  expect(count(b, "SELECT count(*) AS n FROM work_requests")).toBe(1);
  stop(a, b);
});

test("an offer of a chain rule keeps its depth and source on the Request it makes", async () => {
  const [a, b] = await linkedPair();
  const offer = { ...OFFER, chain: { depth: 3, source: "site" } };
  const r = await answer(await signed(a, b, envelope(a, b, ulid(), 1, offer)));
  expect(r.outcome).toBe("applied");
  expect(
    count(b, "SELECT count(*) AS n FROM work_ask_origins WHERE depth=3 AND chain_source='site'"),
  ).toBe(1);
  stop(a, b);
});

test("a signed operation on an inactive link spends no nonce and changes nothing", async () => {
  const [a, b] = await linkedPair();
  const nonces = () =>
    read(
      b.srv.state.db,
      (c) => c.query<{ n: number }, []>("SELECT count(*) AS n FROM fed_nonces").get()?.n ?? 0,
    );
  revokeLink(getProjectDb(b.srv.state.projects, b.pid), linkOf(b).id, b.srv.clock.nowMs());
  const before = nonces();
  expect((await signed(a, b, envelope(a, b, ulid(), 1, OFFER))).status).toBe(404);
  expect((await signed(a, b, envelope(a, b, ulid(), 2, OFFER))).status).toBe(404);
  expect(nonces()).toBe(before);
  nothing(b);
  stop(a, b);
});

test("a state operation that comes again, signed anew, after a newer one changes nothing", async () => {
  const [a, b] = await linkedPair();
  const sent = await sendAsk(a, b);
  const ask = String((sent.ask as Json).id);
  await passes([a, b]);
  const state = async () => ((await get(a, a.alex, T1)).ask as Json).state;
  const word = (op: number, s: string) =>
    signed(b, a, envelope(b, a, ask, op, { kind: "state", state: s }));
  expect((await answer(await word(100, "shaping"))).outcome).toBe("applied");
  expect((await answer(await word(101, "building"))).outcome).toBe("applied");
  expect(await state()).toBe("building");
  // The first again, with a fresh signature: it is old, and it is not applied a second time.
  expect((await answer(await word(100, "shaping"))).outcome).toBe("applied");
  expect(await state()).toBe("building");
  // The newer one again changes nothing either.
  expect((await answer(await word(101, "building"))).outcome).toBe("applied");
  expect(await state()).toBe("building");
  stop(a, b);
});

test("an offer answered after B's Request moved keeps what B told since", async () => {
  const [a, b] = await linkedPair();
  const sent = await sendAsk(a, b);
  const ask = String((sent.ask as Json).id);
  // B took the offer, but its answer never reached A, and B's Request moved on.
  const r = await answer(await signed(a, b, envelope(a, b, ask, 1, OFFER)));
  const code = String((r.request as Json).code);
  tell(b, ask, { state: "building" });
  await passes([b], 1);
  expect(((await get(a, a.alex, T1)).ask as Json).state).toBe("building");
  // A sends the offer again and learns the Request's code; the state stays.
  await passes([a], 1);
  const shown = (await get(a, a.alex, T1)).ask as Json;
  expect([shown.state, shown.waits_for]).toEqual(["building", `${String(shown.project)}/${code}`]);
  stop(a, b);
});

test("the same operation twice is applied once", async () => {
  const [a, b] = await linkedPair();
  const ask = ulid();
  // The offer: one Request.
  const first = await answer(await signed(a, b, envelope(a, b, ask, 1, OFFER)));
  const again = await answer(await signed(a, b, envelope(a, b, ask, 1, OFFER)));
  const resent = await answer(await signed(a, b, envelope(a, b, ask, 2, OFFER)));
  expect(again).toEqual(first);
  expect(resent.request).toEqual(first.request);
  expect(count(b, "SELECT count(*) AS n FROM work_requests")).toBe(1);
  const code = String((first.request as Json).code);
  // Another ask with other words but the same id is refused, not made over.
  const other = await answer(
    await signed(a, b, envelope(a, b, ask, 3, { ...OFFER, title: "Other" })),
  );
  expect(other).toMatchObject({ outcome: "refused" });
  expect(count(b, "SELECT count(*) AS n FROM work_requests")).toBe(1);

  // A message: one place in the thread, the same one every time.
  const m = {
    kind: "message",
    message: ulid(),
    author: { name: "alex", project: "shop" },
    body: "Hi",
    pos: null,
  };
  const one = await answer(await signed(a, b, envelope(a, b, ask, 4, m)));
  // Streams are woken by the first delivery only.
  const signals = b.srv.state.hub.changes;
  const two = await answer(await signed(a, b, envelope(a, b, ask, 4, m)));
  const three = await answer(await signed(a, b, envelope(a, b, ask, 5, m)));
  expect(b.srv.state.hub.changes).toBe(signals);
  expect([one.outcome, one.pos, two.pos, three.pos]).toEqual(["applied", 1, 1, 1]);
  expect(count(b, "SELECT count(*) AS n FROM work_ask_messages")).toBe(1);
  // The same id with other words is not the same message.
  const forged = { ...m, body: "Something else" };
  expect(await answer(await signed(a, b, envelope(a, b, ask, 6, forged)))).toMatchObject({
    outcome: "refused",
  });
  expect(count(b, "SELECT count(*) AS n FROM work_ask_messages")).toBe(1);

  // The withdrawal: the Request is cancelled once, with the note.
  const w = { kind: "withdraw" };
  expect((await answer(await signed(a, b, envelope(a, b, ask, 7, w)))).outcome).toBe("applied");
  const request = await get(b, b.alex, `/requests/${code}`);
  expect(request.state).toBe("cancelled");
  const log = (request.log as unknown[]).length;
  expect((await answer(await signed(a, b, envelope(a, b, ask, 7, w)))).outcome).toBe("applied");
  expect((await answer(await signed(a, b, envelope(a, b, ask, 8, w)))).outcome).toBe("applied");
  const after = await get(b, b.alex, `/requests/${code}`);
  expect([after.state, (after.log as unknown[]).length, after.rev]).toEqual([
    "cancelled",
    log,
    request.rev,
  ]);
  stop(a, b);
});

test("an operation for an ask that is not known, or that is not B's to answer, is refused", async () => {
  const [a, b] = await linkedPair();
  const ghost = ulid();
  const m = {
    kind: "message",
    message: ulid(),
    author: { name: "alex", project: "shop" },
    body: "Hi",
    pos: null,
  };
  for (const [op, event] of [
    [1, m],
    [2, { kind: "withdraw" }],
    [3, { kind: "state", state: "building" }],
    [4, { kind: "done", commits: [] }],
    [5, { kind: "cancelled", note: null }],
  ] as const) {
    const r = await answer(await signed(a, b, envelope(a, b, ghost, op, event)));
    expect(r).toMatchObject({ outcome: "refused", op, ask: ghost });
    expect(typeof r.reason).toBe("string");
  }
  nothing(b);
  stop(a, b);
});
