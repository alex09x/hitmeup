/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// An objection over two linked projects: A's second ask refers to the first.
// B gets a new Request whose thread starts with the old thread, B's planner is
// told the chain, and a reference to an unknown ask is refused with a clear
// error before anything is sent.

import { expect, test } from "bun:test";
import { count, get, inboxCode, passes, post, SEND, said, sendAsk, T1, unsent } from "./ask-fed.ts";
import { agentsOfB, onePair, shapeClaim } from "./ask-one.ts";
import { report } from "./shape.ts";
import { type Json, ok } from "./team.ts";

const ANSWER = "No work is needed: the v2 route already does this.";

test("an objection carries the old thread to B, and B's handoff shows the chain", async () => {
  const { a, b } = await onePair();
  const { planner, list } = await agentsOfB(b);
  const first = await sendAsk(a, b, "k1");
  await passes([a, b]);
  const code1 = await inboxCode(b);
  await ok(post(a, a.alex, `${T1}/ask/thread`, { body: "Which version?" }));
  await passes([a, b]);
  const claimed = (await shapeClaim(b, planner, "plan", list)).run as Json;
  await ok(
    post(b, planner, `/shape-runs/${String(claimed.id)}/end`, {
      ...report({ kind: "answer", text: ANSWER }),
      key: "end",
      fence: claimed.fence,
    }),
  );
  await passes([a, b]);
  const firstId = String((first.ask as Json).id);
  expect(((await get(a, a.alex, T1)).ask as Json).outcome).toBe("answered");

  // The objection: a new ask that refers to the first.
  const second = await ok(
    post(a, a.alex, `${T1}/ask`, {
      ...SEND,
      title: "Reconsider",
      project: b.pid,
      idempotency_key: "k2",
      previous: firstId,
    }),
  );
  expect((second.ask as Json).previous).toBe(firstId);
  await passes([a, b]);
  const code2 = await inboxCode(b);
  expect(code2).not.toBe(code1);
  const history = [
    ["Which version?", "alex", "shop", 1],
    [ANSWER, "planner", "shopb", 2],
  ];
  expect(said(await get(b, b.alex, `/requests/${code2}/thread`))).toEqual(history);
  expect(said(await get(a, a.alex, `${T1}/ask/thread`))).toEqual(history);
  expect(unsent(a) + unsent(b)).toBe(0);
  expect(
    count(b, "SELECT count(*) AS n FROM work_ask_origins WHERE previous_ask IS NOT NULL"),
  ).toBe(1);

  // B's planner is handed the chain with the thread.
  const run = await shapeClaim(b, planner, "plan2", list);
  const asked = run.ask as Json;
  expect(asked.direction).toBe("in");
  expect(asked.chain).toEqual([{ ask: firstId, title: SEND.title, request: code1, state: "done" }]);
  expect((asked.thread as Json[]).map((m) => m.text)).toEqual(["Which version?", ANSWER]);
  a.srv.stop();
});

test("an objection to an unknown ask or a malformed one is refused", async () => {
  const { a, b } = await onePair();
  await sendAsk(a, b, "k1");
  await passes([a, b]);
  // The first ask is still open: only a Ticket without an open ask sends, so end it first.
  await ok(post(a, a.alex, `${T1}/ask/withdraw`, {}));
  const unknown = await post(a, a.alex, `${T1}/ask`, {
    ...SEND,
    project: b.pid,
    idempotency_key: "k2",
    previous: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
  });
  expect(unknown.status).toBeGreaterThanOrEqual(400);
  expect(await unknown.text()).toContain("The previous ask is not known here.");
  const bad = await post(a, a.alex, `${T1}/ask`, {
    ...SEND,
    project: b.pid,
    idempotency_key: "k3",
    previous: "nope",
  });
  expect(bad.status).toBe(400);
  expect(count(a, "SELECT count(*) AS n FROM work_asks")).toBe(1);
  a.srv.stop();
});
