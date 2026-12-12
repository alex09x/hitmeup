/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// One open follow-up Ticket per Request: a new review observation is appended
// to the follow-up still in Backlog or Ready; otherwise a new one is created.

import { expect, test } from "bun:test";
import { write } from "../src/conn.ts";
import { followUpTx } from "../src/project/review-followup.ts";
import { workRequest } from "../src/project/work.ts";
import { newBoard } from "./board-support.ts";

function setup() {
  const b = newBoard();
  const r = b.spec(b.moved(b.request("R1", "r1"), "shaping"), "Goal: one page.");
  const building = b.moved(workRequest(b.db, "R1") ?? r, "building");
  return { b, chat: building.chat_id };
}

type Board = ReturnType<typeof setup>["b"];

function observe(b: Board, chat: string, key: string, text: string, at: number) {
  write(b.db, (c) =>
    followUpTx(b.db, c, { key, label: "r1#1", request: "R1", chat }, text, "A", at),
  );
}

const tickets = (b: Board) =>
  write(b.db, (c) =>
    c
      .query<{ id: string; state: string; text: string; rev: number; intents: number }, []>(
        `SELECT id, state, text, rev, (SELECT count(*) FROM work_dispatch d
                 WHERE d.ticket_id=t.id AND d.state='open') AS intents
           FROM work_tickets t ORDER BY created_seq`,
      )
      .all(),
  );

test("c1: a second observation is appended to the open follow-up Ticket", () => {
  const { b, chat } = setup();
  observe(b, chat, "k1", "first remark", 500);
  const [first] = tickets(b);
  expect(first?.state).toBe("ready");
  observe(b, chat, "k2", "second remark", 600);
  const rows = tickets(b);
  expect(rows.length).toBe(1);
  expect(rows[0]?.text).toContain("first remark");
  expect(rows[0]?.text).toContain("second remark");
  expect(rows[0]?.rev).toBe((first?.rev ?? 0) + 1);
  expect(rows[0]?.intents).toBe(1);
  const links = write(b.db, (c) =>
    c
      .query<{ ticket_id: string }, []>("SELECT ticket_id FROM work_review_followups")
      .all()
      .map((x) => x.ticket_id),
  );
  expect(links).toEqual([first?.id ?? "", first?.id ?? ""]);
});

test("c2: an identical observation is ignored; a started follow-up is not extended", () => {
  const { b, chat } = setup();
  observe(b, chat, "k1", "first remark", 500);
  observe(b, chat, "k1", "first remark", 510);
  const once = tickets(b);
  expect(once.length).toBe(1);
  expect(once[0]?.rev).toBe(1);
  write(b.db, (c) => c.run("UPDATE work_tickets SET state='running'"));
  observe(b, chat, "k2", "second remark", 600);
  const rows = tickets(b);
  expect(rows.length).toBe(2);
  expect(rows[0]?.text).not.toContain("second remark");
  expect(rows[1]?.text).toContain("second remark");
});
