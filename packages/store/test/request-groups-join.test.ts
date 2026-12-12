/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Intake: a new issue joins an open group (proposed, approved or working, with
// room) when the grouper's answer says `join` with a reason; a refused join
// changes nothing; the fallback joins only on a reasoned decision.

import { expect, test } from "bun:test";
import { join } from "node:path";
import { read, write } from "../src/conn.ts";
import { createProject, type ProjectDb } from "../src/project/index.ts";
import { insertPrincipal } from "../src/project/principals.ts";
import { requestGroup, requestGroups } from "../src/project/request-groups.ts";
import { decideBatch, groupAlone } from "../src/project/request-groups-decide.ts";
import { openGroupsTx } from "../src/project/request-groups-join.ts";
import { createGroups } from "../src/project/request-groups-write.ts";
import { setProjectSetting } from "../src/project/settings.ts";
import { tempDir, thrown } from "./support.ts";

/** A project with an owner (A), Requests r1..r6 and a batch B1 holding the Requests `batch`. */
function stand(batch: string[]): ProjectDb {
  const db = createProject(join(tempDir(), "p.db"), "P1");
  insertPrincipal(db, {
    id: "A",
    name: "a",
    kind: "human",
    account_id: "acc-A",
    role: "owner",
    audit: false,
    about: null,
    created_at: 1,
    paused_at: null,
    removed_at: null,
    roles: [],
  });
  write(db, (c) => {
    for (let i = 1; i <= 6; i++) {
      c.run(
        `INSERT INTO work_requests(id,code,title,state,chat_id,thread_id,created_by,created_at,updated_at)
           VALUES('R${i}','r${i}','Request ${i}','inbox','P','M${i}','A',1,1)`,
      );
    }
    c.run("INSERT INTO intake_batches(id,binding,grouping,created_at) VALUES('B1','b',1,1)");
    for (const [n, k] of batch.entries()) {
      c.run(
        `INSERT INTO intake_batch_items(request_id,batch_id,issue_number,state,position)
           VALUES(?1,'B1',?2,'unsorted',?3)`,
        [k.toUpperCase(), 10 + n, n],
      );
    }
  });
  return db;
}

const state = (db: ProjectDb, g: string, to: string) =>
  write(db, (c) => c.run("UPDATE request_groups SET state=?2 WHERE code=?1", [g, to]));
const codes = (db: ProjectDb, g: string) =>
  requestGroup(db, g)?.requests.map((r) => r.code) ?? null;
const message = (f: () => unknown) => {
  const d = thrown(f).detail;
  return d.kind === "work_rule" ? d.message : "";
};

test("an issue joins the open working group when the answer says join, the reason is kept", () => {
  const db = stand(["r2"]);
  createGroups(db, null, [{ requests: ["r1"], reason: "first" }], "A");
  state(db, "g1", "working");
  const out = decideBatch(
    db,
    "B1",
    [{ requests: ["r2"], reason: "Same login page.", join: "g1" }],
    "A",
  );
  expect(out.map((g) => g.code)).toEqual(["g1"]);
  expect(requestGroups(db)).toHaveLength(1);
  const g = requestGroup(db, "g1");
  expect(g?.state).toBe("working");
  expect(g?.requests.map((r) => [r.code, r.reason])).toEqual([
    ["r1", "first"],
    ["r2", "Same login page."],
  ]);
});

test("a join with no reason, into a full group, a group in review or an unknown group is refused whole", () => {
  const db = stand(["r3", "r4"]);
  createGroups(db, null, [{ requests: ["r1", "r2"], reason: "pair" }], "A");
  setProjectSetting(db, "group_max_issues", 2, "A");
  const before = JSON.stringify(requestGroups(db));
  const tries = [
    { reason: "  ", join: "g1", text: "no reason" },
    { reason: "fits", join: "g1", text: "pass the limit" },
    { reason: "fits", join: "g99", text: "no group g99" },
  ];
  for (const t of tries) {
    const answer = [{ requests: ["r3", "r4"], reason: t.reason, join: t.join }];
    expect(message(() => decideBatch(db, "B1", answer, "A"))).toContain(t.text);
  }
  setProjectSetting(db, "group_max_issues", 6, "A");
  for (const s of ["group_review", "full_test", "merging", "releasing", "done"]) {
    state(db, "g1", s);
    const answer = [
      { requests: ["r3"], reason: "fits", join: "g1" },
      { requests: ["r4"], reason: "own" },
    ];
    expect(message(() => decideBatch(db, "B1", answer, "A"))).toContain("takes no new Requests");
    expect(codes(db, "g1")).toEqual(["r1", "r2"]);
    expect(requestGroups(db)).toHaveLength(1);
  }
  state(db, "g1", "approved");
  expect(JSON.stringify(requestGroups(db))).toBe(before);
  // The same answer is fine once the group can take it, and r3 and r4 are still waiting.
  decideBatch(db, "B1", [{ requests: ["r3", "r4"], reason: "fits", join: "g1" }], "A");
  expect(codes(db, "g1")).toEqual(["r1", "r2", "r3", "r4"]);
});

test("the open groups listed for the grouper have room and take Requests", () => {
  const db = stand(["r5"]);
  createGroups(
    db,
    null,
    [
      { requests: ["r1", "r2"], reason: "pair" },
      { requests: ["r3"], reason: "one" },
    ],
    "A",
  );
  setProjectSetting(db, "group_max_issues", 2, "A");
  expect(read(db, openGroupsTx).map((g) => g.code)).toEqual(["g2"]);
  setProjectSetting(db, "group_max_issues", 6, "A");
  state(db, "g1", "group_review");
  expect(read(db, openGroupsTx).map((g) => [g.code, g.requests.length])).toEqual([["g2", 1]]);
});

test("the fallback without join decisions makes a group per Request even when a group has room", () => {
  const db = stand(["r2", "r3"]);
  createGroups(db, null, [{ requests: ["r1"], reason: "first" }], "A");
  const out = groupAlone(db, "B1", "no valid answer", "A");
  expect(out.map((g) => g.requests.map((r) => r.code))).toEqual([["r2"], ["r3"]]);
  expect(codes(db, "g1")).toEqual(["r1"]);
  expect(requestGroups(db)).toHaveLength(3);
});

test("the fallback joins the Request with a reasoned decision; the others get their own groups", () => {
  const db = stand(["r2", "r3", "r4"]);
  createGroups(db, null, [{ requests: ["r1"], reason: "first" }], "A");
  createGroups(db, null, [{ requests: ["r5"], reason: "other" }], "A");
  state(db, "g2", "group_review");
  const out = groupAlone(db, "B1", "no valid answer", "A", [
    { request: "r2", group: "g1", reason: "Same page." },
    // Unsuitable (closed to Requests): this one goes to a group of its own.
    { request: "r3", group: "g2", reason: "Looked alike." },
  ]);
  expect(out.map((g) => g.code)).toEqual(["g1", "g3", "g4"]);
  expect(requestGroup(db, "g1")?.requests.map((r) => [r.code, r.reason])).toEqual([
    ["r1", "first"],
    ["r2", "Same page."],
  ]);
  expect(codes(db, "g2")).toEqual(["r5"]);
  expect(codes(db, "g3")).toEqual(["r3"]);
  expect(codes(db, "g4")).toEqual(["r4"]);
  // A decision with no reason, or for a Request not waiting, is refused.
  const db2 = stand(["r2"]);
  createGroups(db2, null, [{ requests: ["r1"], reason: "first" }], "A");
  expect(
    message(() => groupAlone(db2, "B1", "x", "A", [{ request: "r2", group: "g1", reason: " " }])),
  ).toContain("no reason");
  expect(
    message(() => groupAlone(db2, "B1", "x", "A", [{ request: "r6", group: "g1", reason: "y" }])),
  ).toContain("not a Request waiting");
  expect(codes(db2, "g1")).toEqual(["r1"]);
});

test("two unrelated issues with no open group make two groups", () => {
  const db = stand(["r1", "r2"]);
  const out = decideBatch(
    db,
    "B1",
    [
      { requests: ["r1"], reason: "login" },
      { requests: ["r2"], reason: "billing" },
    ],
    "A",
  );
  expect(out.map((g) => [g.code, g.requests.map((r) => r.code)])).toEqual([
    ["g1", ["r1"]],
    ["g2", ["r2"]],
  ]);
});
