/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The routes of the cross-project ask (no Rust reference): sending and
// withdrawing from a Ticket, the thread on both sides, and the views of the
// Ticket in A and of the Request in B. Delivery between the projects is the
// federation's; here B hears the offer and A hears B's word through the
// store, as the signed path will carry them.

import { expect, test } from "bun:test";
import { ulid } from "@hitmeup/proto";
import { read } from "@hitmeup/store/src/conn.ts";
import { workRequest } from "@hitmeup/store/src/project/work.ts";
import {
  workReceiveAsk,
  workReceiveAskUpdate,
} from "@hitmeup/store/src/project/work-ask-receive.ts";
import { getProjectDb } from "../src/projects.ts";
import { accept, fedTeam, invite, linkOf } from "./fed-support.ts";
import { ready } from "./runs.ts";
import { expectError } from "./support.ts";
import { call, type Json, ok, type Team } from "./team.ts";

const path = (t: Team, rest: string) => `/v1/projects/${t.name}${rest}`;
const get = (t: Team, who: string, rest: string) => ok(call(t.srv, "GET", path(t, rest), who));
const post = (t: Team, who: string, rest: string, body: unknown) =>
  call(t.srv, "POST", path(t, rest), who, body);

const T1 = "/requests/site/tickets/1";

/** Project `shop` (A, with Ticket site#1 Ready) linked to project `shopb` (B, with #ops). */
async function pair(): Promise<[Team, Team]> {
  const a = await fedTeam("shop");
  const b = await fedTeam("shopb");
  await ok(accept(b, { code: await invite(a, a.alex) }));
  await ready(a);
  return [a, b];
}

const err = async (p: Promise<Response>, status: number, code: string) =>
  expectError(await p, status, code);

const stop = (...ts: Team[]) => {
  for (const t of ts) t.srv.stop();
};

const SEND = { project: "", title: "Need an API", text: "Add /v1/x please." };

const count = (t: Team, sql: string): number =>
  read(
    getProjectDb(t.srv.state.projects, t.pid),
    (c) => c.query<{ n: number }, []>(sql).get()?.n ?? 0,
  );

/** B hears the offer of ask `ask` (as its federation will deliver it): a Request in its Inbox. */
async function offered(a: Team, b: Team, ask: Json) {
  const db = getProjectDb(b.srv.state.projects, b.pid);
  // A Request made by hand tells the group and the writer to use.
  await ok(post(b, b.alex, "/requests", { chat: "#ops", title: "Seed", text: "x", code: "seed" }));
  const first = workRequest(db, "seed");
  if (first === null) throw new Error("no request");
  {
    const id = ulid();
    return workReceiveAsk(
      db,
      {
        link: linkOf(b).id,
        id: String(ask.id),
        origin_project: a.name,
        ticket_name: "site#1",
        ticket_title: "Write the page",
        title: SEND.title,
        text: SEND.text,
        asker: "alex",
      },
      { actor: first.created_by, role: null, now: Date.now() },
      {
        msg: {
          id,
          chat_kind: "group",
          chat_id: first.chat_id,
          thread_id: id,
          reply_to: null,
          sender_id: first.created_by,
          kind: "event",
          body: "Request from shop",
          selectors: "{}",
          refs: null,
          hops: 0,
          priority: "normal",
          deliver_by: null,
          created_at: Date.now(),
          session_id: null,
          attachments: [],
          expires_at: null,
          collect_until: null,
          remote_targets: [],
          directory: null,
          authority: null,
        },
        recipients: [],
        limits: { fanout: 100, inbox_wake: 100, urgent_reserve: 0, sender_rate: null },
      },
    );
  }
}

/** A hears B's word about ask `ask`. */
function heard(
  a: Team,
  ask: Json,
  u: { request?: string; state?: string; outcome?: string; data?: string },
) {
  return workReceiveAskUpdate(
    getProjectDb(a.srv.state.projects, a.pid),
    {
      link: linkOf(a).id,
      id: String(ask.id),
      request: u.request ?? null,
      state: u.state ?? null,
      outcome: u.outcome ?? null,
      data: u.data ?? null,
    },
    null,
    Date.now(),
  );
}

test("an ask from a Ticket the caller cannot edit, or to an unlinked project, makes nothing", async () => {
  const [a, b] = await pair();
  await a.join("ops", "dave", "reader");
  const body = { ...SEND, project: b.pid };
  await err(post(a, a.dave, `${T1}/ask`, body), 403, "scope.forbidden");
  await err(
    post(a, a.alex, `${T1}/ask`, { ...SEND, project: "nowhere" }),
    404,
    "address.not_found",
  );
  const t = await get(a, a.alex, T1);
  expect([t.state, t.ask]).toEqual(["ready", null]);
  expect(count(a, "SELECT count(*) AS n FROM work_asks")).toBe(0);
  expect(count(a, "SELECT count(*) AS n FROM work_ask_outbox")).toBe(0);
  stop(a, b);
});

test("a repeated send with the same key is the same ask and one offer", async () => {
  const [a, b] = await pair();
  const body = { ...SEND, project: b.pid, idempotency_key: "k1" };
  const first = await ok(post(a, a.alex, `${T1}/ask`, body));
  const again = await ok(post(a, a.alex, `${T1}/ask`, body));
  expect((first.ask as Json).id).toBe((again.ask as Json).id);
  expect(count(a, "SELECT count(*) AS n FROM work_asks")).toBe(1);
  expect(count(a, "SELECT count(*) AS n FROM work_ask_outbox WHERE direction='out'")).toBe(1);
  await err(
    post(a, a.alex, `${T1}/ask`, { ...body, title: "Another" }),
    409,
    "idempotency.key_reused",
  );
  // One ask at a time, whatever its key.
  await err(
    post(a, a.alex, `${T1}/ask`, { ...body, idempotency_key: "k2" }),
    422,
    "work.move_refused",
  );
  stop(a, b);
});

test("retrying an earlier key after a later ask returns the earlier ask", async () => {
  const [a, b] = await pair();
  const body = { ...SEND, project: b.pid, idempotency_key: "k1" };
  const first = await ok(post(a, a.alex, `${T1}/ask`, body));
  await ok(post(a, a.alex, `${T1}/ask/withdraw`, {}));
  const second = await ok(post(a, a.alex, `${T1}/ask`, { ...body, idempotency_key: "k2" }));
  expect((second.ask as Json).id).not.toBe((first.ask as Json).id);
  const again = await ok(post(a, a.alex, `${T1}/ask`, body));
  expect((again.ask as Json).id).toBe((first.ask as Json).id);
  expect(count(a, "SELECT count(*) AS n FROM work_asks")).toBe(2);
  stop(a, b);
});

test("the Ticket shows the wait and B's state; the Request shows its origin and the thread", async () => {
  const [a, b] = await pair();
  const sent = await ok(post(a, a.alex, `${T1}/ask`, { ...SEND, project: b.pid }));
  const ask = sent.ask as Json;
  expect([sent.state, ask.open, ask.waits_for, ask.project]).toEqual([
    "backlog",
    true,
    null,
    "shopb",
  ]);
  const r = await offered(a, b, ask);
  heard(a, ask, { request: r.code, state: "inbox" });
  expect(heard(a, ask, { state: "building" })).toBe(true);
  const t = await get(a, a.alex, T1);
  expect((t.ask as Json).waits_for).toBe(`shopb/${r.code}`);
  expect([(t.ask as Json).state, t.wait_reason]).toEqual([
    "building",
    `Waits for shopb/${r.code} (building).`,
  ]);
  // B's Request: its origin, and nothing else of A.
  const view = await get(b, b.alex, `/requests/${r.code}`);
  expect(view.origin).toEqual({
    ask: ask.id,
    project: "shop",
    ticket: { name: "site#1", title: "Write the page" },
    asked_by: "alex",
    answer_lost: false,
  });
  expect(view.thread).toEqual([]);
  expect(JSON.stringify(view)).not.toContain(a.pid);
  expect(JSON.stringify(view)).not.toContain("it opens");
  stop(a, b);
});

test("only write access to a side's board posts to the thread; the post lists with its author", async () => {
  const [a, b] = await pair();
  const ask = (await ok(post(a, a.alex, `${T1}/ask`, { ...SEND, project: b.pid }))).ask as Json;
  const r = await offered(a, b, ask);
  await a.join("ops", "dave", "reader");
  await b.join("ops", "dave", "reader");
  const mine = `${T1}/ask/thread`;
  const theirs = `/requests/${r.code}/thread`;
  await err(post(a, a.dave, mine, { body: "hello" }), 403, "scope.forbidden");
  await err(post(b, b.dave, theirs, { body: "hello" }), 403, "scope.forbidden");
  const m = await ok(post(a, a.bob, mine, { body: "Which version?" }));
  expect(m.author).toEqual({ name: "bob", project: "shop" });
  // A's post waits for B's number; B's own is numbered at once.
  expect(m.pos).toBeNull();
  const n = await ok(post(b, b.carol, theirs, { body: "The new one." }));
  expect([n.author, n.pos]).toEqual([{ name: "carol", project: "shopb" }, 1]);
  const seenInB = (await get(b, b.alex, `/requests/${r.code}`)).thread as Json[];
  expect(seenInB.map((x) => x.body)).toEqual(["The new one."]);
  const seenInA = (await get(a, a.alex, `${T1}/ask/thread`)).messages as Json[];
  expect(seenInA.map((x) => [x.body, x.author])).toEqual([
    ["Which version?", { name: "bob", project: "shop" }],
  ]);
  expect(((await get(a, a.alex, T1)).thread as Json[]).length).toBe(1);
  // The same message id again is the same message.
  const id = String(m.message);
  await ok(post(a, a.bob, mine, { body: "Which version?", message: id }));
  expect(((await get(a, a.alex, mine)).messages as Json[]).length).toBe(1);
  stop(a, b);
});

test("done in B frees the Ticket with the outcome; a Request without an origin has no thread", async () => {
  const [a, b] = await pair();
  const ask = (await ok(post(a, a.alex, `${T1}/ask`, { ...SEND, project: b.pid }))).ask as Json;
  const r = await offered(a, b, ask);
  const data = JSON.stringify({ commits: [{ title: "The page", sha: "1".repeat(40) }] });
  heard(a, ask, { request: r.code, outcome: "done", data });
  const t = await get(a, a.alex, T1);
  expect(t.state).toBe("ready");
  expect(t.ask).toMatchObject({
    open: false,
    outcome: "done",
    commits: [{ title: "The page", sha: "1".repeat(40) }],
  });
  await err(post(a, a.alex, `${T1}/ask/thread`, { body: "late" }), 422, "work.move_refused");
  // A Request of B made by hand is no ask's.
  expect((await get(b, b.alex, "/requests/seed")).origin).toBeNull();
  await err(call(b.srv, "GET", path(b, "/requests/seed/thread"), b.alex), 404, "address.not_found");
  stop(a, b);
});

test("withdrawing needs the right to edit and frees the Ticket", async () => {
  const [a, b] = await pair();
  await a.join("ops", "dave", "reader");
  const ask = (await ok(post(a, a.alex, `${T1}/ask`, { ...SEND, project: b.pid }))).ask as Json;
  await err(post(a, a.dave, `${T1}/ask/withdraw`, {}), 403, "scope.forbidden");
  expect(((await get(a, a.alex, T1)).ask as Json).open).toBe(true);
  const t = await ok(post(a, a.alex, `${T1}/ask/withdraw`, {}));
  expect([t.state, (t.ask as Json).outcome, (t.ask as Json).open]).toEqual([
    "ready",
    "withdrawn",
    false,
  ]);
  expect((t.ask as Json).id).toBe(ask.id);
  await err(post(a, a.alex, `${T1}/ask/withdraw`, {}), 422, "work.move_refused");
  // After the end a new ask is allowed.
  const second = await ok(post(a, a.alex, `${T1}/ask`, { ...SEND, project: b.pid }));
  expect((second.ask as Json).id).not.toBe(ask.id);
  stop(a, b);
});
