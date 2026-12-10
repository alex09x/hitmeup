/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Sequential work of a group: a Request waits for the Requests before it in
// its group (to be done or cancelled), and for a person's approval of a
// proposed group; neither shaping nor the dispatch of a Run starts it before.
// An approved group starts (working, with its branch); the Queue makes that
// branch from the base and reports it, and only then does any Request of the
// group go on. Its Tickets land on that branch.

import { expect, test } from "bun:test";
import { write } from "../src/conn.ts";
import { requestGroup } from "../src/project/request-groups.ts";
import { branchMade, groupRepoTx, pendingBranches } from "../src/project/request-groups-branch.ts";
import {
  groupTargetTx,
  heldByGroupTx,
  startApprovedGroups,
  startGroupTx,
} from "../src/project/request-groups-order.ts";
import { createGroupsTx } from "../src/project/request-groups-write.ts";
import { workRequest } from "../src/project/work.ts";
import { workDispatchOpen } from "../src/project/work-dispatch.ts";
import { workShapePending } from "../src/project/work-shape.ts";
import { type Board, newBoard } from "./board-support.ts";

/** A board with Requests r1..r3 in Building, each with a Ticket T<n> Ready. */
function stand(): Board {
  const b = newBoard();
  for (const n of [1, 2, 3]) {
    const r = b.building(`R${n}`, `r${n}`);
    b.go(b.ticket(`T${n}`, r.id), "ready");
  }
  return b;
}

const decide = (b: Board, requests: string[]) =>
  write(b.db, (c) => createGroupsTx(c, null, [{ requests, reason: "They go together." }], "A", 50));

const held = (b: Board, request: string) => write(b.db, (c) => heldByGroupTx(c, request));
const finish = (b: Board, id: string, state: string) =>
  write(b.db, (c) => c.query("UPDATE work_requests SET state=?2 WHERE id=?1").run(id, state));
const needApproval = (b: Board) =>
  write(b.db, (c) =>
    c.run(
      "INSERT INTO settings(key, value, updated_at, updated_by) VALUES ('groups_need_approval', 'true', 1, 'A')",
    ),
  );
const tickets = (b: Board) => workDispatchOpen(b.db).map((i) => i.ticket_id);

/** Every group's branch is made, as the Queue reports it. */
const made = (b: Board) =>
  write(b.db, (c) =>
    c.run("UPDATE request_groups SET branch_made_at=1 WHERE branch_made_at IS NULL"),
  );

test("a Request outside any group is never held", () => {
  const b = stand();
  expect(held(b, "R1")).toBeNull();
  expect(tickets(b)).toEqual(["T1", "T2", "T3"]);
});

test("the second Request of a group is held until the first is done or cancelled", () => {
  const b = stand();
  decide(b, ["r1", "r2", "r3"]);
  made(b);
  expect(held(b, "R1")).toBeNull();
  expect(held(b, "R2")).toContain("Request r1 has not landed yet");
  expect(held(b, "R3")).toContain("Request r1 has not landed yet");
  // Its Run is not dispatched, whatever the Ticket's state.
  expect(tickets(b)).toEqual(["T1"]);
  finish(b, "R1", "done");
  expect(held(b, "R2")).toBeNull();
  expect(held(b, "R3")).toContain("Request r2 has not landed yet");
  expect(tickets(b)).toEqual(["T1", "T2"]);
  finish(b, "R2", "cancelled");
  expect(held(b, "R3")).toBeNull();
  expect(tickets(b)).toEqual(["T1", "T2", "T3"]);
});

test("a Request that is not yet shaped waits for its turn, and is shaped when it comes", () => {
  const b = newBoard();
  b.request("R1", "r1");
  b.request("R2", "r2");
  const pending = () => workShapePending(b.db).map((r) => r.code);
  expect(pending()).toEqual(["r1", "r2"]);
  decide(b, ["r1", "r2"]);
  // Not even the first is shaped before the group's branch is made.
  expect(pending()).toEqual([]);
  made(b);
  expect(pending()).toEqual(["r1"]);
  // Done: it is not shaped any more, and the next one's turn has come.
  finish(b, "R1", "done");
  expect(pending()).toEqual(["r2"]);
  expect(workRequest(b.db, "R2")?.state).toBe("inbox");
});

test("a proposed group holds every Request until a person approves it", () => {
  const b = stand();
  needApproval(b);
  const [g] = decide(b, ["r1", "r2"]);
  expect(g?.state).toBe("proposed");
  expect(held(b, "R1")).toContain("waits for a person's approval");
  expect(held(b, "R2")).toContain("waits for a person's approval");
  expect(tickets(b)).toEqual(["T3"]);
  write(b.db, (c) => c.run("UPDATE request_groups SET state='approved'"));
  // Approved, but its branch is not made yet: still nothing runs.
  expect(held(b, "R1")).toContain("its branch is not made from the base yet");
  expect(tickets(b)).toEqual(["T3"]);
  made(b);
  expect(held(b, "R1")).toBeNull();
  expect(tickets(b)).toEqual(["T1", "T3"]);
});

const web = (b: Board, name = "web") =>
  write(b.db, (c) =>
    c.run(
      "INSERT INTO work_repos(name, url, base, set_by, set_at) VALUES (?1, 'u', 'main', 'A', 1)",
      [name],
    ),
  );

test("a started group's branch is made once, by the Queue of its repository, before any Request goes on", () => {
  const b = stand();
  web(b);
  decide(b, ["r1", "r2"]);
  // An approved group has no branch to make until it starts.
  expect(pendingBranches(b.db, "web")).toEqual([]);
  expect(startApprovedGroups(b.db)).toBe(1);
  expect(held(b, "R1")).toContain("its branch is not made from the base yet");
  expect(tickets(b)).toEqual(["T3"]);
  expect(pendingBranches(b.db, "WEB")).toEqual([{ code: "g1", branch: "hmu/group/g1" }]);
  expect(pendingBranches(b.db, "other")).toEqual([]);
  // Another repository's Queue cannot report it made.
  expect(branchMade(b.db, "other", "g1")).toBe(false);
  expect(held(b, "R1")).not.toBeNull();
  const rev = requestGroup(b.db, "g1")?.rev;
  expect(branchMade(b.db, "web", "G1")).toBe(true);
  expect(requestGroup(b.db, "g1")?.rev).toBe((rev ?? 0) + 1);
  expect(pendingBranches(b.db, "web")).toEqual([]);
  expect(held(b, "R1")).toBeNull();
  expect(held(b, "R2")).toContain("Request r1 has not landed yet");
  expect(tickets(b)).toEqual(["T1", "T3"]);
  // Reported again after a restart: nothing changes.
  expect(branchMade(b.db, "web", "g1")).toBe(false);
  expect(requestGroup(b.db, "g1")?.rev).toBe((rev ?? 0) + 1);
});

test("a Queue that made the branch under a project-named form reports it, and the group lands there", () => {
  const b = stand();
  web(b);
  decide(b, ["r1"]);
  startApprovedGroups(b.db);
  const own = `hmu/group/${"01h".padEnd(25, "z")}1-g1`;
  const branchOf = (x: Board) =>
    write(x.db, (c) =>
      c.query<{ branch: string }, []>("SELECT branch FROM request_groups WHERE code='g1'").get(),
    )?.branch;
  // A name of another group is not accepted.
  expect(branchMade(b.db, "web", "g1", "hmu/group/g2")).toBe(true);
  expect(branchOf(b)).toBe("hmu/group/g1");
  const c = stand();
  web(c);
  decide(c, ["r1"]);
  startApprovedGroups(c.db);
  expect(branchMade(c.db, "web", "g1", own)).toBe(true);
  expect(branchOf(c)).toBe(own);
});

test("a group belongs to the repository of its poll, else to the project's only repository", () => {
  const b = stand();
  decide(b, ["r1"]);
  startApprovedGroups(b.db);
  // No repository at all, or two and no poll to say: no Queue can make the branch.
  const id = requestGroup(b.db, "g1")?.id ?? "";
  expect(write(b.db, (c) => groupRepoTx(c, id))).toBeNull();
  web(b);
  expect(write(b.db, (c) => groupRepoTx(c, id))).toBe("web");
  web(b, "docs");
  expect(write(b.db, (c) => groupRepoTx(c, id))).toBeNull();
  write(b.db, (c) => {
    c.run("INSERT INTO intake_batches(id, binding, grouping, created_at) VALUES ('B1','docs',1,1)");
    c.run(
      "INSERT INTO intake_batch_items(request_id, batch_id, issue_number, state, position) VALUES ('R1','B1',1,'ordinary',0)",
    );
  });
  expect(write(b.db, (c) => groupRepoTx(c, id))).toBe("docs");
  expect(pendingBranches(b.db, "docs")).toHaveLength(1);
  expect(pendingBranches(b.db, "web")).toEqual([]);
});

test("an approved group starts once: working, with a branch named after its code", () => {
  const b = stand();
  decide(b, ["r1", "r2"]);
  decide(b, ["r3"]);
  expect(startApprovedGroups(b.db)).toBe(2);
  expect(requestGroup(b.db, "g1")).toMatchObject({ state: "working", rev: 2 });
  expect(
    write(b.db, (c) => c.query("SELECT code, branch FROM request_groups ORDER BY seq").all()),
  ).toEqual([
    { code: "g1", branch: "hmu/group/g1" },
    { code: "g2", branch: "hmu/group/g2" },
  ]);
  // Nothing is left to start, and nothing changes the second time.
  expect(startApprovedGroups(b.db)).toBe(0);
  expect(requestGroup(b.db, "g1")?.rev).toBe(2);
  expect(write(b.db, (c) => startGroupTx(c, requestGroup(b.db, "g1")?.id ?? "", 60))).toBe(
    "hmu/group/g1",
  );
  expect(requestGroup(b.db, "g1")?.rev).toBe(2);
});

test("the Tickets of a group land on its branch, those of a Request outside any group on the base", () => {
  const b = stand();
  decide(b, ["r1", "r2"]);
  const target = (id: string) => write(b.db, (c) => groupTargetTx(c, id, 60));
  expect(target("R3")).toBeNull();
  // The group starts with its first Ticket: no sweep is needed for the branch.
  expect(requestGroup(b.db, "g1")?.state).toBe("approved");
  expect(target("R1")).toBe("hmu/group/g1");
  expect(requestGroup(b.db, "g1")?.state).toBe("working");
  expect(target("R2")).toBe("hmu/group/g1");
});

test("a proposed group has no branch to land on", () => {
  const b = stand();
  needApproval(b);
  decide(b, ["r1"]);
  expect(write(b.db, (c) => groupTargetTx(c, "R1", 60))).toBeNull();
  expect(startApprovedGroups(b.db)).toBe(0);
});
