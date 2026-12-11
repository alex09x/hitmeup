/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A Ticket whose Runs end with no green result MAX_FAILED times in a row
// waits for the lead (`waits='lead'`), with a note; refused Runs do not
// count. A person may still start it again, edit it and cancel it, as one
// that waits for a person.

import { expect, test } from "bun:test";
import { refused } from "@hitmeup/proto";
import { reasonOf } from "../src/project/request-groups-wait.ts";
import type { Ticket } from "../src/project/work.ts";
import { MAX_FAILED } from "../src/project/work-run-end.ts";
import { workEditTicket } from "../src/project/work-ticket-edit.ts";
import { post } from "./board-support.ts";
import { resubmitWorld, type World } from "./resubmit-support.ts";

/** A build Run that fails with `why`; its outcome as kept with the Run. */
function fail(w: World, why = "the agent's program ended with 2"): string | null {
  const run = w.claim("build", w.builder);
  w.end(run, w.builder, { kind: "failed", why });
  return w.run(run.id).outcome;
}

const openIntents = (w: World) =>
  w.sql(
    (c) =>
      c
        .query<{ n: number }, []>(
          "SELECT count(*) AS n FROM work_dispatch WHERE ticket_id='T1' AND state='open'",
        )
        .get()?.n,
  );

/** A Ticket that waits for the lead after MAX_FAILED failed Runs. */
function stuck(): [World, Ticket] {
  const w = resubmitWorld();
  for (let i = 0; i < MAX_FAILED; i++) fail(w);
  return [w, w.ticket()];
}

test("after MAX_FAILED failed Runs in a row the Ticket waits for the lead, with a note", () => {
  const w = resubmitWorld();
  for (let i = 1; i < MAX_FAILED; i++) {
    expect(JSON.parse(fail(w) ?? "{}")).toEqual({ ticket_state: "ready", waits: null });
    expect([w.ticket().state, w.ticket().waits, w.ticket().failed_runs]).toEqual([
      "ready",
      null,
      i,
    ]);
  }
  const outcome = fail(w);
  const t = w.ticket();
  expect([t.state, t.waits, t.failed_runs]).toEqual(["ready", "lead", MAX_FAILED]);
  expect(t.waits).not.toBe("person");
  expect(t.note).toContain("waits for the lead");
  expect(t.note).toContain(`${MAX_FAILED} Runs in a row`);
  // What the Run's end did says the same.
  expect(JSON.parse(outcome ?? "{}")).toEqual({ ticket_state: "ready", waits: "lead" });
  // No Runner is offered it.
  expect(openIntents(w)).toBe(0);
});

test("a refused Run does not count towards the lead's wait", () => {
  const w = resubmitWorld();
  for (let i = 1; i < MAX_FAILED; i++) fail(w);
  fail(w, refused("no agent of this machine may take it"));
  let t = w.ticket();
  expect([t.state, t.waits, t.failed_runs]).toEqual(["ready", null, MAX_FAILED - 1]);
  fail(w);
  t = w.ticket();
  expect([t.state, t.waits, t.failed_runs]).toEqual(["ready", "lead", MAX_FAILED]);
});

test("a person starts a Ticket that waits for the lead again", () => {
  const [w, t] = stuck();
  const back = w.b.go(t, "ready");
  expect([back.state, back.waits]).toEqual(["ready", null]);
  expect(openIntents(w)).toBe(1);
});

test("a person edits a Ticket that waits for the lead: it still waits", () => {
  const [w, t] = stuck();
  const [now, line] = w.b.tick();
  const edited = workEditTicket(
    w.db,
    "T1",
    t.rev,
    { title: "Write the page, again" },
    w.b.by(now),
    post(line, t.thread_id, now),
  );
  expect([edited.state, edited.waits, edited.title]).toEqual([
    "ready",
    "lead",
    "Write the page, again",
  ]);
  expect(openIntents(w)).toBe(0);
});

test("a person cancels a Ticket that waits for the lead", () => {
  const [w, t] = stuck();
  expect(w.b.go(t, "cancelled").state).toBe("cancelled");
});

test("a group names the person when its Ticket waits for a person", () => {
  const why = reasonOf("g1", [{ name: "site#1", note: null, waits: "person" }]);
  expect(why).toBe("Group g1 waits: Ticket site#1 waits for a person: it needs a person.");
  const person = reasonOf("g1", [{ name: "site#1", note: "Look.", waits: "person" }]);
  expect(person).toBe("Group g1 waits: Ticket site#1 waits for a person: Look.");
});
