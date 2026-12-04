/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The reason an agent may not act in a group through its owner's seat.

import { expect, test } from "bun:test";
import { ownerSeatText } from "@hitmeup/proto";
import { ownerSeatReason } from "../src/project/owner-seat.ts";
import { agent, sql, teamDb } from "./worker-team-support.ts";

function setup() {
  const db = teamDb();
  sql(db, (c) =>
    c
      .query("INSERT INTO groups(id,name,created_by,created_at) VALUES ('g1','ops','owner',1)")
      .run(),
  );
  const reason = (id: string) => sql(db, (c) => ownerSeatReason(c, id, "g1"));
  const seat = (role: string) =>
    sql(db, (c) =>
      c
        .query(
          "INSERT INTO group_members(group_id,principal_id,role,joined_at) VALUES ('g1','owner',?1,1)",
        )
        .run(role),
    );
  return { db, reason, seat };
}

test("an owner with no seat in the group: give_seat", () => {
  const { db, reason } = setup();
  const bot = agent(db, "bot", "account");
  const r = reason(bot);
  expect(r).toEqual({
    agent_id: bot,
    agent_name: "bot",
    owner_id: "owner",
    owner_name: "owner",
    group_id: "g1",
    group_name: "ops",
    role: "none",
    needed_role: "member",
    fix: "give_seat",
    command: "hmu group give-seat ops bot",
  });
  const text = ownerSeatText(r as NonNullable<typeof r>);
  for (const part of ["bot", "owner", "ops", "hmu group give-seat ops bot"])
    expect(text).toContain(part);
});

test("a reader seat: raise_role with the current role; no project member: add_to_project", () => {
  const { db, reason, seat } = setup();
  const bot = agent(db, "bot", "account");
  seat("reader");
  expect(reason(bot)).toMatchObject({ role: "reader", fix: "raise_role", owner_name: "owner" });
  const stray = agent(db, "stray", "nobody");
  expect(reason(stray)).toMatchObject({
    owner_id: null,
    owner_name: null,
    role: "none",
    fix: "add_to_project",
  });
});

test("an admin, member or sponsor seat gives no reason", () => {
  for (const role of ["admin", "member", "sponsor"]) {
    const { db, reason, seat } = setup();
    const bot = agent(db, "bot", "account");
    seat(role);
    expect(reason(bot)).toBeNull();
  }
});
