/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The lead's decisions on the recorded source of a follow-up Request: a
// split, a close in favour of a replacement (even a Done one) and a replan
// supersede the source, and the follow-up's Tickets keep waiting for it and
// are handed to a person; they never go Ready from a source that did not
// reach Done. The same holds for an ordinary block by a Ticket of another
// Request: only the Tickets of the superseded Ticket's own Request wait for
// its replacement.

import { expect, test } from "bun:test";
import { write } from "../src/conn.ts";
import { followUpTx } from "../src/project/review-followup.ts";
import { workBlockers, workRequest, workTicketById } from "../src/project/work.ts";
import { ALL } from "./board-support.ts";
import { type LeadWorld, leadWorld } from "./lead-support.ts";

/** A review of T1 opens a follow-up Request of its own, in Building, with Ticket F1. */
function followed(): LeadWorld {
  const l = leadWorld();
  write(l.db, (c) =>
    followUpTx(
      l.db,
      c,
      { key: "k1", label: "R-1#1", request: null, chat: ALL, ticket: "T1" },
      "remark k1",
      "A",
      500,
    ),
  );
  const id =
    l.sql((c) =>
      c
        .query<{ id: string }, []>("SELECT id FROM work_requests WHERE title LIKE 'Follow up on%'")
        .get(),
    )?.id ?? "";
  const r = workRequest(l.db, id);
  if (r === null) throw new Error("no follow-up Request");
  l.b.moved(l.b.spec(l.b.moved(r, "shaping"), "Goal: the fix."), "building");
  l.b.ticket("F1", id);
  return l;
}

/** F1's state, wait and blockers. */
const f1 = (l: LeadWorld) => {
  const t = workTicketById(l.db, "F1");
  return [t?.state, t?.waits, workBlockers(l.db, "F1").map((x) => x.name)];
};

test("before any decision, F1 waits for its open source", () => {
  expect(f1(followed())).toEqual(["backlog", null, ["R-1#1"]]);
});

test("a split of the source keeps F1 on the source and hands it to a person", () => {
  const l = followed();
  l.b.ticket("T2", "R1", ["T1"]);
  const out = l.round({
    kind: "split",
    reason: "Two separate changes.",
    tickets: [
      { title: "The page", text: "", criteria: ["index.html opens"], profile: "web" },
      { title: "The link", text: "", criteria: ["the menu links it"], profile: "web" },
    ],
  });
  expect(out.ticket.state).toBe("superseded");
  expect(f1(l)).toEqual(["backlog", "person", ["R-1#1"]]);
  // A Ticket of the source's own Request is re-pointed as before.
  expect(
    workBlockers(l.db, "T2")
      .map((x) => x.name)
      .sort(),
  ).toEqual(["R-1#3", "R-1#4"]);
  expect(workTicketById(l.db, "T2")?.waits).toBeNull();
});

test("a close in favour of a Done replacement keeps F1 on the source for a person, not Ready", () => {
  const l = followed();
  l.b.ticket("T2", "R1");
  l.sql((c) => c.run("UPDATE work_tickets SET state='done' WHERE id='T2'"));
  const reason = "R-1#2 already put the page in main.";
  const out = l.round({ kind: "close", reason, outcome: "superseded", replaced_by: "R-1#2" });
  expect(out.ticket.state).toBe("superseded");
  expect(f1(l)).toEqual(["backlog", "person", ["R-1#1"]]);
});

/** X of another Request (`rx`) waits for T1 by an ordinary block, not a recorded source. */
function crossed(): LeadWorld {
  const l = leadWorld();
  l.b.building("RX", "rx");
  l.b.ticket("X", "RX", ["T1"]);
  return l;
}

/** X's state, wait and blockers. */
const x = (l: LeadWorld) => {
  const t = workTicketById(l.db, "X");
  return [t?.state, t?.waits, workBlockers(l.db, "X").map((b) => b.name)];
};

test("a close in favour of a Done replacement keeps another Request's Ticket on T1 for a person, not Ready", () => {
  const l = crossed();
  expect(x(l)).toEqual(["backlog", null, ["R-1#1"]]);
  l.b.ticket("T2", "R1");
  l.b.ticket("T3", "R1", ["T1"]);
  l.sql((c) => c.run("UPDATE work_tickets SET state='done' WHERE id='T2'"));
  const reason = "R-1#2 already put the page in main.";
  const out = l.round({ kind: "close", reason, outcome: "superseded", replaced_by: "R-1#2" });
  expect(out.ticket.state).toBe("superseded");
  expect(x(l)).toEqual(["backlog", "person", ["R-1#1"]]);
  // A Ticket of T1's own Request waits for the replacement, which is Done.
  expect(workBlockers(l.db, "T3").map((b) => b.name)).toEqual(["R-1#2"]);
  expect(workTicketById(l.db, "T3")?.state).toBe("ready");
});

test("a split keeps another Request's Ticket on T1 and hands it to a person", () => {
  const l = crossed();
  l.round({
    kind: "split",
    reason: "Two separate changes.",
    tickets: [
      { title: "The page", text: "", criteria: ["index.html opens"], profile: "web" },
      { title: "The link", text: "", criteria: ["the menu links it"], profile: "web" },
    ],
  });
  expect(x(l)).toEqual(["backlog", "person", ["R-1#1"]]);
});

test("a replan supersedes the source: F1 waits for a person; the Request's own Tickets keep theirs", () => {
  const l = followed();
  l.b.ticket("T2", "R1", ["T1"]);
  const out = l.round({ kind: "replan", reason: "Shape it again." });
  expect(out.ticket.state).toBe("superseded");
  expect(f1(l)).toEqual(["backlog", "person", ["R-1#1"]]);
  expect(workTicketById(l.db, "T2")?.waits).toBeNull();
});
