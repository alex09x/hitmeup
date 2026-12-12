/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A person moves a Ready Ticket back to Review with its candidate: allowed
// only for a candidate that fits and whose checks all passed.

import { expect, test } from "bun:test";
import { workCanReview } from "../src/project/work-ticket-review.ts";
import { workMoveTicket } from "../src/project/work-tickets.ts";
import { lineIn, move } from "./board-support.ts";
import { GREEN, resubmitWorld, type World } from "./resubmit-support.ts";
import { thrown } from "./support.ts";

/** A Ticket the review returned for a fix: Ready, with the fix source set and no candidate. */
function returned(w: World, facts = GREEN) {
  const build = w.built(facts);
  w.reviewed("not_met");
  return build;
}

/** Move `T1` to Review as `A` (alex, a person) at the revision it has now. */
function toReview(w: World, note: string | null = null) {
  const t = w.ticket();
  const [now, line] = w.b.tick();
  return workMoveTicket(
    w.db,
    t.id,
    t.rev,
    move({ to: "review", note }),
    w.b.by(now),
    lineIn(t.chat_id, line, t.thread_id, now),
  );
}

const count = (w: World, sql: string) =>
  w.sql((c) => c.query<{ n: number }, []>(sql).get()?.n ?? -1);
const OPEN = "SELECT count(*) AS n FROM work_dispatch WHERE ticket_id='T1' AND state='open'";
const logged = (w: World) =>
  w.sql((c) =>
    c
      .query<{ n: number }, []>(
        "SELECT count(*) AS n FROM work_log WHERE item_id='T1' AND op='moved' AND from_state='ready' AND to_state='review'",
      )
      .get(),
  )?.n;

test("a person moves a returned Ready Ticket to Review with the same candidate", () => {
  const w = resubmitWorld();
  const build = returned(w);
  const before = w.ticket();
  expect([before.state, before.candidate_id, before.fix_source_id, before.fix_round]).toEqual([
    "ready",
    null,
    build.id,
    1,
  ]);
  expect(count(w, `${OPEN} AND purpose='fix'`)).toBe(1);
  expect(workCanReview(w.db, before)).toBe(true);
  w.sql((c) => c.query("UPDATE work_tickets SET failed_runs=2 WHERE id='T1'").run());
  const t = toReview(w, "Same code is right.");
  expect([t.state, t.candidate_id, t.fix_source_id, t.fix_round, t.failed_runs, t.waits]).toEqual([
    "review",
    build.id,
    null,
    1,
    0,
    null,
  ]);
  // The Ready intent is retired and a review of that candidate is open.
  expect(count(w, `${OPEN} AND purpose='fix'`)).toBe(0);
  expect(count(w, `${OPEN} AND purpose='review'`)).toBe(1);
  expect(logged(w)).toBe(1);
  expect(t.rev).toBe(before.rev + 1);
});

test("a Ticket that waits in Ready for a person may go to Review with its candidate", () => {
  const w = resubmitWorld();
  const build = returned(w);
  w.sql((c) =>
    c.query("UPDATE work_tickets SET waits='person', failed_runs=3 WHERE id='T1'").run(),
  );
  w.sql((c) => c.query("UPDATE work_dispatch SET state='retired' WHERE ticket_id='T1'").run());
  const t = toReview(w);
  expect([t.state, t.candidate_id, t.waits, t.failed_runs]).toEqual(["review", build.id, null, 0]);
  expect(count(w, `${OPEN} AND purpose='review'`)).toBe(1);
});

test("a move with an unavailable conflict diff and spent lead rounds keeps the generated note", () => {
  const w = resubmitWorld();
  returned(w);
  w.sql((c) =>
    c
      .query("UPDATE work_runs SET facts=?1 WHERE purpose='build'")
      .run('{"checks":[{"name":"test","exit":0}],"conflicts":null}'),
  );
  w.sql((c) => {
    c.query("UPDATE work_tickets SET lead_rounds=2 WHERE id='T1'").run();
    const add = c.query(
      `INSERT INTO work_lead_runs(id,ticket_id,ticket_rev,round,cause,state,why,created_at,ended_at)
         VALUES (?1,'T1',1,?2,'cannot_check','failed','no session',1,2)`,
    );
    add.run("L1", 1);
    add.run("L2", 2);
  });
  const t = toReview(w, "My own note.");
  expect(t.waits).toBe("person");
  expect(t.note).toContain("full base diff");
});

/** The move is refused with a rule error and the Ticket, its intents and its log stay as they were. */
function refused(w: World) {
  const before = JSON.stringify(w.ticket());
  const open = count(w, OPEN);
  expect(workCanReview(w.db, w.ticket())).toBe(false);
  expect(thrown(() => toReview(w)).detail.kind).toBe("work_rule");
  expect(JSON.stringify(w.ticket())).toBe(before);
  expect(count(w, OPEN)).toBe(open);
  expect(logged(w)).toBe(0);
}

test("the move is refused when the Ticket has no candidate", () => {
  const w = resubmitWorld();
  returned(w);
  w.sql((c) => c.query("UPDATE work_tickets SET fix_source_id=NULL WHERE id='T1'").run());
  refused(w);
});

test("the move is refused when a check failed or was skipped", () => {
  for (const facts of [
    '{"checks":[{"name":"test","exit":1}]}',
    '{"checks":[{"name":"test","exit":0},{"name":"lint","exit":null,"skipped":true}]}',
    "{}",
  ]) {
    const w = resubmitWorld();
    returned(w);
    w.sql((c) => c.query("UPDATE work_runs SET facts=?1 WHERE purpose='build'").run(facts));
    refused(w);
  }
});

test("the move is refused when the criteria or the profile no longer match", () => {
  const w = resubmitWorld();
  returned(w);
  w.sql((c) => c.query("UPDATE work_tickets SET criteria_rev=criteria_rev+1 WHERE id='T1'").run());
  refused(w);
  w.sql((c) => c.query("UPDATE work_tickets SET criteria_rev=criteria_rev-1 WHERE id='T1'").run());
  w.sql((c) => c.query("UPDATE work_tickets SET profile='other' WHERE id='T1'").run());
  refused(w);
});

test("the move is refused for one who is not a person", () => {
  const w = resubmitWorld();
  returned(w);
  w.sql((c) => c.query("UPDATE principals SET kind='agent' WHERE id='A'").run());
  const before = JSON.stringify(w.ticket());
  expect(thrown(() => toReview(w)).detail.kind).toBe("work_rule");
  expect(JSON.stringify(w.ticket())).toBe(before);
  expect(logged(w)).toBe(0);
});

test("a Ticket not in Ready has no such move", () => {
  const w = resubmitWorld();
  w.built();
  expect(w.ticket().state).toBe("review");
  expect(workCanReview(w.db, w.ticket())).toBe(false);
});
