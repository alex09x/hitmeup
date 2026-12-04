/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The adopter's seat in the team's group: a missing seat on an existing group
// is made as member, admin, member and sponsor seats are kept, a group the
// adopt creates gives its creator admin, a reader seat is refused with the
// reason and the fix command.

import { expect, test } from "bun:test";
import type { ProjectDb } from "../src/project/index.ts";
import { provisionWorkerTeam } from "../src/project/worker-team.ts";
import { thrown } from "./support.ts";
import { input, recipes, sql, teamDb } from "./worker-team-support.ts";

/** An existing group `dev`, the owner's seat in it being `role` (none when null). */
function existingGroup(role: string | null): ProjectDb {
  const db = teamDb();
  sql(db, (c) => {
    c.query(
      "INSERT INTO groups(id,name,history,pins,created_by,created_at) VALUES ('G','dev','all','admins','owner',1)",
    ).run();
    if (role !== null) {
      c.query(
        "INSERT INTO group_members(group_id,principal_id,role,joined_at,joined_seq) VALUES ('G','owner',?1,1,0)",
      ).run(role);
    }
  });
  return db;
}

const seats = (db: ProjectDb) =>
  sql(db, (c) =>
    c
      .query<{ role: string }, []>(
        "SELECT role FROM group_members WHERE group_id=(SELECT id FROM groups WHERE name='dev') AND principal_id='owner' AND left_at IS NULL",
      )
      .all()
      .map((r) => r.role),
  );

test("adopt on an existing group seats an owner with no seat as member", () => {
  const db = existingGroup(null);
  provisionWorkerTeam(db, input(recipes()), 10);
  expect(seats(db)).toEqual(["member"]);
});

test("adopt keeps an existing admin, member or sponsor seat", () => {
  for (const role of ["admin", "member", "sponsor"]) {
    const db = existingGroup(role);
    expect(() => provisionWorkerTeam(db, input(recipes()), 10)).not.toThrow();
    expect(seats(db)).toEqual([role]);
  }
});

test("a group the adopt creates gives its creator admin", () => {
  const db = teamDb();
  provisionWorkerTeam(db, input(recipes()), 10);
  expect(seats(db)).toEqual(["admin"]);
});

test("a reader seat is refused with the owner, the group and the fix command", () => {
  const db = existingGroup("reader");
  const e = thrown(() => provisionWorkerTeam(db, input(recipes()), 10));
  expect(e.detail.kind).toBe("work_rule");
  const message = (e.detail as { message: string }).message;
  expect(message).toContain("owner");
  expect(message).toContain("group dev");
  expect(message).toContain("hmu group add dev owner --role member");
  expect(seats(db)).toEqual(["reader"]);
});
