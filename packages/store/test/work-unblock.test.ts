/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A Backlog Ticket made like `ticket new` (no work_shape_tickets row) is
// released when its last blocker is Done, under the same conditions as a
// planned one.

import { expect, test } from "bun:test";
import { write } from "../src/conn.ts";
import { ticketTx, workTicketById } from "../src/project/work.ts";
import { workDispatchOpen } from "../src/project/work-dispatch.ts";
import { releaseDependents } from "../src/project/work-shape.ts";
import { immediate } from "../src/tx.ts";
import { pair, rows } from "./ask-support.ts";
import type { Board } from "./board-support.ts";

const state = (b: Board, id: string) => workTicketById(b.db, id)?.state;
const intents = (b: Board, id: string) =>
  workDispatchOpen(b.db)
    .filter((i) => i.ticket_id === id)
    .map((i) => i.purpose);

function land(b: Board, id: string, now: number): void {
  write(b.db, (c) =>
    immediate(c, (tx) => {
      tx.run(`UPDATE work_tickets SET state='done' WHERE id='${id}'`);
      const blocker = ticketTx(tx, id);
      if (blocker === null) throw new Error(`no ${id}`);
      releaseDependents(b.db, tx, blocker, b.by(now), null, 0, "done", null);
    }),
  );
}

test("a Ticket without a plan row is Ready when its last blocker lands", () => {
  const { a } = pair();
  a.ticket("U1", "site");
  a.ticket("U2", "site");
  a.ticket("U3", "site", ["U1", "U2"]);
  expect(rows(a, "SELECT count(*) AS n FROM work_shape_tickets")).toEqual([{ n: 0 }]);
  land(a, "U1", 900);
  // Another blocker is still open.
  expect(state(a, "U3")).toBe("backlog");
  expect(intents(a, "U3")).toEqual([]);
  land(a, "U2", 901);
  expect(state(a, "U3")).toBe("ready");
  expect(intents(a, "U3")).toEqual(["build"]);
  const log = rows(a, "SELECT note AS why FROM work_log WHERE item_id='U3' AND op='dependency'");
  expect(log).toEqual([{ why: "Its last blocker landed." }]);
});

test("a Ticket without a plan row stays in Backlog while its Request is not building", () => {
  const { a } = pair();
  a.ticket("V1", "site");
  a.ticket("V2", "site", ["V1"]);
  write(a.db, (c) => c.run("UPDATE work_requests SET state='shaping' WHERE id='R1'"));
  land(a, "V1", 910);
  expect(state(a, "V2")).toBe("backlog");
  expect(intents(a, "V2")).toEqual([]);
});
