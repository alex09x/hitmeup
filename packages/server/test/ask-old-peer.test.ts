/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// An objection to a peer from before `previous`: the offer loses the reference,
// but the earlier messages stay in its text, oldest first, new ask last.

import { expect, test } from "bun:test";
import { ask as proto } from "@hitmeup/proto";
import { TEXT_MAX } from "@hitmeup/proto/src/shape-limits.ts";
import { write } from "@hitmeup/store/src/conn.ts";
import { workAskOrigin } from "@hitmeup/store/src/project/work-ask.ts";
import { workAskDue } from "@hitmeup/store/src/project/work-ask-outbox.ts";
import { postPlannerTx } from "@hitmeup/store/src/project/work-ask-thread.ts";
import { ask, LA, LB, pair, pump, rows, tell } from "@hitmeup/store/test/ask-support.ts";
import { plainOffer } from "../src/fed/ask-old-peer.ts";

function objection(reply: string) {
  const p = pair();
  ask(p.a, p.t);
  pump(p.a, p.b, LB, 600);
  const request = rows<{ request_id: string }>(p.b, "SELECT request_id FROM work_ask_origins")[0]
    ?.request_id as string;
  const o = workAskOrigin(p.b.db, request);
  if (o === null) throw new Error("no origin");
  write(p.b.db, (c) =>
    postPlannerTx(
      c,
      o,
      { id: "M1", author: "planner", author_project: "shop-b", text: reply },
      650,
    ),
  );
  pump(p.b, p.a, LA, 700);
  tell(p.a, LA, "K1", { outcome: "answered", data: JSON.stringify({ text: reply }) }, 710);
  ask(p.a, p.t, "K2", { previous: "K1", title: "Again", text: "Please reconsider." });
  const due = workAskDue(p.a.db, 800).map((e) => JSON.parse(e.event));
  // The test ids are not ULIDs, so the offer is built by hand, not parsed.
  const offer = {
    kind: "offer",
    title: "Again",
    text: "Please reconsider.",
    ticket: { name: due[0].ticket_name, title: due[0].ticket_title },
    asked_by: due[0].asker,
    project_name: "shop-a",
    previous: "K1",
  } as Extract<proto.Event, { kind: "offer" }>;
  return { p, offer };
}

test("the plain offer has no reference and carries the earlier thread", () => {
  const { p, offer } = objection("No.");
  const { offer: plain, messages } = plainOffer(p.a.db, LA, "K2", offer);
  expect(plain).not.toHaveProperty("previous");
  expect(messages).toEqual([]);
  expect(plain.text).toContain("planner (shop-b): No.");
  expect(plain.text.endsWith("New ask:\nPlease reconsider.")).toBe(true);
  expect(proto.Event.safeParse(plain).success).toBe(true);
});

test("a history that does not fit follows as messages, the new ask stays whole", () => {
  const { p, offer } = objection("x".repeat(TEXT_MAX - 100));
  const long = { ...offer, text: "y".repeat(TEXT_MAX) };
  const { offer: plain, messages } = plainOffer(p.a.db, LA, "K2", long);
  expect(plain.text).toBe(long.text);
  expect(messages.length).toBeGreaterThan(0);
  expect(messages.some((m) => m.body === "x".repeat(TEXT_MAX - 100))).toBe(true);
  expect(messages.at(-1)?.author.project).toBe("shop-b");
});
