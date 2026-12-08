/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The thread of an ask and its outbox: both sides read the same messages in
// the same order, and what the other side has not received is sent again.

import { expect, test } from "bun:test";
import { write } from "../src/conn.ts";
import { retryWait } from "../src/project/proposal-sends.ts";
import { workRequests } from "../src/project/work.ts";
import {
  dropAskOutbox,
  enqueueAsk,
  workAskDue,
  workAskFailed,
  workAskSent,
  workAskStart,
} from "../src/project/work-ask-outbox.ts";
import {
  workAskThread,
  workAskThreadOfRequest,
  workAskThreadOfTicket,
  workPostAsk,
} from "../src/project/work-ask-thread.ts";
import { ask, LA, LB, pair, pump, queueUpdate, rows } from "./ask-support.ts";
import { thrown } from "./support.ts";

const view = (m: {
  position: number | null;
  author: string;
  author_project: string;
  text: string;
}) => [m.position, m.author, m.author_project, m.text];

test("both sides read the same thread in the order the asked project gave", () => {
  const { a, b, t } = pair();
  ask(a, t);
  expect(pump(a, b, LB, 1000)).toEqual(["offer"]);
  const request = workRequests(b.db, ["inbox"])[0];
  if (request === undefined) throw new Error("no Request in B");
  // A posts while the other side is away: its message is pending, not numbered.
  workPostAsk(
    a.db,
    LA,
    "K1",
    { id: "M1", author: "alex", author_project: "shop-a", text: "first, from A" },
    a.by(1010),
  );
  expect(workAskThreadOfTicket(a.db, "T1").map((m) => m.position)).toEqual([null]);
  // B posts too (its side numbers at once), before it hears A's message.
  workPostAsk(
    b.db,
    LB,
    "K1",
    { id: "M2", author: "bob", author_project: "shop-b", text: "second, from B" },
    b.by(1020),
  );
  expect(workAskThreadOfRequest(b.db, request.id).map((m) => m.position)).toEqual([1]);
  // A's pending message is shown after the numbered ones until it is acknowledged.
  pump(b, a, LA, 1030);
  expect(workAskThread(a.db, LA, "K1").map(view)).toEqual([
    [1, "bob", "shop-b", "second, from B"],
    [null, "alex", "shop-a", "first, from A"],
  ]);
  // The delivery to B numbers A's message and sends the number back.
  expect(pump(a, b, LB, 1040)).toEqual(["message"]);
  expect(pump(b, a, LA, 1050)).toEqual(["ack"]);
  const same = [
    [1, "bob", "shop-b", "second, from B"],
    [2, "alex", "shop-a", "first, from A"],
  ];
  expect(workAskThread(a.db, LA, "K1").map(view)).toEqual(same);
  expect(workAskThread(b.db, LB, "K1").map(view)).toEqual(same);
  // Messages sent twice are kept once; a message reused for other words is refused.
  workPostAsk(
    a.db,
    LA,
    "K1",
    { id: "M1", author: "alex", author_project: "shop-a", text: "first, from A" },
    a.by(1060),
  );
  expect(workAskThread(a.db, LA, "K1")).toHaveLength(2);
  expect(
    thrown(() =>
      workPostAsk(
        a.db,
        LA,
        "K1",
        { id: "M1", author: "alex", author_project: "shop-a", text: "changed" },
        a.by(1061),
      ),
    ).detail.kind,
  ).toBe("idempotency_key_reused");
  // A delivered again (the answer was lost): no second copy, no second number.
  write(a.db, (c) =>
    enqueueAsk(
      c,
      LA,
      "K1",
      "out",
      {
        kind: "message",
        id: "M1",
        author: "alex",
        author_project: "shop-a",
        text: "first, from A",
        created_at: 1060,
        position: null,
      },
      1070,
    ),
  );
  pump(a, b, LB, 1070);
  expect(workAskThread(b.db, LB, "K1").map(view)).toEqual(same);
  // The thread closes with the ask on the Ticket's side.
  queueUpdate(b, "K1", { request: "abc", state: "done", outcome: "done", data: "{}" }, 1080);
  expect(pump(b, a, LA, 1080)).toEqual(["update"]);
  expect(
    thrown(() =>
      workPostAsk(
        a.db,
        LA,
        "K1",
        { id: "M9", author: "alex", author_project: "shop-a", text: "late" },
        a.by(1090),
      ),
    ).detail,
  ).toMatchObject({ kind: "work_rule" });
});

test("entries are sent in order, one in flight, and tried again with growing waits", () => {
  const { a, t } = pair();
  ask(a, t);
  write(a.db, (c) => {
    enqueueAsk(c, LA, "K1", "out", { kind: "message", id: "M1" }, 100);
    enqueueAsk(c, LA, "K1", "out", { kind: "message", id: "M2" }, 100);
  });
  // The first unsent entry only: the ones behind it wait.
  const due = workAskDue(a.db, 1000);
  expect(due.map((e) => JSON.parse(e.event).kind)).toEqual(["offer"]);
  const first = due[0]?.seq ?? 0;
  expect(workAskStart(a.db, first, 1000)).toBe(true);
  // Started: it is not due again at once (a crash leaves it to be tried again), and not started twice.
  expect(workAskDue(a.db, 1001)).toEqual([]);
  expect(workAskStart(a.db, first, 1001)).toBe(false);
  // It failed: the next try is later each time, and at least as late as the peer asked.
  workAskFailed(a.db, first, "peer away", null, 2000);
  const waits: number[] = [];
  for (let i = 0; i < 3; i++) {
    const at = rows<{ next_at: number; attempts: number }>(
      a,
      `SELECT next_at, attempts FROM work_ask_outbox WHERE seq=${first}`,
    )[0];
    waits.push(at?.next_at ?? 0);
    expect(at?.attempts).toBe(i + 1);
    expect(workAskDue(a.db, (at?.next_at ?? 0) - 1)).toEqual([]);
    expect(workAskDue(a.db, at?.next_at ?? 0).map((e) => e.seq)).toEqual([first]);
    workAskFailed(a.db, first, "peer away", null, at?.next_at ?? 0);
  }
  expect(waits[0]).toBe(2000 + retryWait(0, null));
  expect(waits[1]).toBe((waits[0] ?? 0) + retryWait(1, null));
  expect(waits[2]).toBe((waits[1] ?? 0) + retryWait(2, null));
  expect((waits[2] ?? 0) - (waits[1] ?? 0)).toBeGreaterThan((waits[1] ?? 0) - (waits[0] ?? 0));
  // The peer asked for a long wait (a fourth failure here): that wait is kept.
  workAskFailed(a.db, first, "busy", Number.MAX_SAFE_INTEGER, 50000);
  expect(
    rows<{ next_at: number }>(a, `SELECT next_at FROM work_ask_outbox WHERE seq=${first}`)[0]
      ?.next_at,
  ).toBe(50000 + retryWait(4, Number.MAX_SAFE_INTEGER));
  // Acknowledged: the next entry is due, and the sent one never again.
  workAskSent(a.db, first, 60000);
  expect(workAskDue(a.db, 60000).map((e) => JSON.parse(e.event).id)).toEqual(["M1"]);
  // Nothing goes over a link that is not active.
  write(a.db, (c) => c.run("UPDATE links SET state='revoked' WHERE id='LA'"));
  expect(workAskDue(a.db, 60000)).toEqual([]);
  // What is dropped is abandoned, not sent: sent stays for the one the peer acknowledged.
  write(a.db, (c) => dropAskOutbox(c, LA, "K1", "out", 70000));
  const n = (where: string) =>
    rows<{ n: number }>(a, `SELECT count(*) AS n FROM work_ask_outbox WHERE ${where}`)[0]?.n;
  expect(n("sent_at IS NULL AND abandoned_at IS NULL")).toBe(0);
  expect(n("sent_at IS NOT NULL")).toBe(1);
  expect(n("abandoned_at=70000")).toBe(2);
});
