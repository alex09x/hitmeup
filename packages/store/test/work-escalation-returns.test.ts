/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A person's return of a Ticket from Review counts as a failed review: fix
// rounds below the limit, escalation at the limit (the round is kept), the
// person's notes reach the stronger agent, and an agent is still refused.

import { expect, test } from "bun:test";
import { workPersonReturns } from "../src/project/work-escalation.ts";
import { type TicketEdit, workEditTicket } from "../src/project/work-ticket-edit.ts";
import { workMoveTicket } from "../src/project/work-tickets.ts";
import { lineIn, move } from "./board-support.ts";
import { resubmitWorld, type World } from "./resubmit-support.ts";
import { thrown } from "./support.ts";

/** Return `T1` from Review to Ready with `note`, as `actor` (alex, a person, by default). */
function giveBack(w: World, note: string | null, actor = "A") {
  const t = w.ticket();
  const [now, line] = w.b.tick();
  return workMoveTicket(
    w.db,
    t.id,
    t.rev,
    move({ to: "ready", note }),
    { actor, role: null, now },
    lineIn(t.chat_id, line, t.thread_id, now),
  );
}

/** A built Ticket in Review waiting for a person, with `round` fix rounds used. */
function waiting(w: World, round: number) {
  w.built();
  w.sql((c) =>
    c
      .query("UPDATE work_tickets SET state='review', waits='person', fix_round=?1 WHERE id='T1'")
      .run(round),
  );
}

test("person returns without a note below the limit are fixes that raise the round", () => {
  const w = resubmitWorld();
  waiting(w, 1);
  const t = giveBack(w, null);
  expect([t.state, t.purpose, t.fix_round, t.escalated]).toEqual(["ready", "fix", 2, false]);
});

test("the return without a note that reaches the limit escalates and keeps the round", () => {
  const w = resubmitWorld();
  waiting(w, 2);
  const t = giveBack(w, null);
  expect([t.state, t.purpose, t.fix_round, t.escalated]).toEqual(["ready", "fix", 2, true]);
  expect(t.fix_source_id).not.toBeNull();
  expect(t.candidate_id).toBeNull();
  const open = w.sql((c) =>
    c.query<{ purpose: string }, []>("SELECT purpose FROM work_dispatch WHERE state='open'").all(),
  );
  expect(open.map((r) => r.purpose)).toEqual(["fix"]);
});

test("a person may return again after the stronger build failed review", () => {
  const w = resubmitWorld();
  waiting(w, 2);
  giveBack(w, null);
  w.sql((c) =>
    c
      .query(
        "UPDATE work_tickets SET state='review', waits='person', candidate_id=fix_source_id WHERE id='T1'",
      )
      .run(),
  );
  const t = giveBack(w, null);
  expect([t.state, t.fix_round, t.escalated]).toEqual(["ready", 2, true]);
  expect(workPersonReturns(w.db, "T1").map((r) => r.note)).toEqual([null, null]);
});

test("an agent's return at the limit is refused", () => {
  const w = resubmitWorld();
  waiting(w, 2);
  const err = thrown(() => giveBack(w, "again", w.builder.agent));
  expect(String(err)).toContain("fix rounds of this Ticket are used");
  expect(w.ticket().escalated).toBe(false);
});

test("the notes of the person returns are listed for the stronger build", () => {
  const w = resubmitWorld();
  waiting(w, 2);
  giveBack(w, "needs a footer");
  expect(workPersonReturns(w.db, "T1").map((r) => [r.by, r.note])).toEqual([
    ["A", "needs a footer"],
  ]);
});

const RESTART_NOTE = "The count of failed reviews was started again.";

/** The work log notes of `T1` that show the count was started again. */
function restarts(w: World): string[] {
  return w
    .sql((c) =>
      c
        .query<{ note: string }, []>(
          "SELECT note FROM work_log WHERE item_id='T1' AND op='count_restarted' ORDER BY seq",
        )
        .all(),
    )
    .map((r) => r.note);
}

function edit(w: World, e: TicketEdit) {
  const t = w.ticket();
  const [now, line] = w.b.tick();
  return workEditTicket(
    w.db,
    t.id,
    t.rev,
    e,
    { actor: "A", role: null, now },
    lineIn(t.chat_id, line, t.thread_id, now),
  );
}

test("a person's return with a note at the limit starts the count again", () => {
  const w = resubmitWorld();
  waiting(w, 2);
  const t = giveBack(w, "try this wording");
  expect([t.state, t.purpose, t.fix_round, t.escalated]).toEqual(["ready", "fix", 0, false]);
  const open = w.sql((c) =>
    c.query<{ purpose: string }, []>("SELECT purpose FROM work_dispatch WHERE state='open'").all(),
  );
  expect(open.map((r) => r.purpose)).toEqual(["fix"]);
  expect(restarts(w)).toEqual([RESTART_NOTE]);
});

test("after the restart reviews that fail again count and escalate at the limit", () => {
  const w = resubmitWorld();
  waiting(w, 2);
  giveBack(w, "try this wording");
  w.sql((c) =>
    c
      .query(
        "UPDATE work_tickets SET state='review', waits='person', candidate_id=fix_source_id, fix_round=2 WHERE id='T1'",
      )
      .run(),
  );
  const t = giveBack(w, null);
  expect([t.fix_round, t.escalated]).toEqual([2, true]);
});

test("an edit of the text or the criteria restarts the count; the title alone keeps it", () => {
  const w = resubmitWorld();
  waiting(w, 2);
  w.sql((c) => c.query("UPDATE work_tickets SET escalated=1 WHERE id='T1'").run());
  const title = edit(w, { title: "Another title" });
  expect([title.fix_round, title.escalated]).toEqual([2, true]);
  expect(restarts(w)).toEqual([]);
  const text = edit(w, { text: "A new text" });
  expect([text.fix_round, text.escalated]).toEqual([0, false]);
  expect(restarts(w)).toEqual([RESTART_NOTE]);
  w.sql((c) => c.query("UPDATE work_tickets SET fix_round=1, escalated=1 WHERE id='T1'").run());
  const crit = edit(w, { criteria: "New criteria" });
  expect([crit.fix_round, crit.escalated]).toEqual([0, false]);
  expect(restarts(w)).toHaveLength(2);
});
