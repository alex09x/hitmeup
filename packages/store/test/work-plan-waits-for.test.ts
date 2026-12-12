/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A plan entry that waits for a Ticket of another Request (`waits_for`): on
// acceptance the block is written with the Ticket, which starts Ready only
// when that Ticket is Done; a name of no Ticket of the project is refused
// when the draft is stored.

import { expect, test } from "bun:test";
import { write } from "../src/conn.ts";
import { ticketTx, workBlockers, workRequest, workTickets } from "../src/project/work.ts";
import { releaseDependents } from "../src/project/work-shape.ts";
import { workShapeClaim } from "../src/project/work-shape-attempts.ts";
import { workShapeEnd } from "../src/project/work-shape-outcome.ts";
import { draftError } from "../src/project/work-shape-plan-check.ts";
import { immediate } from "../src/tx.ts";
import { lineIn } from "./board-support.ts";
import type { World } from "./resubmit-support.ts";
import { by, digest, draft, type Who, world } from "./work-plan-review-support.ts";

const PROFILES = '[{"name":"web","rev":1,"sha256":"abc"}]';

const entry = (title: string, blocked_by: number[], waits_for?: string[]) => ({
  title,
  text: "x",
  criteria: ["it works"],
  profile: "web",
  blocked_by,
  ...(waits_for === undefined ? {} : { waits_for }),
});

/** A plan whose first entry waits for `names`, the second for the first. */
const plan = (names: string[]) =>
  JSON.stringify([entry("Use the API", [], names), entry("Document it", [1])]);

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

/** Request `id` with draft `p`, accepted by a person (it goes to Building); its Tickets. */
function accept(w: World, planner: Who, id: string, p: string) {
  draft(w, id, planner);
  w.sql((c) => c.query("UPDATE work_shapes SET plan=?2 WHERE request_id=?1").run(id, p));
  const r = workRequest(w.db, id);
  if (r === null) throw new Error("no request");
  w.b.moved(r, "building");
  return workTickets(w.db, id).map((t) => ({
    n: t.n,
    state: t.state,
    waits: t.waits,
    blockers: workBlockers(w.db, t.id).map((x) => x.name),
  }));
}

/** Another Request `api` in Building with its Ticket TA (`api#1`), Ready. */
function other(w: World) {
  w.b.building("RA", "api");
  w.b.ticket("TA", "RA");
}

test("c2: an entry that waits for a not-Done Ticket of another Request starts in Backlog with the block, and is Ready once it is Done", () => {
  const { w, planner } = world();
  other(w);
  const made = accept(w, planner, "RP", plan(["api#1"]));
  expect(made).toEqual([
    { n: 1, state: "backlog", waits: null, blockers: ["api#1"] },
    { n: 2, state: "backlog", waits: null, blockers: ["c-RP#1"] },
  ]);
  end(w, "TA", "done");
  expect(workTickets(w.db, "RP").map((t) => t.state)).toEqual(["ready", "backlog"]);
});

test("c2: with that Ticket Done the entry starts Ready", () => {
  const done = world();
  other(done.w);
  end(done.w, "TA", "done");
  const ready = accept(done.w, done.planner, "RP", plan(["api#1"]));
  expect(ready.map((t) => [t.state, t.blockers])).toEqual([
    ["ready", ["api#1"]],
    ["backlog", ["c-RP#1"]],
  ]);
});

for (const ended of ["cancelled", "superseded"]) {
  test(`c2: with that Ticket ${ended} the entry starts in Backlog for a person`, () => {
    const { w, planner } = world();
    other(w);
    end(w, "TA", ended);
    const made = accept(w, planner, "RP", plan(["api#1"]));
    expect(made[0]).toEqual({ n: 1, state: "backlog", waits: "person", blockers: ["api#1"] });
  });
}

test("c2: a plan written before waits_for starts as before", () => {
  const { w, planner } = world();
  const made = accept(w, planner, "RP", JSON.stringify([entry("Page", []), entry("Style", [1])]));
  expect(made.map((t) => t.state)).toEqual(["ready", "backlog"]);
});

/** A coordinator that may shape in every chat. */
function coordinator(w: World): Who {
  const who = w.who("PLN", "coordinator", "codex", 3);
  w.sql((c) => {
    for (const cap of ["post", "broadcast"])
      c.query(
        "INSERT OR IGNORE INTO capabilities(principal_id,capability,granted_by,granted_at) VALUES ('PLN',?1,'O',1)",
      ).run(cap);
  });
  return who;
}

/** The coordinator shapes Request `id` and ends its Shape Run with draft `p`. */
function shapeToDraft(w: World, who: Who, id: string, p: string): void {
  const r = workRequest(w.db, id);
  if (r === null) throw new Error("no request");
  const [now, line] = w.b.tick();
  const claimed = workShapeClaim(
    w.db,
    id,
    r.rev,
    by(who.agent),
    {
      machine: null,
      provider: null,
      id: "SR-1",
      key: "sk-1",
      digest: digest("1"),
      session: who.session,
      binding: { repo: "app", url: "/srv/app.git", base: "main", profiles: PROFILES },
      contained: false,
    },
    lineIn(r.chat_id, line, r.thread_id, now),
  );
  if (claimed === null) throw new Error("the Request was not offered for shaping");
  workShapeEnd(
    w.db,
    "SR-1",
    claimed.run.request_rev,
    by(who.agent),
    { answers: [], key: "ek-1", digest: digest("e1"), session: who.session, post: null, max: 4096 },
    { kind: "draft", base: "b".repeat(40), spec: "Goal: one page.", plan: p },
  );
}

const shapeOf = (w: World, id: string) =>
  w.sql((c) =>
    c
      .query<{ status: string; plan: string | null; why: string | null }, [string]>(
        "SELECT status, plan, why FROM work_shapes WHERE request_id=?1",
      )
      .get(id),
  );

test("c2: a waits_for name that is no Ticket of the project is refused when the draft is stored", () => {
  const { w } = world();
  other(w);
  const who = coordinator(w);
  w.b.request("RS", "site");
  shapeToDraft(w, who, "RS", plan(["api#1", "api#7"]));
  const s = shapeOf(w, "RS");
  expect(s?.status).not.toBe("draft");
  expect(s?.plan).toBeNull();
  expect(s?.why).toBe("Plan Ticket 1 waits_for api#7, which is not a Ticket of this project.");
  // A known name passes; the first unknown one is named with its entry.
  const known = w.sql((c) => draftError(c, plan(["api#1"]), PROFILES));
  expect(known).toBeNull();
  const ghost = JSON.stringify([entry("A", []), entry("B", [], ["nope#1"])]);
  expect(w.sql((c) => draftError(c, ghost, PROFILES))).toBe(
    "Plan Ticket 2 waits_for nope#1, which is not a Ticket of this project.",
  );
});

test("c2: a draft whose names all resolve is stored", () => {
  const { w } = world();
  other(w);
  const who = coordinator(w);
  w.b.request("RS", "site");
  shapeToDraft(w, who, "RS", plan(["api#1"]));
  expect(shapeOf(w, "RS")?.status).toBe("draft");
});
