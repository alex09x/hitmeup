/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The signed delivery of asks between two linked projects on two servers (no
// Rust reference): the offer makes B's Request, the thread and B's word reach
// the other side, and a peer that is away loses nothing: the operation stays
// in the outbox, survives a restart and goes when the peer returns.

import { expect, test } from "bun:test";
import { write } from "@hitmeup/store/src/conn.ts";
import { newEgress } from "../src/egress.ts";
import { closeAll, getProjectDb } from "../src/projects.ts";
import {
  count,
  exec,
  get,
  inboxCode,
  later,
  linkedPair,
  passes,
  path,
  post,
  SEND,
  said,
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

const COMMIT = { title: "Write the page", sha: "c".repeat(40) };

test("an ask is delivered signed: B has a Request in Inbox from A, and A learns which", async () => {
  const [a, b] = await linkedPair();
  const sent = await sendAsk(a, b);
  const ask = sent.ask as Json;
  expect(unsent(a)).toBe(1);
  // Nothing has gone yet: B knows nothing of it.
  expect(count(b, "SELECT count(*) AS n FROM work_requests")).toBe(0);
  await passes([a, b]);
  expect(unsent(a)).toBe(0);
  const code = await inboxCode(b);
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
  const t = await get(a, a.alex, T1);
  const shown = t.ask as Json;
  expect(shown.waits_for).toBe(`${String(shown.project)}/${code}`);
  expect(shown.state).toBe("inbox");
  expect(t.state).toBe("backlog");
  // Sent again by a repeated pass or a repeated command, it is still one Request.
  await passes([a, b], 2);
  await sendAsk(a, b);
  await passes([a, b], 2);
  expect(count(b, "SELECT count(*) AS n FROM work_requests")).toBe(1);
  stop(a, b);
});

test("a message of each side reaches the other with its place, and B's word moves A's Ticket", async () => {
  const [a, b] = await linkedPair();
  await sendAsk(a, b);
  await passes([a, b]);
  const code = await inboxCode(b);
  await ok(post(a, a.alex, `${T1}/ask/thread`, { body: "Which version?" }));
  // Waiting for B's number.
  const mine = await get(a, a.alex, `${T1}/ask/thread`);
  expect(said(mine)).toEqual([["Which version?", "alex", "shop", null]]);
  await passes([a, b]);
  await ok(post(b, b.alex, `/requests/${code}/thread`, { body: "v1, in a week." }));
  await passes([a, b]);
  const expected = [
    ["Which version?", "alex", "shop", 1],
    ["v1, in a week.", "alex", "shopb", 2],
  ];
  expect(said(await get(a, a.alex, `${T1}/ask/thread`))).toEqual(expected);
  expect(said(await get(b, b.alex, `/requests/${code}/thread`))).toEqual(expected);
  expect(unsent(a) + unsent(b)).toBe(0);

  // B's Request moves: A shows its state.
  const ask = (await get(a, a.alex, T1)).ask as Json;
  tell(b, ask.id, { state: "building" });
  await passes([a, b]);
  expect(((await get(a, a.alex, T1)).ask as Json).state).toBe("building");
  // It ends: A's Ticket is free, with the outcome.
  tell(b, ask.id, { outcome: "done", data: JSON.stringify({ commits: [COMMIT] }) });
  await passes([a, b]);
  const t = await get(a, a.alex, T1);
  expect(t.state).toBe("ready");
  expect(t.ask).toMatchObject({ open: false, outcome: "done", commits: [COMMIT] });
  stop(a, b);
});

test("A takes the ask back: B's Request is cancelled with the note", async () => {
  const [a, b] = await linkedPair();
  await sendAsk(a, b);
  await passes([a, b]);
  const code = await inboxCode(b);
  await ok(post(a, a.alex, `${T1}/ask/withdraw`, {}));
  expect((await get(a, a.alex, T1)).state).toBe("ready");
  await passes([a, b]);
  const request = await get(b, b.alex, `/requests/${code}`);
  expect(request.state).toBe("cancelled");
  expect(JSON.stringify(request.log)).toContain("withdrawn by project shop");
  expect(unsent(a)).toBe(0);
  stop(a, b);
});

test("a peer that is away: the operation waits in the outbox, outlives a restart and goes on return", async () => {
  const [a, b] = await linkedPair();
  const reachable = a.srv.state.egress;
  a.srv.state.egress = newEgress([]);
  await sendAsk(a, b);
  await passes([a, b]);
  // Not delivered, not forgotten, and not tried again at once.
  expect(count(b, "SELECT count(*) AS n FROM work_requests")).toBe(0);
  expect(unsent(a)).toBe(1);
  expect(count(a, "SELECT attempts AS n FROM work_ask_outbox")).toBe(1);
  await passes([a, b]);
  expect(count(a, "SELECT attempts AS n FROM work_ask_outbox")).toBe(1);
  // The server restarts: the entry is in the database.
  closeAll(a.srv.state.projects);
  expect(unsent(a)).toBe(1);
  // The peer returns and the wait is over.
  a.srv.state.egress = reachable;
  later(60_000, a, b);
  await passes([a, b]);
  expect(unsent(a)).toBe(0);
  expect(await inboxCode(b)).toBe("need");
  expect((await get(a, a.alex, T1)).ask).toMatchObject({ state: "inbox", open: true });
  stop(a, b);
});

test("a message sent while the peer is away is delivered once, with its number, when it returns", async () => {
  const [a, b] = await linkedPair();
  await sendAsk(a, b);
  await passes([a, b]);
  const code = await inboxCode(b);
  const reachable = b.srv.state.egress;
  b.srv.state.egress = newEgress([]);
  await ok(post(b, b.alex, `/requests/${code}/thread`, { body: "Started." }));
  await passes([a, b]);
  expect(said(await get(a, a.alex, `${T1}/ask/thread`))).toEqual([]);
  expect(unsent(b)).toBe(1);
  b.srv.state.egress = reachable;
  later(60_000, a, b);
  await passes([a, b]);
  await passes([a, b]);
  expect(said(await get(a, a.alex, `${T1}/ask/thread`))).toEqual([
    ["Started.", "alex", "shopb", 1],
  ]);
  expect(unsent(b)).toBe(0);
  stop(a, b);
});

test("an entry that cannot be told stays in the outbox with its reason, never marked sent", async () => {
  const [a, b] = await linkedPair();
  const sent = await sendAsk(a, b);
  await passes([a, b]);
  // B's update that says nothing: it is not sent, and it is not sent by being forgotten.
  tell(b, (sent.ask as Json).id, {});
  await passes([a, b]);
  later(60_000, a, b);
  await passes([a, b]);
  expect(unsent(b)).toBe(1);
  expect(count(b, "SELECT count(*) AS n FROM work_ask_outbox WHERE sent_at IS NOT NULL")).toBe(0);
  expect(count(b, "SELECT count(*) AS n FROM work_ask_outbox WHERE last_error IS NOT NULL")).toBe(
    1,
  );
  stop(a, b);
});

test("an answer that is not the peer's signed word for exactly this operation does not clear it", async () => {
  const [a, b] = await linkedPair();
  await sendAsk(a, b);
  // A stub in B's place answers 200 with something that is not a signed answer.
  const stub = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => Response.json({ answer: "{}", key_id: "x", signature: "y" }),
  });
  const db = getProjectDb(a.srv.state.projects, a.pid);
  write(db, (c) => c.query("UPDATE links SET peer_url=?1").run(`http://127.0.0.1:${stub.port}`));
  await passes([a, b]);
  expect(unsent(a)).toBe(1);
  expect(count(b, "SELECT count(*) AS n FROM work_requests")).toBe(0);
  stop(a, b);
  stub.stop(true);
});

test("a project with only the built-in group takes the offer into #all", async () => {
  const [a, b] = await linkedPair();
  exec(b, "UPDATE groups SET archived_at=1");
  await sendAsk(a, b);
  await passes([a, b]);
  // It is not left pending: A knows the Request, B has it in Inbox of #all.
  expect(unsent(a)).toBe(0);
  const code = await inboxCode(b);
  expect(count(b, `SELECT count(*) AS n FROM work_requests WHERE chat_id='${b.pid}'`)).toBe(1);
  expect((await get(b, b.alex, `/requests/${code}`)).state).toBe("inbox");
  expect((await get(a, a.alex, T1)).ask).toMatchObject({ state: "inbox", open: true });
  stop(a, b);
});

test("an offer that cannot be applied ends refused with its reason, it does not wait", async () => {
  const [a, b] = await linkedPair();
  // Nobody here can receive it: no group, no person.
  exec(b, "UPDATE principals SET removed_at=1");
  await sendAsk(a, b);
  await passes([a, b]);
  expect(unsent(a)).toBe(0);
  expect(count(b, "SELECT count(*) AS n FROM work_requests")).toBe(0);
  const t = await get(a, a.alex, T1);
  expect(t.state).toBe("ready");
  expect(t.ask).toMatchObject({ open: false, outcome: "cancelled" });
  expect(JSON.stringify(t.ask)).toContain("no person who can receive an ask");
  stop(a, b);
});

test("an offer sent again whose Request exists gets its acknowledgement before any group is chosen", async () => {
  const [a, b] = await linkedPair();
  await sendAsk(a, b);
  await passes([a, b]);
  const code = await inboxCode(b);
  // The answer was lost: A has the offer unsent again, and B has no place for a new ask.
  exec(a, "UPDATE work_ask_outbox SET sent_at=NULL, next_at=0");
  exec(a, "UPDATE work_asks SET peer_request=NULL, peer_state=NULL");
  exec(b, "UPDATE groups SET archived_at=1; UPDATE principals SET removed_at=1");
  later(60_000, a, b);
  await passes([a, b]);
  expect(unsent(a)).toBe(0);
  expect(count(b, "SELECT count(*) AS n FROM work_requests")).toBe(1);
  expect((await get(a, a.alex, T1)).ask).toMatchObject({ open: true, state: "inbox" });
  expect(code).toBe("need");
  stop(a, b);
});

test("a revoked link abandons the pending operations: none is marked sent", async () => {
  const [a, b] = await linkedPair();
  a.srv.state.egress = newEgress([]);
  await sendAsk(a, b);
  await passes([a, b]);
  expect(unsent(a)).toBe(1);
  await ok(call(a.srv, "DELETE", path(a, `/links/${linkOf(a).id}`), a.alex));
  expect(unsent(a)).toBe(0);
  expect(count(a, "SELECT count(*) AS n FROM work_ask_outbox WHERE sent_at IS NOT NULL")).toBe(0);
  expect(count(a, "SELECT count(*) AS n FROM work_ask_outbox WHERE abandoned_at IS NOT NULL")).toBe(
    1,
  );
  stop(a, b);
});
