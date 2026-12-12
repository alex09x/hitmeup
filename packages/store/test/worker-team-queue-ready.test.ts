/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Gaps the audit closed for the Queue. queue/claim admits the accepted
// Tickets first and takes one in the same call: an accepted Ticket the Queue
// may admit is its work before it has a queue entry, also when only the
// policy its device reported last rules it out (the claim replaces that
// policy before it admits). A landing intent is
// settled with no group check: it is the Queue's work even in a group whose
// access the Queue lost.

import { expect, test } from "bun:test";
import { workerReadyHint } from "../src/project/worker-team.ts";
import { ALL } from "./board-support.ts";
import { resubmitWorld, type Who, type World } from "./resubmit-support.ts";

const hint = (w: World, who: Who, chat = ALL) =>
  workerReadyHint(
    w.db,
    chat,
    "app",
    { role: "queue", agent_id: who.agent, device_id: who.device, label: "queue", family: "codex" },
    1000,
  );

/** Ticket T1 with a green candidate, and a Queue agent `QUE` enrolled for `app`. */
function queueWorld(): { w: World; queue: Who; candidate: string } {
  const w = resubmitWorld();
  const queue = w.who("QUE", "queue", "codex", 4);
  w.sql((c) =>
    c.run(
      "INSERT INTO work_queue_devices(device_id,agent_id,repo,url,branch) VALUES ('D-QUE','QUE','app','/srv/app.git','main')",
    ),
  );
  return { w, queue, candidate: w.built().id };
}

const accept = (w: World, candidate: string) =>
  w.sql((c) =>
    c
      .query(
        "UPDATE work_tickets SET state='accepted', waits=NULL, accepted_candidate_id=?1 WHERE id='T1'",
      )
      .run(candidate),
  );

/** Request R1 and its Ticket move to group G2, where the Queue has no seat. */
function toOtherGroup(w: World): void {
  w.b.group("G2");
  w.sql((c) => c.run("UPDATE work_requests SET chat_id='G2' WHERE id='R1'"));
}

const entry = (w: World, candidate: string, phase: string): string =>
  w.sql((c) => {
    c.query(
      `INSERT INTO work_queue(ticket_id,accepted_rev,candidate_id,repo,url,branch,phase)
         VALUES ('T1',1,?1,'app','/srv/app.git','main',?2)`,
    ).run(candidate, phase);
    return String(c.query<{ id: number }, []>("SELECT max(id) AS id FROM work_queue").get()?.id);
  });

test("gap closed: an accepted Ticket the Queue may admit is its work before its entry exists", () => {
  const { w, queue, candidate } = queueWorld();
  expect(hint(w, queue)).toBeNull();
  accept(w, candidate);
  expect(hint(w, queue)).toBe("T1");
  // Another repository's Queue has nothing to take.
  expect(
    workerReadyHint(
      w.db,
      ALL,
      "other",
      { role: "queue", agent_id: "QUE", device_id: "D-QUE", label: "queue", family: "codex" },
      1000,
    ),
  ).toBeNull();
  // Held back from the Queue, or waiting for the lead: not admitted.
  w.sql((c) => c.run("UPDATE work_tickets SET queue_hold=1 WHERE id='T1'"));
  expect(hint(w, queue)).toBeNull();
  w.sql((c) => c.run("UPDATE work_tickets SET queue_hold=0, waits='lead' WHERE id='T1'"));
  expect(hint(w, queue)).toBeNull();
});

test("an accepted Ticket of a group the Queue has no seat in is none", () => {
  const { w, queue, candidate } = queueWorld();
  accept(w, candidate);
  toOtherGroup(w);
  expect(hint(w, queue, "G2")).toBeNull();
});

test("gap closed: a landing intent is the Queue's work in a group whose access it lost", () => {
  const { w, queue, candidate } = queueWorld();
  w.sql((c) => c.run("UPDATE work_tickets SET state='queue', waits=NULL WHERE id='T1'"));
  const waiting = entry(w, candidate, "waiting");
  expect(hint(w, queue)).toBe(waiting);
  toOtherGroup(w);
  // A waiting entry is checked against the group, as the claim checks it.
  expect(hint(w, queue, "G2")).toBeNull();
  w.sql((c) => c.run(`UPDATE work_queue SET phase='landing' WHERE id=${waiting}`));
  expect(hint(w, queue, "G2")).toBe(waiting);
  w.sql((c) => c.run(`UPDATE work_queue SET phase='unknown' WHERE id=${waiting}`));
  expect(hint(w, queue, "G2")).toBe(waiting);
});

test("gap closed: an accepted Ticket that only the last reported policy rules out is the Queue's work", () => {
  const { w, queue, candidate } = queueWorld();
  accept(w, candidate);
  // The device last reported a policy without the candidate's pinned profile; queue/claim
  // replaces it with the one it is sent before it admits, so the Ticket may still be taken.
  w.sql((c) => c.run("UPDATE work_queue_devices SET allowed='[]' WHERE device_id='D-QUE'"));
  expect(hint(w, queue)).toBe("T1");
  // Still checked against the group, as the claim checks it.
  toOtherGroup(w);
  expect(hint(w, queue, "G2")).toBeNull();
});
