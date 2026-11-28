/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Requests on the board in the store (hitmeup-store tests/work.rs): every
// change is checked against the item's revision and is written with its
// thread line and its journal entry, or not at all. Tickets:
// work-tickets.test.ts.

import { expect, test } from "bun:test";
import { eventsAfter, lastEventSeq } from "../src/project/events.ts";
import { message } from "../src/project/message-reads.ts";
import { workLog, workRequest, workRequests, workTicket } from "../src/project/work.ts";
import { workDispatchOpen } from "../src/project/work-dispatch.ts";
import { workNewRequest } from "../src/project/work-requests.ts";
import { move, newBoard, post } from "./board-support.ts";
import { thrown } from "./support.ts";

const rule = (e: { detail: { kind: string } }, has: string) =>
  e.detail.kind === "work_rule" && "message" in e.detail && String(e.detail.message).includes(has);

test("a request is made with its thread, its journal and its event", () => {
  const b = newBoard();
  const before = lastEventSeq(b.db);
  const r = b.request("R1", "site");
  expect([r.state, r.rev, r.code]).toEqual(["inbox", 1, "site"]);
  // Its thread is its first line, which is a message of the group.
  const line = message(b.db, r.thread_id);
  expect(line?.kind).toBe("event");
  expect(line?.thread_id).toBe(r.thread_id);
  const log = workLog(b.db, "R1");
  expect(log.length).toBe(1);
  expect([log[0]?.op, log[0]?.to_state]).toEqual(["created", "inbox"]);
  expect(log[0]?.message_id).toBe(r.thread_id);
  // The line's event and the item's event.
  expect(eventsAfter(b.db, before, 10).map((e) => e.kind)).toEqual([
    "message.created",
    "work.updated",
  ]);
  // By code in any case, and by id.
  expect(workRequest(b.db, "SITE")?.id).toBe("R1");
  expect(workRequest(b.db, "R1")?.code).toBe("site");
  // The same code again is a name taken, and writes nothing.
  const [now, id] = b.tick();
  const again = { id: "R2", code: "Site", title: "t", text: "", chat_id: "P1" };
  expect(
    thrown(() => workNewRequest(b.db, again, b.by(now), post(id, id, now), null)).detail.kind,
  ).toBe("name_taken");
  expect(message(b.db, id)).toBeNull();
});

test("a change at an old revision changes nothing", () => {
  const b = newBoard();
  const r = b.request("R1", "site");
  const shaped = b.moved(r, "shaping");
  expect([shaped.state, shaped.rev]).toEqual(["shaping", 2]);
  // The same move again (the revision read before): stale, nothing written.
  const seq = lastEventSeq(b.db);
  expect(thrown(() => b.moved(r, "shaping")).detail).toEqual({ kind: "stale", rev: 2 });
  expect(lastEventSeq(b.db)).toBe(seq);
  expect(workLog(b.db, "R1").length).toBe(2);
});

test("a request is built only from a spec and done only with no open ticket", () => {
  const b = newBoard();
  let r = b.moved(b.request("R1", "site"), "shaping");
  expect(
    rule(
      thrown(() => b.moved(r, "building")),
      "spec",
    ),
  ).toBe(true);
  r = b.spec(r, "Goal: one page.");
  expect([r.spec_rev, r.accepted_spec_rev]).toEqual([1, null]);
  r = b.moved(r, "building");
  expect(r.accepted_spec_rev).toBe(1);
  // The spec is not written outside Shaping.
  const built = r;
  expect(thrown(() => b.spec(built, "x")).detail.kind).toBe("work_rule");
  const t = b.ticket("T1", "site");
  expect([t.n, t.state, t.code]).toEqual([1, "backlog", "site"]);
  const now = workRequest(b.db, "site");
  if (now === null) throw new Error("no request");
  expect(now.next_ticket).toBe(2);
  expect(
    rule(
      thrown(() => b.moved(now, "done")),
      "site#1",
    ),
  ).toBe(true);
  expect(b.go(t, "cancelled").state).toBe("cancelled");
  expect(b.moved(now, "done").state).toBe("done");
});

test("a cancelled request cancels its open tickets and waits for one in the queue", () => {
  const b = newBoard();
  const built = b.building("R1", "site");
  const t1 = b.ticket("T1", "site");
  const fresh = b.ticket("T2", "site");
  b.go(t1, "ready");
  // A v61-style Queue Ticket without a journaled outcome remains pending.
  const t2 = b.goAs(fresh, move({ to: "queue" }));
  expect(
    rule(
      thrown(() => b.go(t2, "cancelled")),
      "landing",
    ),
  ).toBe(true);
  const read = workRequest(b.db, built.id);
  if (read === null) throw new Error("no request");
  const r = b.moved(read, "cancelled");
  // Not said as cancelled.
  expect([r.state, r.cancel_pending]).toEqual(["building", true]);
  expect(workTicket(b.db, "R1", 1)?.state).toBe("cancelled");
  expect(workTicket(b.db, "R1", 2)?.state).toBe("queue");
  expect(workDispatchOpen(b.db)).toEqual([]);
  // The line says what was done (it waits), not what was asked.
  const last = workLog(b.db, "R1").pop();
  expect(last?.op).toBe("cancel_pending");
  expect(message(b.db, last?.message_id ?? "")?.body).toBe("the cancel waits");
  // The cancelled Ticket has the line in its own thread.
  const c1 = workTicket(b.db, "R1", 1);
  const end = workLog(b.db, c1?.id ?? "").pop();
  expect(message(b.db, end?.message_id ?? "")?.thread_id).toBe(c1?.thread_id ?? "");
  // No new Ticket, and no other move, for a Request that is being cancelled.
  expect(thrown(() => b.tryTicket("T3", r)).detail.kind).toBe("work_rule");
  expect(
    rule(
      thrown(() => b.moved(r, "done")),
      "landing",
    ),
  ).toBe(true);
  // A direct move cannot substitute for the Queue's remote observation.
  const q = workTicket(b.db, "R1", 2);
  if (q === null) throw new Error("no ticket");
  expect(thrown(() => b.goAs(q, move({ to: "done" }))).detail.kind).toBe("work_rule");
  const again = b.moved(r, "cancelled");
  expect([again.state, again.cancel_pending]).toEqual(["building", true]);
  expect(workTicket(b.db, "R1", 2)?.state).toBe("queue");
});

test("a repeated create with its key makes one item", () => {
  const b = newBoard();
  const op = {
    principal: "A",
    endpoint: "POST /v1/projects/P1/requests",
    key: "k1",
    digest: new Uint8Array(32).fill(7),
    status: 201,
    response: "",
    expires_at: 1_000_000,
  };
  const r = { id: "R1", code: "site", title: "t", text: "", chat_id: "P1" };
  const first = workNewRequest(b.db, r, b.by(101), post("M1", "M1", 101), op);
  expect("done" in first).toBe(true);
  const second = workNewRequest(
    b.db,
    { ...r, id: "R2", code: "site2" },
    b.by(102),
    post("M2", "M2", 102),
    op,
  );
  expect(second).toEqual({ replayed: { status: 201, response: "R1" } });
  expect(workRequests(b.db, []).length).toBe(1);
  expect(message(b.db, "M2")).toBeNull();
});
