/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Tickets on the board in the store (hitmeup-store tests/work_tickets.rs):
// when one may be written and started, what it waits for, the intent to
// hand it out, a round of fixes, and what new criteria do to an acceptance.

import { expect, test } from "bun:test";
import { eventsAfter, lastEventSeq } from "../src/project/events.ts";
import { putGroupMember, removeGroupMember } from "../src/project/groups.ts";
import { message } from "../src/project/message-reads.ts";
import {
  type Ticket,
  workBlockers,
  workLog,
  workRequest,
  workTicket,
} from "../src/project/work.ts";
import { workDispatchOpen } from "../src/project/work-dispatch.ts";
import { type TicketEdit, workEditTicket } from "../src/project/work-ticket-edit.ts";
import { workMoveTicket } from "../src/project/work-tickets.ts";
import { type Board, lineIn, move, newBoard, post } from "./board-support.ts";
import { thrown } from "./support.ts";

const rule = (e: { detail: { kind: string } }, has: string) =>
  e.detail.kind === "work_rule" && "message" in e.detail && String(e.detail.message).includes(has);

const intents = (b: Board) =>
  workDispatchOpen(b.db).map((i) => [i.ticket_id, i.ticket_rev, i.purpose]);

function request(b: Board, key: string) {
  const r = workRequest(b.db, key);
  if (r === null) throw new Error(`no request ${key}`);
  return r;
}

test("a ticket is ready only in a building request with its blockers done", () => {
  const b = newBoard();
  const r = b.moved(b.request("R1", "site"), "shaping");
  // Not written in Inbox; written in Shaping, but not started there.
  const other = b.request("R9", "other");
  expect(thrown(() => b.tryTicket("T9", other)).detail.kind).toBe("work_rule");
  let t1 = b.ticket("T1", "site");
  const first = t1;
  expect(
    rule(
      thrown(() => b.go(first, "ready")),
      "Building",
    ),
  ).toBe(true);
  // The Request changed (a Ticket was written): read it again.
  expect(thrown(() => b.spec(r, "s")).detail.kind).toBe("stale");
  b.moved(b.spec(request(b, "site"), "s"), "building");
  const t2 = b.ticket("T2", "site", ["T1"]);
  const waits = workBlockers(b.db, "T2");
  expect(waits.map((w) => [w.name, w.state])).toEqual([["site#1", "backlog"]]);
  expect(thrown(() => b.go(t2, "ready")).detail).toEqual({ kind: "blocked", by: "site#1" });
  // A Ready Ticket has one open intent to hand it out; it ends with Ready.
  t1 = b.go(t1, "ready");
  expect(intents(b)).toEqual([["T1", t1.rev, "build"]]);
  // An edit of a Ready Ticket: the intent is for its new revision.
  let [now, line] = b.tick();
  t1 = workEditTicket(
    b.db,
    "T1",
    t1.rev,
    { title: "Write the page well" },
    b.by(now),
    post(line, t1.thread_id, now),
  );
  expect(intents(b)).toEqual([["T1", t1.rev, "build"]]);
  t1 = b.go(t1, "backlog");
  expect(intents(b)).toEqual([]);
  // No circle, and nothing of a refused edit is kept.
  [now, line] = b.tick();
  const held = t1;
  const circle = thrown(() =>
    workEditTicket(
      b.db,
      "T1",
      held.rev,
      { blocked_by: ["T2"] },
      b.by(now),
      post(line, held.thread_id, now),
    ),
  );
  expect(rule(circle, "circle")).toBe(true);
  expect(message(b.db, line)).toBeNull();
  // A refused edit keeps nothing.
  expect(workBlockers(b.db, "T1")).toEqual([]);
});

test("a new ticket is ready at once in a building request with no open blocker", () => {
  const b = newBoard();
  b.moved(b.request("R2", "shape"), "shaping");
  // Shaping: stays in Backlog, no intent.
  const shaped = b.ticket("S1", "shape");
  expect(shaped.state).toBe("backlog");
  b.building("R1", "site");
  const t1 = b.ticket("T1", "site");
  expect(t1.state).toBe("ready");
  expect(intents(b)).toEqual([["T1", t1.rev, "build"]]);
  // A blocker that is not Done keeps it in Backlog.
  const t2 = b.ticket("T2", "site", ["T1"]);
  expect(t2.state).toBe("backlog");
  expect(intents(b).map((i) => i[0])).toEqual(["T1"]);
});

test("a ticket goes by hand to accepted and back for a fix", () => {
  const b = newBoard();
  b.building("R1", "site");
  let t = b.go(b.ticket("T1", "site"), "ready");
  // Running needs a holder.
  const ready = t;
  expect(thrown(() => b.goAs(ready, move({ to: "running" }))).detail.kind).toBe("work_rule");
  t = b.go(t, "running");
  expect(t.holder).toBe("A");
  t = b.go(t, "review");
  expect(t.holder).toBeNull();
  t = b.go(t, "ready");
  expect([t.purpose, t.fix_round]).toEqual(["fix", 1]);
  expect(workDispatchOpen(b.db)[0]?.purpose).toBe("fix");
  t = b.go(b.go(b.go(t, "running"), "review"), "accepted");
  // New criteria end the acceptance; the same criteria do not.
  const edit = (t: Ticket, e: TicketEdit) => {
    const [now, line] = b.tick();
    return workEditTicket(b.db, "T1", t.rev, e, b.by(now), post(line, t.thread_id, now));
  };
  t = edit(t, { criteria: t.criteria, title: "Page" });
  expect([t.state, t.criteria_rev, t.title]).toEqual(["accepted", 1, "Page"]);
  t = edit(t, { criteria: '[{"id":"c1","text":"it has a title"}]' });
  expect([t.state, t.criteria_rev]).toEqual(["review", 2]);
  // A review to do again.
  expect(t.waits).toBe("person");
  // The journal has every change, each with its line.
  const log = workLog(b.db, "T1");
  // The Ticket came back for a fix once (fix_round 1), so the criteria edit also
  // restarts the count of failed reviews: one more entry, same revision (370b1210).
  expect(log.length).toBe(t.rev + 1);
  const restarted = log.filter((l) => l.op === "count_restarted");
  expect(restarted.length).toBe(1);
  expect(restarted[0]?.rev).toBe(t.rev);
  expect(log.every((l) => l.message_id !== null)).toBe(true);
  // Each new Ticket is in its Request's journal and thread too.
  const r = request(b, "site");
  const parent = workLog(b.db, r.id).pop();
  expect([parent?.op, parent?.note, parent?.rev]).toEqual(["ticket", "site#1", r.rev]);
  expect(message(b.db, parent?.message_id ?? "")?.thread_id).toBe(r.thread_id);
});

test("a ticket waits for Tickets of its project, of any group, and a seat that ended stops a change", () => {
  const b = newBoard();
  b.group("G1");
  const here = b.build(b.requestIn("G1", "R1", "site"));
  b.building("R2", "other");
  const outside = b.ticket("T9", "other");
  // An id of no Ticket of the project is no blocker; a Ticket of another group is one.
  expect(
    rule(
      thrown(() => b.tryTicket("T1", here, ["NOPE"])),
      "Tickets of its project",
    ),
  ).toBe(true);
  const waiting = b.tryTicket("T0", here, [outside.id]);
  expect([waiting.state, workBlockers(b.db, waiting.id).map((x) => x.name)]).toEqual([
    "backlog",
    ["other#1"],
  ]);
  const t1 = b.tryTicket("T1", workRequest(b.db, "R1") ?? here);
  // A right that rests on a role is gone with the role (alex has none).
  const [now, line] = b.tick();
  const lead = { ...b.by(now), role: "coordinator" };
  const gone = thrown(() =>
    workMoveTicket(
      b.db,
      t1.id,
      t1.rev,
      move({ to: "cancelled" }),
      lead,
      lineIn("G1", line, t1.thread_id, now),
    ),
  );
  expect(gone.detail.kind).toBe("forbidden");
  // alex loses his seat in G1: nothing of his next change is written.
  removeGroupMember(b.db, "G1", "A", "B", 500);
  const seq = lastEventSeq(b.db);
  expect(thrown(() => b.go(t1, "cancelled")).detail.kind).toBe("forbidden");
  expect(thrown(() => b.requestIn("G1", "R3", "late")).detail.kind).toBe("forbidden");
  expect(eventsAfter(b.db, seq, 10)).toEqual([]);
  expect(workTicket(b.db, "R1", 2)?.state).toBe("ready"); // PROD_CODE_MANUAL_RENAME=1
});

test("a seat that began again does not reach back in a from_join group", () => {
  const b = newBoard();
  b.group("G2", "from_join");
  const old = b.requestIn("G2", "R1", "site");
  // alex leaves and takes a seat again: the Request is from before it.
  removeGroupMember(b.db, "G2", "A", "B", 500);
  putGroupMember(b.db, "G2", "A", "admin", "B", 501);
  const seq = lastEventSeq(b.db);
  expect(thrown(() => b.moved(old, "shaping")).detail.kind).toBe("forbidden");
  expect(lastEventSeq(b.db)).toBe(seq);
  // What he writes now is his to change.
  expect(b.moved(b.requestIn("G2", "R2", "next"), "shaping").state).toBe("shaping");
});
