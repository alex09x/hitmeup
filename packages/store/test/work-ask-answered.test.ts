/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The outcome `answered` in the store: the asking board ends the ask with the
// text and frees its Ticket; an ask is stored with it (migration 86); the
// asked board queues it, with the planner's message first, and a Request that
// came from no ask queues nothing.

import { expect, test } from "bun:test";
import { write } from "../src/conn.ts";
import { workTicketById } from "../src/project/work.ts";
import { workAskById, workAskOrigin } from "../src/project/work-ask.ts";
import { askAnsweredTx } from "../src/project/work-ask-answer.ts";
import { workAskDue } from "../src/project/work-ask-outbox.ts";
import { postPlannerTx, workAskThread } from "../src/project/work-ask-thread.ts";
import { ask, LA, LB, pair, pump, rows, tell } from "./ask-support.ts";

test("the asking board ends the ask answered with the text and frees its Ticket", () => {
  const { a, t } = pair();
  ask(a, t);
  expect(workTicketById(a.db, "T1")?.state).toBe("backlog");
  expect(tell(a, LA, "K1", { outcome: "answered", data: '{"text":"Use v2."}' }, 700)).toBe(true);
  const ended = workAskById(a.db, LA, "K1");
  expect([ended?.outcome, ended?.outcome_data]).toEqual(["answered", '{"text":"Use v2."}']);
  expect(workTicketById(a.db, "T1")?.state).toBe("ready");
  // A repeat, or a later word, changes nothing; an unknown outcome is not taken.
  expect(tell(a, LA, "K1", { outcome: "answered", data: '{"text":"Again"}' }, 701)).toBe(false);
  expect(workAskById(a.db, LA, "K1")?.outcome_data).toBe('{"text":"Use v2."}');
});

test("an outcome this version does not know is not applied", () => {
  const { a, t } = pair();
  ask(a, t);
  expect(tell(a, LA, "K1", { outcome: "pondered" }, 700)).toBe(false);
  expect(workAskById(a.db, LA, "K1")?.outcome).toBeNull();
});

test("the asked board queues the planner's message and then `answered`, once", () => {
  const { a, b, t } = pair();
  ask(a, t);
  expect(pump(a, b, LB, 600)).toEqual(["offer"]);
  const request = rows<{ request_id: string }>(b, "SELECT request_id FROM work_ask_origins")[0]
    ?.request_id as string;
  const o = workAskOrigin(b.db, request);
  if (o === null) throw new Error("no origin");
  write(b.db, (c) => {
    postPlannerTx(
      c,
      o,
      { id: "M1", author: "planner", author_project: "shop-b", text: "Use v2." },
      650,
    );
    askAnsweredTx(c, request, "Use v2.", 650);
  });
  expect(
    workAskThread(b.db, LB, "K1").map((m) => [m.text, m.author, m.author_project, m.position]),
  ).toEqual([["Use v2.", "planner", "shop-b", 1]]);
  const kinds = workAskDue(b.db, 700).map((e) => JSON.parse(e.event).kind);
  expect(kinds[0]).toBe("message");
  expect(pump(b, a, LA, 700)).toEqual(["message", "update"]);
  expect(workAskById(a.db, LA, "K1")).toMatchObject({
    outcome: "answered",
    outcome_data: '{"text":"Use v2."}',
  });
  expect(workAskThread(a.db, LA, "K1").map((m) => m.text)).toEqual(["Use v2."]);
  // A Request that came by no ask queues nothing.
  const before = rows(b, "SELECT count(*) AS n FROM work_ask_outbox");
  write(b.db, (c) => askAnsweredTx(c, "NO-SUCH-REQUEST", "x", 800));
  expect(rows(b, "SELECT count(*) AS n FROM work_ask_outbox")).toEqual(before);
});
