/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A working group whose Requests are all cancelled ends done, and its branch
// is deleted by the Queue only when it has no PR.

import { expect, test } from "bun:test";
import { write } from "../src/conn.ts";
import { requestGroup } from "../src/project/request-groups.ts";
import { endJobs, endReport, sweepEnds } from "../src/project/request-groups-end.ts";
import { createGroupsTx } from "../src/project/request-groups-write.ts";
import { type Board, newBoard } from "./board-support.ts";

/** A repository `web`, Requests r1 and r2, and the working group g1 of `codes`. */
function stand(codes: string[]): Board {
  const b = newBoard();
  for (const code of codes) b.building(code.toUpperCase(), code);
  write(b.db, (c) => {
    c.run(
      "INSERT INTO work_repos(name, url, base, set_by, set_at) VALUES ('web', 'u', 'main', 'A', 1)",
    );
    createGroupsTx(c, null, [{ requests: codes, reason: "Together." }], "A", 50);
    c.run(
      "UPDATE request_groups SET state='working', branch='hmu/group/g1', branch_made_at=1 WHERE code='g1'",
    );
  });
  return b;
}

const cancel = (b: Board, code: string) =>
  write(b.db, (c) => c.run("UPDATE work_requests SET state='cancelled' WHERE code=?1", [code]));
const deleteJobs = (b: Board) => endJobs(b.db, "web").filter((j) => j.action === "delete_branch");
const deleted = (b: Board) => endReport(b.db, "web", "g1", { kind: "branch_deleted" }, "A");

test("c1: a group of one cancelled Request becomes done; one with a live Request stays working", () => {
  const b = stand(["r1"]);
  expect(sweepEnds(b.db)).toBe(0);
  cancel(b, "r1");
  expect(sweepEnds(b.db)).toBe(1);
  const g = requestGroup(b.db, "g1");
  expect(g?.state).toBe("done");
  expect(g?.end_note).toBe("all Requests cancelled");
  const events = write(b.db, (c) =>
    c.query<{ payload: string }, []>("SELECT payload FROM events WHERE type='work.group'").all(),
  );
  expect(events.length).toBe(1);
  expect(sweepEnds(b.db)).toBe(0);

  const live = stand(["r1", "r2"]);
  cancel(live, "r1");
  expect(sweepEnds(live.db)).toBe(0);
  expect(requestGroup(live.db, "g1")?.state).toBe("working");
});

test("an open fix of a Ticket keeps an all-cancelled group working", () => {
  const b = stand(["r1"]);
  const rid = write(
    b.db,
    (c) => c.query<{ id: string }, []>("SELECT id FROM work_requests").get()?.id ?? "",
  );
  const t = b.ticket("T1", rid);
  cancel(b, "r1");
  write(b.db, (c) =>
    c.run(
      `INSERT INTO request_group_fixes(group_id, ticket_id, source, head, why, attributed, created_at)
       SELECT id, ?1, 'ci', 'h', 'w', 1, 1 FROM request_groups WHERE code='g1'`,
      [t.id],
    ),
  );
  expect(sweepEnds(b.db)).toBe(0);
  expect(requestGroup(b.db, "g1")?.state).toBe("working");
});

test("c2: delete_branch is offered without a PR until branch_deleted is reported", () => {
  const b = stand(["r1"]);
  expect(deleteJobs(b)).toEqual([]);
  cancel(b, "r1");
  sweepEnds(b.db);
  expect(deleteJobs(b)).toMatchObject([{ code: "g1", branch: "hmu/group/g1", pr_number: null }]);
  expect(deleted(b).applied).toBe(true);
  expect(deleteJobs(b)).toEqual([]);
  // A repeat changes nothing.
  expect(deleted(b).applied).toBe(false);
});

test("c2: a group with a PR is never offered delete_branch", () => {
  const b = stand(["r1"]);
  write(b.db, (c) => c.run("UPDATE request_groups SET pr_number=7, pr_url='u' WHERE code='g1'"));
  cancel(b, "r1");
  sweepEnds(b.db);
  expect(requestGroup(b.db, "g1")?.state).toBe("done");
  expect(deleteJobs(b)).toEqual([]);
  expect(deleted(b).applied).toBe(false);
});
