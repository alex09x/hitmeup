/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// An objection in the store: a new ask refers to the previous ask of the same
// Ticket to the same project. Its thread starts with the old one (on both
// boards), the chain is kept, and a reference to an unknown ask, to an ask of
// another project, to another Ticket's ask or past the chain limit is refused.

import { expect, test } from "bun:test";
import { ask as proto } from "@hitmeup/proto";
import { write } from "../src/conn.ts";
import { workAskById, workAskChain, workAskOrigin } from "../src/project/work-ask.ts";
import { workAskDue } from "../src/project/work-ask-outbox.ts";
import { workReceiveAsk } from "../src/project/work-ask-receive.ts";
import { postPlannerTx, workAskThread } from "../src/project/work-ask-thread.ts";
import { ask, LA, LB, pair, pump, rows, tell } from "./ask-support.ts";
import { lineIn } from "./board-support.ts";

/** The first ask K1 sent, received, answered by B's planner (M1) and ended `answered` on A. */
function firstRound() {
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
      { id: "M1", author: "planner", author_project: "shop-b", text: "No." },
      650,
    ),
  );
  pump(p.b, p.a, LA, 700);
  tell(p.a, LA, "K1", { outcome: "answered", data: '{"text":"No."}' }, 710);
  return { ...p, request };
}

test("an objection starts a thread with the earlier messages, on both boards, in order", () => {
  const { a, b, t } = firstRound();
  const made = ask(a, t, "K2", { previous: "K1", title: "Again", text: "Please reconsider." });
  expect(made.previous_ask).toBe("K1");
  expect(workAskThread(a.db, LA, "K2").map((m) => [m.id, m.text, m.position])).toEqual([
    ["M1", "No.", 1],
  ]);
  // The offer carries the reference, and only an objection does.
  const offers = workAskDue(a.db, 800).map((e) => JSON.parse(e.event));
  expect(offers.map((e) => e.previous)).toEqual(["K1"]);
  expect(pump(a, b, LB, 800)).toEqual(["offer"]);
  expect(workAskThread(b.db, LB, "K2").map((m) => [m.id, m.text, m.position])).toEqual([
    ["M1", "No.", 1],
  ]);
  expect(workAskThread(b.db, LB, "K1").map((m) => m.id)).toEqual(["M1"]);
  const request = rows<{ request_id: string }>(
    b,
    "SELECT request_id FROM work_ask_origins WHERE ask_id='K2'",
  )[0]?.request_id as string;
  expect(workAskOrigin(b.db, request)?.previous_ask).toBe("K1");
  expect(workAskChain(b.db, LB, "K2").map((o) => o.ask_id)).toEqual(["K1"]);
  expect(workAskById(a.db, LA, "K1")?.previous_ask).toBeNull();
});

test("an ask without a reference sends the offer as before", () => {
  const { a, t } = pair();
  ask(a, t);
  expect(JSON.parse(workAskDue(a.db, 800)[0]?.event ?? "{}")).not.toHaveProperty("previous");
});

test("a reference to an unknown ask or to an ask of another project is refused", () => {
  const { a, t } = firstRound();
  expect(() => ask(a, t, "K2", { previous: "NOPE" })).toThrow("not known");
  write(a.db, (c) =>
    c.run(
      `INSERT INTO links(id, peer_project_id, peer_name, peer_url, peer_keys, share_out, share_in,
         allow_dm, state, created_by, created_at, peer_link_id)
       VALUES ('LC', 'PEER-C', 'shop-c', 'https://peer-c', '[]', '[]', '[]', 0, 'active', 'A', 1, 'PC')`,
    ),
  );
  expect(() => ask(a, t, "K3", { previous: "K1", link: "LC" })).toThrow("another project");
  expect(workAskById(a.db, "LA", "K2")).toBeNull();
});

test("a reference to the ask of another Ticket is refused", () => {
  const { a, t } = firstRound();
  const other = a.go(a.ticket("T2", "site"), "ready");
  expect(() => ask(a, other, "K2", { previous: "K1" })).toThrow("another Ticket");
  expect(workAskById(a.db, LA, "K2")).toBeNull();
  expect(t.id).not.toBe(other.id);
});

test("the asked board refuses an offer that refers to an ask it never received", () => {
  const { b } = pair();
  const offer = (previous: string | null) =>
    workReceiveAsk(
      b.db,
      {
        link: LB,
        id: "K9",
        origin_project: "shop-a",
        ticket_name: "site#1",
        ticket_title: "Ticket",
        title: "Again",
        text: "Please.",
        asker: "alex",
        previous,
      },
      b.by(900),
      lineIn("P1", "RL9", "RL9", 900),
    );
  expect(() => offer("NOPE")).toThrow("did not receive");
  expect(rows(b, "SELECT count(*) AS n FROM work_ask_origins")).toEqual([{ n: 0 }]);
});

test("a chain longer than the limit is refused", () => {
  const { a, t } = firstRound();
  for (let i = 2; i <= proto.CHAIN_MAX; i++) {
    ask(a, t, `K${i}`, { previous: `K${i - 1}` });
    // Ended with no answer: the round limit counts answers without work, not the length of the chain.
    tell(a, LA, `K${i}`, { outcome: "cancelled", data: '{"note":"No."}' }, 720 + i);
  }
  expect(() => ask(a, t, "KX", { previous: `K${proto.CHAIN_MAX}` })).toThrow("too long");
  expect(workAskById(a.db, LA, "KX")).toBeNull();
});

test("the same objection again is the same ask; another reference under its id is not", () => {
  const { a, t } = firstRound();
  const one = ask(a, t, "K2", { previous: "K1" });
  expect(ask(a, t, "K2", { previous: "K1" }).id).toBe(one.id);
  expect(() => ask(a, t, "K2")).toThrow();
});
