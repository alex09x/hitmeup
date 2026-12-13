/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A person puts an accepted Ticket that waits for the lead because of its
// group back in the Queue (no Rust counterpart): the wait and its note go, the
// acceptance stays, and nothing else is touched.

import { expect, test } from "bun:test";
import { write } from "../src/conn.ts";
import { CONFLICT_NOTE } from "../src/project/queue-group-conflict.ts";
import { workRequeueTicket } from "../src/project/queue-group-requeue.ts";
import { queueAdmissions } from "../src/project/queue-intake.ts";
import { createGroupsTx } from "../src/project/request-groups-write.ts";
import { workSetRepo } from "../src/project/work-setup.ts";
import { lineIn } from "./board-support.ts";
import { resubmitWorld } from "./resubmit-support.ts";

/** Ticket T1 of Request R-1, accepted with its build, in group g1 (working, its branch made). */
function world(waits: string | null, note: string | null, state = "accepted") {
  const w = resubmitWorld();
  w.who("QUE", "queue", "codex", 4);
  workSetRepo(w.db, "app", "/srv/app.git", "main", null, "O", 1);
  w.sql((c) =>
    c.run(
      "INSERT INTO work_queue_devices(device_id,agent_id,repo,url,branch) VALUES ('D-QUE','QUE','app','/srv/app.git','main')",
    ),
  );
  const candidate = w.built().id;
  write(w.db, (c) => createGroupsTx(c, null, [{ requests: ["R-1"], reason: "One." }], "A", 50));
  w.sql((c) => {
    c.run("UPDATE request_groups SET state='working', branch_made_at=1, branch='hmu/group/g1'");
    c.query(
      "UPDATE work_tickets SET state=?3, waits=?1, note=?2, accepted_candidate_id=?4 WHERE id='T1'",
    ).run(waits, note, state, candidate);
  });
  let n = 0;
  const requeue = (ifRev = w.ticket().rev) => {
    n += 1;
    const t = w.ticket();
    return workRequeueTicket(
      w.db,
      "T1",
      ifRev,
      w.b.by(9_000 + n),
      lineIn(t.chat_id, `RQ${n}`, t.thread_id, 9_000 + n),
    );
  };
  const admitted = () => queueAdmissions(w.db).some(([id]) => id === "T1");
  const group = (sql: string) => w.sql((c) => c.run(sql));
  return { w, requeue, admitted, group };
}

test("c1: a conflict-noted Ticket is requeued: waits and note empty, still accepted, admitted again", () => {
  const s = world("lead", `${CONFLICT_NOTE}The base does not merge.`);
  const before = s.w.ticket();
  expect(s.admitted()).toBe(false);
  const out = s.requeue();
  expect(out).toMatchObject({ state: "accepted", waits: null, note: null, rev: before.rev + 1 });
  expect(out.accepted_candidate_id).toBe(before.accepted_candidate_id);
  expect(s.admitted()).toBe(true);
});

test("c2: a group that waits on a merge-refused reason frees a Ticket with no conflict note", () => {
  const s = world("lead", "Runs failed.");
  s.group("UPDATE request_groups SET state='merging', merge_refused='Push refused.'");
  expect(s.admitted()).toBe(false);
  expect(s.requeue()).toMatchObject({ state: "accepted", waits: null, note: null });
  expect(s.admitted()).toBe(true);
});

/** What the refusal leaves: the Ticket row. */
const row = (s: ReturnType<typeof world>) => JSON.stringify(s.w.ticket());

test("c3: a Ticket that is not accepted, waits for another, has a plain lead wait or a stale rev is refused and unchanged", () => {
  const cases: [string, ReturnType<typeof world>][] = [
    ["not accepted", world("lead", `${CONFLICT_NOTE}x`, "ready")],
    ["waits for a person", world("person", `${CONFLICT_NOTE}x`)],
    ["waits for nothing", world(null, null)],
    ["plain lead wait", world("lead", "Runs failed.")],
    ["group ended", world("lead", `${CONFLICT_NOTE}x`)],
  ];
  cases[4]?.[1].group("UPDATE request_groups SET state='done'");
  for (const [name, s] of cases) {
    const before = row(s);
    expect(() => s.requeue(), name).toThrow();
    expect(row(s), name).toBe(before);
  }
  const s = world("lead", `${CONFLICT_NOTE}x`);
  const before = row(s);
  expect(() => s.requeue(s.w.ticket().rev - 1)).toThrow();
  expect(row(s)).toBe(before);
  // A plain lead wait stays plain even in a group that is not ended.
  const plain = world("lead", "Runs failed.");
  plain.group("DELETE FROM request_group_items");
  expect(() => plain.requeue()).toThrow();
});
