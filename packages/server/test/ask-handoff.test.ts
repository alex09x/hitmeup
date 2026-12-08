/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What the agents of two linked boards are told of an ask: the origin and the
// thread in the asked project, the outcome and the thread in the asking one.

import { expect, test } from "bun:test";
import { workRequests } from "@hitmeup/store/src/project/work.ts";
import { workPostAsk } from "@hitmeup/store/src/project/work-ask-thread.ts";
import { ask, LA, LB, pair, pump, tell } from "@hitmeup/store/test/ask-support.ts";
import { askOfRequest, askOfTicket } from "../src/work/ask-handoff.ts";

test("B's agents get the origin and the thread; A's next Run the outcome and the thread", () => {
  const { a, b, t } = pair();
  expect(askOfTicket(a.db, t.id)).toBeNull();
  ask(a, t);
  pump(a, b, LB, 1000);
  const request = workRequests(b.db, ["inbox"])[0];
  if (request === undefined) throw new Error("no Request in B");
  workPostAsk(
    a.db,
    LA,
    "K1",
    { id: "M1", author: "alex", author_project: "shop-a", text: "from A" },
    a.by(1010),
  );
  pump(a, b, LB, 1020);
  workPostAsk(
    b.db,
    LB,
    "K1",
    { id: "M2", author: "bob", author_project: "shop-b", text: "from B" },
    b.by(1030),
  );
  pump(b, a, LA, 1040);
  const inB = askOfRequest(b.db, request.id);
  expect(inB?.direction).toBe("in");
  expect(inB?.origin).toMatchObject({ project: "shop-a" });
  const words = (v: unknown) => (v as { text: string }[]).map((m) => m.text);
  expect(words(inB?.thread)).toEqual(["from A", "from B"]);
  // A waits: nothing yet. Then B's Request is done.
  expect(askOfTicket(a.db, t.id)).toBeNull();
  tell(a, LA, "K1", { outcome: "done", data: '{"commits":[{"title":"x","sha":"1f"}]}' }, 1050);
  const inA = askOfTicket(a.db, t.id);
  expect(inA).toMatchObject({
    direction: "out",
    outcome: "done",
    commits: [{ title: "x", sha: "1f" }],
  });
  expect(words(inA?.thread)).toEqual(["from A", "from B"]);
  // A Request that came by no ask has none.
  expect(askOfRequest(a.db, "nothing")).toBeNull();
});

test("two asks ended before the next Run: both outcomes and threads are told", () => {
  const { a, t } = pair();
  ask(a, t);
  tell(a, LA, "K1", { outcome: "cancelled", data: '{"note":"no"}' }, 1050);
  const second = ask(a, t, "K2");
  expect(second).toBeDefined();
  tell(a, LA, "K2", { outcome: "done", data: '{"commits":[{"title":"y","sha":"2f"}]}' }, 1060);
  const r = askOfTicket(a.db, t.id);
  expect(r).toMatchObject({ outcome: "done" });
  expect(r?.earlier).toMatchObject([{ outcome: "cancelled", note: "no" }]);
  expect(askOfTicket(a.db, t.id, 1_000_000)).toBeNull();
});
