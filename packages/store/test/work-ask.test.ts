/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Asks between projects in the store: the offer received once, the hold an
// open ask puts on its Ticket and its release, and what ends an ask.

import { expect, test } from "bun:test";
import { read, write } from "../src/conn.ts";
import { revokeLink } from "../src/project/links.ts";
import { ticketTx, workRequests, workTicketById } from "../src/project/work.ts";
import { workAskById, workAskOrigin, workAsks, workOpenAsk } from "../src/project/work-ask.ts";
import {
  enqueueAsk,
  workAskDue,
  workAskFailed,
  workAskSent,
  workAskStart,
  workAskUnsent,
} from "../src/project/work-ask-outbox.ts";
import { workReceiveAsk, workReceivedAsk } from "../src/project/work-ask-receive.ts";
import { workAskAllowed, workWithdrawAsk } from "../src/project/work-ask-send.ts";
import { workAskActor, workAskTarget } from "../src/project/work-ask-target.ts";
import { claimGuard } from "../src/project/work-delegate.ts";
import { workDispatchOpen } from "../src/project/work-dispatch.ts";
import { releaseDependents } from "../src/project/work-shape.ts";
import { immediate } from "../src/tx.ts";
import { ask, LA, LB, link, pair, rows, tell } from "./ask-support.ts";
import { type Board, lineIn, move } from "./board-support.ts";
import { thrown } from "./support.ts";

const intents = (b: Board) => workDispatchOpen(b.db).map((i) => [i.ticket_id, i.purpose]);
const state = (b: Board, id: string) => workTicketById(b.db, id)?.state;
const rule = (e: { detail: { kind: string } }, has: string) =>
  e.detail.kind === "work_rule" && "message" in e.detail && String(e.detail.message).includes(has);

test("recording the same offer twice makes one Request in Inbox", () => {
  const { b } = pair();
  const offer = {
    link: LB,
    id: "K1",
    origin_project: "shop-a",
    ticket_name: "site#1",
    ticket_title: "Write the page",
    title: "Need an API",
    text: "Add /v1/x please.",
    asker: "alex",
  };
  const first = workReceiveAsk(b.db, offer, b.by(500), lineIn("P1", "O1", "O1", 500));
  expect([first.state, first.title, first.origin]).toEqual(["inbox", "Need an API", null]);
  expect(first.code).toBe("need");
  // The same ask again (a network retry), with another line id: the same Request.
  const again = workReceiveAsk(b.db, offer, b.by(501), lineIn("P1", "O2", "O2", 501));
  expect(again.id).toBe(first.id);
  expect(workRequests(b.db, []).map((r) => r.id)).toEqual([first.id]);
  expect(rows(b, "SELECT count(*) AS n FROM work_ask_origins")).toEqual([{ n: 1 }]);
  const second = workReceiveAsk(
    b.db,
    { ...offer, id: "K2" },
    b.by(502),
    lineIn("P1", "O3", "O3", 502),
  );
  expect(second.code).toBe("need2");
  // Named for who asked: the project, its Ticket (name and title) and the person.
  const o = workAskOrigin(b.db, first.id);
  expect([o?.origin_project, o?.origin_ticket, o?.origin_title, o?.asker]).toEqual([
    "shop-a",
    "site#1",
    "Write the page",
    "alex",
  ]);
  expect(o?.undeliverable).toBe(false);
  // Another ask of the same id and other words is a misuse of the key.
  expect(
    thrown(() =>
      workReceiveAsk(b.db, { ...offer, text: "Other" }, b.by(502), lineIn("P1", "O3", "O3", 502)),
    ).detail.kind,
  ).toBe("idempotency_key_reused");
  // A project without an active link is not heard.
  link(b, "LX", "gone", "revoked");
  const dead = thrown(() =>
    workReceiveAsk(
      b.db,
      { ...offer, link: "LX", id: "K9" },
      b.by(503),
      lineIn("P1", "O4", "O4", 503),
    ),
  );
  expect(rule(dead, "not active")).toBe(true);
  expect(workRequests(b.db, [])).toHaveLength(2);
});

test("an open ask holds its Ticket out of Ready and cannot be claimed", () => {
  const { a, t } = pair();
  expect(intents(a)).toEqual([["T1", "build"]]);
  const made = ask(a, t);
  expect([made.outcome, made.asker_name, made.peer_request]).toEqual([null, "alex", null]);
  // It waits in Backlog with no intent to hand out, and says for what.
  expect(state(a, "T1")).toBe("backlog");
  expect(intents(a)).toEqual([]);
  expect(workOpenAsk(a.db, "T1")?.id).toBe("K1");
  const held = workTicketById(a.db, "T1");
  if (held === null) throw new Error("no T1");
  expect(thrown(() => a.go(held, "ready")).detail).toEqual({ kind: "blocked", by: "shop-b" });
  expect(thrown(() => a.go(held, "running")).detail.kind).toBe("blocked");
  // No Runner claims it, whatever the board holds for it.
  const claim = thrown(() => read(a.db, (c) => claimGuard(c, ticketTx(c, "T1") ?? held, "build")));
  expect(claim.detail).toEqual({ kind: "blocked", by: "shop-b" });
  // The peer's Request and its state are shown as they arrive; a repeat is no change.
  expect(tell(a, LA, "K1", { request: "abc", state: "shaping" }, 600)).toBe(true);
  expect(tell(a, LA, "K1", { request: "abc", state: "shaping" }, 601)).toBe(false);
  expect(tell(a, LA, "K1", { state: "building" }, 602)).toBe(true);
  const seen = workAskById(a.db, LA, "K1");
  expect([seen?.peer_request, seen?.peer_state]).toEqual(["abc", "building"]);
  expect(thrown(() => a.go(held, "ready")).detail).toEqual({ kind: "blocked", by: "shop-b/abc" });
  expect(state(a, "T1")).toBe("backlog");
  // The end: Ready again with an intent for its new revision.
  expect(
    tell(a, LA, "K1", { outcome: "done", data: '{"commits":[{"title":"x","sha":"1f"}]}' }, 700),
  ).toBe(true);
  const ready = workTicketById(a.db, "T1");
  expect(ready?.state).toBe("ready");
  expect(intents(a)).toEqual([["T1", "build"]]);
  const ended = workAskById(a.db, LA, "K1");
  expect([ended?.outcome, ended?.peer_state, ended?.outcome_data]).toEqual([
    "done",
    "done",
    '{"commits":[{"title":"x","sha":"1f"}]}',
  ]);
  expect(workOpenAsk(a.db, "T1")).toBeNull();
  // The end is received once; a late word of the peer changes nothing.
  expect(tell(a, LA, "K1", { outcome: "cancelled" }, 701)).toBe(false);
  expect(workAskById(a.db, LA, "K1")?.outcome).toBe("done");
  expect(intents(a)).toEqual([["T1", "build"]]);
});

test("the end of an ask leaves a Ticket in Backlog while another blocker holds it", () => {
  const { a } = pair();
  a.ticket("T2", "site");
  const t3 = a.ticket("T3", "site", ["T2"]);
  // A planned Ticket (as the Coordinator made it): released when its blockers land.
  write(a.db, (c) => c.run("INSERT INTO work_shape_tickets(ticket_id) VALUES('T3')"));
  ask(a, t3, "K3");
  expect(state(a, "T3")).toBe("backlog");
  // The blocker lands while the ask is open: the Ticket is not promoted.
  write(a.db, (c) =>
    immediate(c, (tx) => {
      tx.run("UPDATE work_tickets SET state='done' WHERE id='T2'");
      const blocker = ticketTx(tx, "T2");
      if (blocker === null) throw new Error("no T2");
      releaseDependents(a.db, tx, blocker, a.by(800), null, 0, "done", null);
    }),
  );
  expect(state(a, "T3")).toBe("backlog");
  expect(intents(a).filter(([id]) => id === "T3")).toEqual([]);
  // The ask ends and nothing else holds it: Ready.
  expect(tell(a, LA, "K3", { outcome: "cancelled", data: '{"note":"no"}' }, 801)).toBe(true);
  expect(state(a, "T3")).toBe("ready");
  expect(intents(a).filter(([id]) => id === "T3")).toEqual([["T3", "build"]]);
  // Another Ticket whose blocker is still open stays in Backlog when its ask ends.
  a.ticket("T4", "site");
  const t5 = a.ticket("T5", "site", ["T4"]);
  ask(a, t5, "K5");
  expect(tell(a, LA, "K5", { outcome: "done" }, 802)).toBe(true);
  expect(state(a, "T5")).toBe("backlog");
  expect(intents(a).filter(([id]) => id === "T5")).toEqual([]);
  expect(workOpenAsk(a.db, "T5")).toBeNull();
});

test("an ask keeps the wait for a person of a Ticket paused at the failed-run limit", () => {
  const { a, t } = pair();
  // As the failed-run limit leaves it: Ready, waiting for a person, no intent.
  write(a.db, (c) => {
    c.run("UPDATE work_dispatch SET state='retired' WHERE ticket_id='T1'");
    c.run("UPDATE work_tickets SET waits='person' WHERE id='T1'");
  });
  expect(intents(a)).toEqual([]);
  ask(a, t);
  expect(workTicketById(a.db, "T1")?.waits).toBe("person");
  expect(tell(a, LA, "K1", { outcome: "done" }, 900)).toBe(true);
  // The ask is over, the person has not restarted it: still no intent to claim.
  const after = workTicketById(a.db, "T1");
  expect([after?.state, after?.waits]).toEqual(["ready", "person"]);
  expect(intents(a)).toEqual([]);
});

test("asking is refused for a running or done Ticket and without an active link", () => {
  const { a, t } = pair();
  // Ready Tickets ask; running and done ones do not.
  const running = a.go(t, "running");
  const e1 = thrown(() => ask(a, running));
  expect(rule(e1, "while it is running")).toBe(true);
  expect(state(a, "T1")).toBe("running");
  write(a.db, (c) => c.run("UPDATE work_tickets SET state='done' WHERE id='T1'"));
  expect(
    rule(
      thrown(() => ask(a, running)),
      "done",
    ),
  ).toBe(true);
  // A project with no link, or only a revoked one, is not asked.
  const t2 = a.go(a.ticket("T2", "site"), "ready");
  expect(
    rule(
      thrown(() => ask(a, t2, "K2", { link: "NOPE" })),
      "active link",
    ),
  ).toBe(true);
  link(a, "LR", "old", "revoked");
  expect(
    rule(
      thrown(() => ask(a, t2, "K2", { link: "LR" })),
      "active link",
    ),
  ).toBe(true);
  expect(state(a, "T2")).toBe("ready");
  expect(intents(a)).toEqual([["T2", "build"]]);
  expect(rows(a, "SELECT count(*) AS n FROM work_asks")).toEqual([{ n: 0 }]);
  expect(rows(a, "SELECT count(*) AS n FROM work_ask_outbox")).toEqual([{ n: 0 }]);
});

test("asking is accepted only while a Ticket waits for a person", () => {
  const { a } = pair();
  const set = (id: string, st: string) =>
    write(a.db, (c) => c.run("UPDATE work_tickets SET state=?2 WHERE id=?1", [id, st]));
  const refused = (id: string, key: string) => {
    const t = workTicketById(a.db, id);
    if (t === null) throw new Error(`no ${id}`);
    return thrown(() => ask(a, t, key));
  };
  // Queue (checking or landing), Running, Done, Cancelled and Superseded refuse.
  for (const st of ["queue", "running", "done", "cancelled", "superseded"]) {
    const t = a.ticket(`Q-${st}`, "site");
    set(t.id, st);
    expect(rule(refused(t.id, `K-${st}`), `while it is ${st}`)).toBe(true);
    expect(state(a, t.id)).toBe(st);
  }
  // Review with a Run active refuses; Review waiting for a person accepts.
  const r = a.ticket("TR", "site");
  set("TR", "review");
  write(a.db, (c) =>
    c.run(
      `INSERT INTO work_runs(id,ticket_id,purpose,fence,agent_id,session_id,device_id,mode,ticket_rev,
         criteria_rev,repo,repo_url,base,profile,profile_rev,state,lease_until,claim_key,created_at)
       VALUES('RUN1','TR','review',1,'${a.by(1).actor}','s','d','isolated',1,1,'r','u','b','p',1,'claimed',
         9999999999,'ck',1)`,
    ),
  );
  expect(rule(refused("TR", "KR"), "Run is on it")).toBe(true);
  write(a.db, (c) => c.run("UPDATE work_runs SET state='done' WHERE id='RUN1'"));
  expect(workAskAllowed(a.db, workTicketById(a.db, "TR") ?? r)).toBe(true);
  expect(ask(a, workTicketById(a.db, "TR") ?? r, "KR").outcome).toBeNull();
  // Backlog and Ready accept.
  const b1 = a.ticket("TB", "site");
  set("TB", "backlog");
  expect(ask(a, workTicketById(a.db, "TB") ?? b1, "KB").outcome).toBeNull();
  const rd = a.go(a.ticket("TD", "site"), "ready");
  expect(workAskAllowed(a.db, rd)).toBe(true);
  expect(ask(a, rd, "KD").outcome).toBeNull();
});

test("the same ask sent again is one ask, and a Ticket holds one ask at a time", () => {
  const { a, t } = pair();
  const first = ask(a, t, "K1");
  const rev = workTicketById(a.db, "T1")?.rev ?? 0;
  // A repeat of the command (the ask id is its key) changes nothing, even with the old revision.
  const again = ask(a, t, "K1");
  expect(again).toEqual(first);
  expect(workTicketById(a.db, "T1")?.rev).toBe(rev);
  expect(rows(a, "SELECT count(*) AS n FROM work_asks")).toEqual([{ n: 1 }]);
  expect(rows(a, "SELECT count(*) AS n FROM work_ask_outbox")).toEqual([{ n: 1 }]);
  expect(thrown(() => ask(a, t, "K1", { text: "Other." })).detail.kind).toBe(
    "idempotency_key_reused",
  );
  // A second ask waits for the first to end.
  expect(
    rule(
      thrown(() => ask(a, t, "K2")),
      "already",
    ),
  ).toBe(true);
  expect(tell(a, LA, "K1", { outcome: "cancelled" }, 900)).toBe(true);
  ask(a, t, "K2");
  expect(workAsks(a.db, "T1").map((x) => [x.id, x.outcome])).toEqual([
    ["K2", null],
    ["K1", "cancelled"],
  ]);
});

test("withdrawing, cancelling the Ticket and revoking the link end the ask", () => {
  const { a, b, t } = pair();
  ask(a, t, "K1");
  // Withdrawn before any send was tried: nothing is left to tell.
  const [now, line] = a.tick();
  const cur = workTicketById(a.db, "T1");
  if (cur === null) throw new Error("no T1");
  const out = workWithdrawAsk(
    a.db,
    "T1",
    cur.rev,
    a.by(now),
    lineIn(cur.chat_id, line, cur.thread_id, now),
  );
  expect([out.outcome, state(a, "T1")]).toEqual(["withdrawn", "ready"]);
  expect(workAskUnsent(a.db, LA, "K1")).toEqual([]);
  // Nothing is left to withdraw.
  const after = workTicketById(a.db, "T1");
  const none = thrown(() =>
    workWithdrawAsk(a.db, "T1", after?.rev ?? 0, a.by(now), lineIn("P1", "W9", cur.thread_id, now)),
  );
  expect(rule(none, "no open ask")).toBe(true);
  // Cancelling a Ticket that waits takes its ask back with it.
  const t2 = a.ticket("T2", "site");
  ask(a, t2, "K2");
  const held = workTicketById(a.db, "T2");
  if (held === null) throw new Error("no T2");
  a.goAs(held, move({ to: "cancelled" }));
  expect([workAskById(a.db, LA, "K2")?.outcome, state(a, "T2")]).toEqual([
    "withdrawn",
    "cancelled",
  ]);
  // A revoked link ends the wait with "revoked"; the Ticket is Ready by itself.
  ask(a, workTicketById(a.db, "T1") ?? t, "K3");
  expect(state(a, "T1")).toBe("backlog");
  revokeLink(a.db, LA, 1000);
  const ended = workAskById(a.db, LA, "K3");
  expect([ended?.outcome, state(a, "T1")]).toEqual(["revoked", "ready"]);
  expect(intents(a)).toEqual([["T1", "build"]]);
  expect(workAskUnsent(a.db, LA, "K3")).toEqual([]);
  // The asked side keeps its Request, marked: its answer has nowhere to go.
  const made = workReceiveAsk(
    b.db,
    {
      link: LB,
      id: "K3",
      origin_project: "shop-a",
      ticket_name: "site#1",
      ticket_title: "T",
      title: "A",
      text: "B",
      asker: "alex",
    },
    b.by(1001),
    lineIn("P1", "BO1", "BO1", 1001),
  );
  revokeLink(b.db, LB, 1002);
  expect(workAskOrigin(b.db, made.id)?.undeliverable).toBe(true);
  expect(workRequests(b.db, ["inbox"]).map((r) => r.id)).toEqual([made.id]);
});

test("a revoked link abandons what was pending: nothing becomes sent, and nothing is tried again", () => {
  const { a, t } = pair();
  ask(a, t, "K1");
  write(a.db, (c) => {
    enqueueAsk(c, LA, "K1", "out", { kind: "message", id: "M1" }, 100);
  });
  // The offer was tried and failed; the message behind it never was.
  const [offer] = workAskDue(a.db, 1000);
  if (offer === undefined) throw new Error("no offer due");
  expect(workAskStart(a.db, offer.seq, 1000)).toBe(true);
  workAskFailed(a.db, offer.seq, "peer away", null, 1001);
  revokeLink(a.db, LA, 2000);
  const n = (where: string) =>
    (rows(a, `SELECT count(*) AS n FROM work_ask_outbox WHERE ${where}`)[0] as { n: number }).n;
  expect(n("sent_at IS NOT NULL")).toBe(0);
  expect(n("abandoned_at=2000")).toBe(2);
  // Not even if the link were active again.
  write(a.db, (c) => c.run("UPDATE links SET state='active' WHERE id='LA'"));
  expect(workAskDue(a.db, 9_999_999_999)).toEqual([]);
  expect(workAskStart(a.db, offer.seq, 9_999_999_999)).toBe(false);
  workAskSent(a.db, offer.seq, 9_999_999_999);
  expect(n("sent_at IS NOT NULL")).toBe(0);
});

test("a project with only the built-in group receives an offer there, and knows one it took", () => {
  const { b } = pair();
  const target = workAskTarget(b.db);
  expect(target).toEqual({ chat_id: b.db.projectId, actor: b.by(1).actor });
  expect(workAskActor(b.db, b.db.projectId)).toBe(b.by(1).actor);
  const offer = {
    link: LB,
    id: "K1",
    origin_project: "shop-a",
    ticket_name: "site#1",
    ticket_title: "Write the page",
    title: "Need an API",
    text: "Add /v1/x please.",
    asker: "alex",
  };
  expect(workReceivedAsk(b.db, offer)).toBeNull();
  const made = workReceiveAsk(b.db, offer, b.by(500), lineIn(b.db.projectId, "O1", "O1", 500));
  expect([made.chat_id, made.state]).toEqual([b.db.projectId, "inbox"]);
  // Known, it answers with its Request and needs no group or writer.
  expect(workReceivedAsk(b.db, offer)?.id).toBe(made.id);
  expect(thrown(() => workReceivedAsk(b.db, { ...offer, text: "Other." })).detail.kind).toBe(
    "idempotency_key_reused",
  );
  // Nobody to write: no place for a new ask.
  write(b.db, (c) => c.run("UPDATE principals SET removed_at=1"));
  expect(workAskTarget(b.db)).toBeNull();
  expect(workReceivedAsk(b.db, offer)?.id).toBe(made.id);
});
