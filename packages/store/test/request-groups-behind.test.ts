/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// How far a group branch is behind the base (no Rust counterpart): the Queue
// reports the count after its sync, the store keeps it with the group and
// returns it with the group, and a later report replaces it. A group made
// before the migration has no count.

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { write } from "../src/conn.ts";
import { closeProject, openProject } from "../src/project/index.ts";
import { requestGroup, requestGroups } from "../src/project/request-groups.ts";
import { branchBehind, branchMade } from "../src/project/request-groups-branch.ts";
import { startApprovedGroups } from "../src/project/request-groups-order.ts";
import { createGroupsTx } from "../src/project/request-groups-write.ts";
import { type Board, newBoard } from "./board-support.ts";
import { projectBelow } from "./migrate-support.ts";

function stand(): Board {
  const b = newBoard();
  for (const n of [1, 2]) {
    const r = b.building(`R${n}`, `r${n}`);
    b.go(b.ticket(`T${n}`, r.id), "ready");
  }
  write(b.db, (c) =>
    c.run(
      "INSERT INTO work_repos(name, url, base, set_by, set_at) VALUES ('web', 'u', 'main', 'A', 1)",
    ),
  );
  write(b.db, (c) => createGroupsTx(c, null, [{ requests: ["r1"], reason: "One." }], "A", 50));
  startApprovedGroups(b.db);
  return b;
}

test("c1: the count the Queue reports is kept with the group, returned with it and replaced by a later report", () => {
  const b = stand();
  expect(requestGroup(b.db, "g1")).toMatchObject({
    behind: null,
    behind_at: null,
    behind_base: null,
  });
  // No branch made yet: nothing is kept.
  expect(branchBehind(b.db, "web", "g1", 3, "main")).toBeNull();
  expect(branchMade(b.db, "web", "g1")).toBe(true);
  const rev = requestGroup(b.db, "g1")?.rev;
  expect(branchBehind(b.db, "web", "G1", 3, "main")).toBe(true);
  expect(requestGroups(b.db).find((g) => g.code === "g1")).toMatchObject({
    behind: 3,
    behind_base: "main",
  });
  expect(requestGroup(b.db, "g1")?.behind_at).not.toBeNull();
  // The same report again changes nothing that a viewer sees; a later one replaces it.
  expect(branchBehind(b.db, "web", "g1", 3, "main")).toBe(false);
  expect(branchBehind(b.db, "web", "g1", 0, "main")).toBe(true);
  expect(requestGroup(b.db, "g1")).toMatchObject({ behind: 0, behind_base: "main", rev });
});

test("a report for a group of another repository or an unknown group is refused", () => {
  const b = stand();
  branchMade(b.db, "web", "g1");
  expect(branchBehind(b.db, "other", "g1", 2, "main")).toBeNull();
  expect(branchBehind(b.db, "web", "g9", 2, "main")).toBeNull();
  expect(requestGroup(b.db, "g1")?.behind).toBeNull();
});

test("c2: a database below the migration opens with its groups kept and their count unknown", () => {
  const path = projectBelow(117, (c) => {
    c.run(`
      INSERT INTO principals(id,name,kind,account_id,role,created_at)
        VALUES('A','alex','human','ACCOUNT','owner',1);
      INSERT INTO request_groups(id,seq,code,state,reason,decision_id,created_at,created_by,updated_at)
        VALUES('G1',1,'g1','working','Together.','D1',1,'A',1);`);
  });
  const before = new Database(path);
  expect(
    (before.query("PRAGMA table_info(request_groups)").all() as { name: string }[]).map(
      (r) => r.name,
    ),
  ).not.toContain("behind");
  before.close();

  const db = openProject(path);
  const g = requestGroup(db, "g1");
  expect(g).toMatchObject({
    code: "g1",
    state: "working",
    behind: null,
    behind_at: null,
    behind_base: null,
  });
  closeProject(db);
  const raw = new Database(path);
  expect(() => raw.run("UPDATE request_groups SET behind=-1")).toThrow();
  raw.run("UPDATE request_groups SET behind=4, behind_at=2, behind_base='main'");
  expect(raw.query("SELECT behind FROM request_groups").get()).toEqual({ behind: 4 });
  raw.close();
});
