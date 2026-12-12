/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Groups of Requests: a decision makes groups, a Request is in at most one,
// the maximum size and the approval setting are enforced, a Request moves or
// is taken out only while its groups are not in work, and only a person who
// owns or administers the project changes any of it.

import { expect, test } from "bun:test";
import { join } from "node:path";
import { write } from "../src/conn.ts";
import { createProject, type ProjectDb } from "../src/project/index.ts";
import { insertPrincipal } from "../src/project/principals.ts";
import { groupOfRequest, requestGroup, requestGroups } from "../src/project/request-groups.ts";
import { mergeGroups } from "../src/project/request-groups-combine.ts";
import { groupJournal } from "../src/project/request-groups-journal.ts";
import { moveToGroup, takeOutOfGroup } from "../src/project/request-groups-move.ts";
import { approveGroup, createGroups } from "../src/project/request-groups-write.ts";
import { setProjectSetting } from "../src/project/settings.ts";
import { tempDir, thrown } from "./support.ts";

const person = (id: string, role: string, kind = "human") => ({
  id,
  name: id.toLowerCase(),
  kind,
  account_id: `acc-${id}`,
  role,
  audit: false,
  about: null,
  created_at: 1,
  paused_at: null,
  removed_at: null,
  roles: [],
});

/** A project with an owner (A), an admin (D), a member (M) and an agent (G); `n` open Requests r1..rn. */
function stand(n = 8): ProjectDb {
  const db = createProject(join(tempDir(), "p.db"), "P1");
  insertPrincipal(db, person("A", "owner"));
  insertPrincipal(db, person("D", "admin"));
  insertPrincipal(db, person("M", "member"));
  insertPrincipal(db, person("G", "admin", "agent"));
  write(db, (c) => {
    for (let i = 1; i <= n; i++) {
      c.run(
        `INSERT INTO work_requests(id,code,title,state,chat_id,thread_id,created_by,created_at,updated_at)
           VALUES('R${i}','r${i}','Request ${i}','inbox','P','M${i}','A',1,1)`,
      );
    }
  });
  return db;
}

const codes = (db: ProjectDb, g: string) =>
  requestGroup(db, g)?.requests.map((r) => r.code) ?? null;
const kind = (f: () => unknown) => thrown(f).detail.kind;
const message = (f: () => unknown) => {
  const d = thrown(f).detail;
  return d.kind === "work_rule" ? d.message : "";
};

function mergeStand() {
  const db = stand();
  setProjectSetting(db, "groups_need_approval", true, "A");
  createGroups(
    db,
    null,
    [
      { requests: ["r2", "r1"], reason: "Target reason." },
      { requests: ["r4", "r3"], reason: "Source reason." },
    ],
    "A",
  );
  return db;
}

test("merging proposed groups appends Requests with their reasons and journals both groups", () => {
  const db = mergeStand();
  const { source, target, status } = mergeGroups(db, "g2", "g1", "D");
  expect(status).toBe("merged");
  expect(source).toMatchObject({ state: "done", requests: [], end_note: "Merged into g1." });
  expect(target.state).toBe("proposed");
  expect(target.requests.map((r) => [r.code, r.position, r.reason])).toEqual([
    ["r2", 1, "Target reason."],
    ["r1", 2, "Target reason."],
    ["r4", 3, "Source reason."],
    ["r3", 4, "Source reason."],
  ]);
  for (const g of [source, target]) {
    const entries = groupJournal(db, g.id);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.kind).toBe("group_merged");
    expect(JSON.parse(entries[0]?.body ?? "{}")).toMatchObject({
      source: "g2",
      target: "g1",
      by: "D",
    });
  }
});

test.each(["g1", "g2"])("merge refuses group_review or later on %s without changes", (code) => {
  const db = mergeStand();
  for (const state of [
    "group_review",
    "full_test",
    "merging",
    "releasing",
    "done",
    "waiting_for_person",
  ]) {
    write(db, (c) => c.query("UPDATE request_groups SET state=?1 WHERE code=?2").run(state, code));
    const before = requestGroups(db);
    expect(message(() => mergeGroups(db, "g2", "g1", "A"))).toContain(state);
    expect(requestGroups(db)).toEqual(before);
  }
});

test("merge refuses the same group and an oversized total without changes", () => {
  const db = mergeStand();
  setProjectSetting(db, "group_max_issues", 3, "A");
  const before = requestGroups(db);
  expect(message(() => mergeGroups(db, "g1", "G1", "A"))).toContain("itself");
  expect(message(() => mergeGroups(db, "g2", "g1", "A"))).toContain(
    "Group g1 would hold 4 Requests: the project allows at most 3 per group (group_max_issues).",
  );
  expect(requestGroups(db)).toEqual(before);
  for (const g of before) expect(groupJournal(db, g.id)).toEqual([]);
});

test("a decision makes groups with their Requests in order, the reasons and the state", () => {
  const db = stand();
  const made = createGroups(
    db,
    null,
    [
      { requests: ["r2", "R1"], reason: "Both touch the login page." },
      { requests: ["r3"], reason: "Unrelated: goes alone." },
    ],
    "A",
  );
  expect(made.map((g) => [g.code, g.state, g.reason])).toEqual([
    ["g1", "approved", "Both touch the login page."],
    ["g2", "approved", "Unrelated: goes alone."],
  ]);
  expect(made[0]?.decision_id).toBe(made[1]?.decision_id ?? "");
  expect(codes(db, "g1")).toEqual(["r2", "r1"]);
  expect(requestGroups(db).map((g) => g.code)).toEqual(["g1", "g2"]);
  expect(requestGroup(db, "G1")?.id).toBe(made[0]?.id ?? "");
  expect(groupOfRequest(db, "r3")?.code).toBe("g2");
  expect(groupOfRequest(db, "r4")).toBeNull();
  expect(requestGroup(db, "g1")?.requests[0]).toMatchObject({
    code: "r2",
    reason: "Both touch the login page.",
    position: 1,
  });
});

test("a Request is in at most one group: the whole decision is refused otherwise", () => {
  const db = stand();
  createGroups(db, null, [{ requests: ["r1"], reason: "one" }], "A");
  expect(
    message(() => createGroups(db, null, [{ requests: ["r1"], reason: "again" }], "A")),
  ).toContain("already in group g1");
  // Nothing of the refused decision is kept, not even its valid group.
  const bad = () =>
    createGroups(
      db,
      null,
      [
        { requests: ["r2"], reason: "fine" },
        { requests: ["r1"], reason: "taken" },
      ],
      "A",
    );
  expect(kind(bad)).toBe("work_rule");
  expect(requestGroups(db)).toHaveLength(1);
  expect(
    message(() => createGroups(db, null, [{ requests: ["r2", "r2"], reason: "x" }], "A")),
  ).toContain("twice");
  expect(
    message(() => createGroups(db, null, [{ requests: ["nope"], reason: "x" }], "A")),
  ).toContain("no Request nope");
  expect(
    message(() => createGroups(db, "nobatch", [{ requests: ["r2"], reason: "x" }], "A")),
  ).toContain("no batch");
});

test("a group larger than the effective maximum is refused, by creation and by a move", () => {
  const db = stand();
  setProjectSetting(db, "group_max_issues", 3, "A");
  const four = ["r1", "r2", "r3", "r4"];
  expect(message(() => createGroups(db, null, [{ requests: four, reason: "big" }], "A"))).toContain(
    "at most 3",
  );
  expect(requestGroups(db)).toEqual([]);
  createGroups(
    db,
    null,
    [
      { requests: ["r1", "r2", "r3"], reason: "full" },
      { requests: ["r4"], reason: "alone" },
    ],
    "A",
  );
  expect(message(() => moveToGroup(db, "r4", "g1", null, null, "A"))).toContain("at most 3");
  expect(codes(db, "g1")).toEqual(["r1", "r2", "r3"]);
  expect(codes(db, "g2")).toEqual(["r4"]);
  // A larger maximum lets the same move through.
  setProjectSetting(db, "group_max_issues", 4, "A");
  expect(moveToGroup(db, "r4", "g1", null, null, "A").requests).toHaveLength(4);
});

test("with approval required a group is proposed and starts only when a person approves it", () => {
  const db = stand();
  setProjectSetting(db, "groups_need_approval", true, "A");
  const [g] = createGroups(db, null, [{ requests: ["r1", "r2"], reason: "pair" }], "D");
  expect(g?.state).toBe("proposed");
  expect(g?.approved_by).toBeNull();
  expect(kind(() => approveGroup(db, "g1", null, "M"))).toBe("forbidden");
  expect(kind(() => approveGroup(db, "g1", null, "G"))).toBe("forbidden");
  expect(requestGroup(db, "g1")?.state).toBe("proposed");
  expect(kind(() => approveGroup(db, "g1", 99, "A"))).toBe("stale");
  const rev = g?.rev ?? 0;
  const done = approveGroup(db, "g1", rev, "D");
  expect(done).toMatchObject({ state: "approved", approved_by: "D", rev: rev + 1 });
  expect(message(() => approveGroup(db, "g1", null, "A"))).toContain("not waiting for approval");
  expect(message(() => approveGroup(db, "g9", null, "A"))).toContain("no group g9");
});

test("without approval required a group is approved on creation", () => {
  const db = stand();
  const [g] = createGroups(db, null, [{ requests: ["r1"], reason: "one" }], "A");
  expect(g?.state).toBe("approved");
  expect(message(() => approveGroup(db, "g1", null, "A"))).toContain("not waiting for approval");
});

test("a Request moves between groups not in work; an emptied group is removed", () => {
  const db = stand();
  createGroups(
    db,
    null,
    [
      { requests: ["r1", "r2"], reason: "pair" },
      { requests: ["r3"], reason: "alone" },
    ],
    "A",
  );
  const g1 = requestGroup(db, "g1");
  const moved = moveToGroup(db, "r2", "g2", "It fits better.", null, "D");
  expect(moved.requests.map((r) => [r.code, r.reason])).toEqual([
    ["r3", "alone"],
    ["r2", "It fits better."],
  ]);
  expect(codes(db, "g1")).toEqual(["r1"]);
  expect(requestGroup(db, "g1")?.rev).toBe((g1?.rev ?? 0) + 1);
  // Moving the last Request of a group removes the group.
  moveToGroup(db, "r1", "g2", null, null, "A");
  expect(requestGroup(db, "g1")).toBeNull();
  expect(codes(db, "g2")).toEqual(["r3", "r2", "r1"]);
  expect(groupOfRequest(db, "r1")?.code).toBe("g2");
  expect(message(() => moveToGroup(db, "r1", "g2", null, null, "A"))).toContain(
    "already in group g2",
  );
  expect(kind(() => moveToGroup(db, "r1", "g2", null, 99, "A"))).toBe("stale");
  // A Request in no group joins one.
  expect(moveToGroup(db, "r5", "g2", null, null, "A").requests.map((r) => r.code)).toContain("r5");
});

test("a Request is taken out into a group of its own; one that is alone cannot be", () => {
  const db = stand();
  createGroups(db, null, [{ requests: ["r1", "r2", "r3"], reason: "trio" }], "A");
  const out = takeOutOfGroup(db, "r2", "Needs its own release.", null, "A");
  expect(out).toMatchObject({ code: "g2", state: "approved", reason: "Needs its own release." });
  expect(out.requests.map((r) => r.code)).toEqual(["r2"]);
  expect(codes(db, "g1")).toEqual(["r1", "r3"]);
  expect(message(() => takeOutOfGroup(db, "r2", null, null, "A"))).toContain("alone");
  expect(message(() => takeOutOfGroup(db, "r6", null, null, "A"))).toContain("in no group");
  expect(takeOutOfGroup(db, "r3", null, null, "A").reason).toContain("Taken out of g1");
  // With approval required the new group is proposed.
  setProjectSetting(db, "groups_need_approval", true, "A");
  createGroups(db, null, [{ requests: ["r4", "r5"], reason: "pair" }], "A");
  expect(takeOutOfGroup(db, "r5", null, null, "A").state).toBe("proposed");
});

test("a group in work takes no Request and gives none up", () => {
  const db = stand();
  createGroups(
    db,
    null,
    [
      { requests: ["r1", "r2"], reason: "pair" },
      { requests: ["r3"], reason: "alone" },
    ],
    "A",
  );
  for (const state of [
    "working",
    "group_review",
    "full_test",
    "merging",
    "releasing",
    "done",
    "waiting_for_person",
  ]) {
    write(db, (c) => c.run("UPDATE request_groups SET state=?1 WHERE code='g1'", [state]));
    // Out of it, into it, and out of it into a group of its own.
    const out = message(() => moveToGroup(db, "r1", "g2", null, null, "A"));
    expect(out).toContain("Group g1 is in work");
    expect(message(() => takeOutOfGroup(db, "r1", null, null, "A"))).toContain(
      "Group g1 is in work",
    );
    if (state !== "working") {
      // A group in work takes no Request; only a `working` group does (tested below).
      expect(message(() => moveToGroup(db, "r3", "g1", null, null, "A"))).toContain(
        "takes no new Requests",
      );
      expect(message(() => moveToGroup(db, "r5", "g1", null, null, "A"))).toContain(
        "takes no new Requests",
      );
    }
    expect(codes(db, "g1")).toEqual(["r1", "r2"]);
    expect(codes(db, "g2")).toEqual(["r3"]);
  }
});

test("a group in working takes a moved Request, with the reason, while its own Requests stay", () => {
  const db = stand();
  createGroups(db, null, [{ requests: ["r1", "r2"], reason: "pair" }], "A");
  write(db, (c) => c.run("UPDATE request_groups SET state='working' WHERE code='g1'"));
  const g = moveToGroup(db, "r3", "g1", "Same page.", null, "A");
  expect(g.state).toBe("working");
  expect(g.requests.map((r) => [r.code, r.reason])).toEqual([
    ["r1", "pair"],
    ["r2", "pair"],
    ["r3", "Same page."],
  ]);
});

test("only a person who owns or administers the project changes groups", () => {
  const db = stand();
  createGroups(db, null, [{ requests: ["r1", "r2"], reason: "pair" }], "A");
  for (const who of ["M", "G", "nobody"]) {
    expect(kind(() => createGroups(db, null, [{ requests: ["r3"], reason: "x" }], who))).toBe(
      "forbidden",
    );
    expect(kind(() => moveToGroup(db, "r3", "g1", null, null, who))).toBe("forbidden");
    expect(kind(() => takeOutOfGroup(db, "r2", null, null, who))).toBe("forbidden");
  }
  expect(requestGroups(db)).toHaveLength(1);
  expect(codes(db, "g1")).toEqual(["r1", "r2"]);
  // A removed or paused admin is not one any more.
  write(db, (c) => c.run("UPDATE principals SET paused_at=5 WHERE id='D'"));
  expect(kind(() => moveToGroup(db, "r3", "g1", null, null, "D"))).toBe("forbidden");
});

test("Requests that are finished or wait for approval cannot be grouped", () => {
  const db = stand();
  write(db, (c) => {
    c.run("UPDATE work_requests SET state='done' WHERE id='R1'");
    c.run("UPDATE work_requests SET state='cancelled' WHERE id='R2'");
    c.run("UPDATE work_requests SET approval='pending' WHERE id='R3'");
  });
  for (const k of ["r1", "r2", "r3"]) {
    expect(kind(() => createGroups(db, null, [{ requests: [k], reason: "x" }], "A"))).toBe(
      "work_rule",
    );
  }
  createGroups(db, null, [{ requests: ["r4"], reason: "x" }], "A");
  for (const k of ["r1", "r2", "r3"]) {
    expect(kind(() => moveToGroup(db, k, "g1", null, null, "A"))).toBe("work_rule");
  }
});
