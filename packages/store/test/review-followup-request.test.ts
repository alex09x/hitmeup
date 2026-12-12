/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A follow-up that opens a Request of its own records its source Ticket when
// that Ticket is not Done; every Ticket later made in the Request (by an
// accepted plan or by `ticket new`) waits for the source unless it is Done
// at that moment.

import { expect, test } from "bun:test";
import { write } from "../src/conn.ts";
import { followUpTx } from "../src/project/review-followup.ts";
import {
  type Request,
  ticketTx,
  workBlockers,
  workRequest,
  workTickets,
} from "../src/project/work.ts";
import { releaseDependents } from "../src/project/work-shape.ts";
import { immediate } from "../src/tx.ts";
import { ALL } from "./board-support.ts";
import type { World } from "./resubmit-support.ts";
import { digest, type Who, world } from "./work-plan-review-support.ts";

const PROFILES = '[{"name":"web","rev":1,"sha256":"abc"}]';
const PLAN = JSON.stringify([
  { title: "Fix it", text: "x", criteria: ["fixed"], profile: "web", blocked_by: [] },
  { title: "Test it", text: "x", criteria: ["tested"], profile: "web", blocked_by: [1] },
]);

/** A review of T1 (`R-1#1`) opens a follow-up Request of its own; its id. */
function observe(w: World, key = "k1"): string {
  write(w.db, (c) =>
    followUpTx(
      w.db,
      c,
      { key, label: "R-1#1", request: null, chat: ALL, ticket: "T1" },
      `remark ${key}`,
      "A",
      500,
    ),
  );
  const ids = w.sql((c) =>
    c
      .query<{ id: string }, []>(
        "SELECT id FROM work_requests WHERE title LIKE 'Follow up on%' ORDER BY id",
      )
      .all(),
  );
  return ids[ids.length - 1]?.id ?? "";
}

const recorded = (w: World, id: string) =>
  w.sql((c) =>
    c
      .query<{ ticket_id: string }, [string]>(
        "SELECT ticket_id FROM work_request_sources WHERE request_id=?1",
      )
      .all(id)
      .map((x) => x.ticket_id),
  );

/** Ticket `id` ends `ended`, and its dependents are released. */
function end(w: World, id: string, ended: string): void {
  write(w.db, (c) =>
    immediate(c, (tx) => {
      tx.query("UPDATE work_tickets SET state=?2 WHERE id=?1").run(id, ended);
      const t = ticketTx(tx, id);
      if (t === null) throw new Error(`no ${id}`);
      releaseDependents(w.db, tx, t, w.b.by(5000), null, 0, ended, null);
    }),
  );
}

const request = (w: World, id: string): Request => {
  const r = workRequest(w.db, id);
  if (r === null) throw new Error(`no request ${id}`);
  return r;
};

/** Request `id` with a spec by hand, in Building. */
function building(w: World, id: string): void {
  const r = w.b.spec(w.b.moved(request(w, id), "shaping"), "Goal: the fix.");
  w.b.moved(r, "building");
}

/** Request `id` with the planner's draft PLAN, accepted by a person: it goes to Building. */
function planned(w: World, planner: Who, id: string): void {
  const r = w.b.spec(w.b.moved(request(w, id), "shaping"), "Goal: the fix.");
  w.sql((c) => {
    c.query("INSERT INTO work_shapes(request_id,status,plan) VALUES (?1,'draft',?2)").run(id, PLAN);
    c.query(
      `INSERT INTO work_shape_runs(id,request_id,request_rev,agent_id,device_id,lease_until,state,
               repo,url,base,profiles,claim_key,claim_digest,outcome)
         VALUES (?1,?2,?3,?4,?5,1,'done','app','/srv/app.git','main',?6,?7,?8,'{"shape":"draft"}')`,
    ).run(`SH-${id}`, id, r.rev, planner.agent, planner.device, PROFILES, `sk-${id}`, digest(id));
    c.query(
      `INSERT INTO work_sources(run_id,item_kind,item_id,agent_id,device_id,mode,family,created_at)
         VALUES (?1,'request',?2,?3,?4,'isolated',?5,1)`,
    ).run(`SH-${id}`, id, planner.agent, planner.device, planner.family);
  });
  w.b.moved(request(w, id), "building");
}

/** The Tickets of Request `id`: state, wait, and the names of their blockers outside it. */
const tickets = (w: World, id: string) =>
  workTickets(w.db, id).map((t) => [
    t.state,
    t.waits,
    workBlockers(w.db, t.id)
      .map((x) => x.name)
      .filter((n) => n === "R-1#1"),
  ]);

test("c3: a follow-up Request opened while the source is open records it; `ticket new` starts in Backlog on it and is Ready once it is Done", () => {
  const { w } = world();
  const f = observe(w);
  expect(recorded(w, f)).toEqual(["T1"]);
  building(w, f);
  w.b.ticket("F1", f);
  expect(tickets(w, f)).toEqual([["backlog", null, ["R-1#1"]]]);
  end(w, "T1", "done");
  expect(tickets(w, f)).toEqual([["ready", null, ["R-1#1"]]]);
});

test("c3: the Tickets of an accepted plan of that Request start in Backlog on the source and go Ready after it is Done", () => {
  const { w, planner } = world();
  const f = observe(w);
  planned(w, planner, f);
  expect(tickets(w, f)).toEqual([
    ["backlog", null, ["R-1#1"]],
    ["backlog", null, ["R-1#1"]],
  ]);
  end(w, "T1", "done");
  // The second entry still waits for the first.
  expect(tickets(w, f).map((t) => t[0])).toEqual(["ready", "backlog"]);
});

test("c4: a source cancelled or superseded when the follow-up opens is recorded; its Tickets wait for a person, never Ready", () => {
  for (const ended of ["cancelled", "superseded"]) {
    const { w, planner } = world();
    end(w, "T1", ended);
    const f = observe(w);
    expect(recorded(w, f)).toEqual(["T1"]);
    planned(w, planner, f);
    w.b.ticket("F9", f);
    expect(tickets(w, f)).toEqual([
      ["backlog", "person", ["R-1#1"]],
      ["backlog", "person", ["R-1#1"]],
      ["backlog", "person", ["R-1#1"]],
    ]);
  }
});

test("c4: a source cancelled or superseded after the follow-up opened keeps a later Ticket blocked for a person", () => {
  for (const ended of ["cancelled", "superseded"]) {
    const { w } = world();
    const f = observe(w);
    building(w, f);
    w.b.ticket("F1", f);
    // A Ticket made before the source ended is handed to a person when it ends.
    end(w, "T1", ended);
    expect(tickets(w, f)).toEqual([["backlog", "person", ["R-1#1"]]]);
    // And one made after it ended starts that way.
    w.b.ticket("F2", f);
    expect(tickets(w, f)).toEqual([
      ["backlog", "person", ["R-1#1"]],
      ["backlog", "person", ["R-1#1"]],
    ]);
  }
});

test("c4: a plan accepted after the source ended starts blocked for a person", () => {
  const { w, planner } = world();
  const f = observe(w);
  end(w, "T1", "superseded");
  planned(w, planner, f);
  expect(tickets(w, f).map((t) => [t[0], t[1]])).toEqual([
    ["backlog", "person"],
    ["backlog", "person"],
  ]);
});

test("c5: a source already Done when the follow-up opens is not recorded; Tickets start as before", () => {
  const { w, planner } = world();
  end(w, "T1", "done");
  const f = observe(w);
  expect(recorded(w, f)).toEqual([]);
  planned(w, planner, f);
  w.b.ticket("F9", f);
  expect(tickets(w, f)).toEqual([
    ["ready", null, []],
    ["backlog", null, []],
    ["ready", null, []],
  ]);
});

test("c5: a source that turns Done before a later Ticket is made gives that Ticket no block", () => {
  const { w, planner } = world();
  const f = observe(w);
  expect(recorded(w, f)).toEqual(["T1"]);
  end(w, "T1", "done");
  planned(w, planner, f);
  w.b.ticket("F9", f);
  expect(tickets(w, f)).toEqual([
    ["ready", null, []],
    ["backlog", null, []],
    ["ready", null, []],
  ]);
});
