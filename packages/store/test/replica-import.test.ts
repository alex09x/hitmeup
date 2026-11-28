/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Importing an owner's log obeys this project's rules (hitmeup-store
// tests/replica_import.rs): woken inboxes keep their limits; an edit or
// deletion body must be of its entry's kind; an agent counts on its owner's
// seat (a sponsor's too), a service as well; an older inviter-side link gets
// its maker seated; a peer's group id must be a canonical id.

import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { createAgent } from "../src/project/agents.ts";
import { delivery, markDelivery } from "../src/project/deliveries.ts";
import {
  groupByName,
  groupMembers,
  putGroupMember,
  removeGroupMember,
} from "../src/project/groups.ts";
import { promoteHeldWakes } from "../src/project/held-wakes.ts";
import { closeProject, createProject, openProject, type ProjectDb } from "../src/project/index.ts";
import { activeLink, insertLink } from "../src/project/links.ts";
import { message } from "../src/project/message-reads.ts";
import { insertPrincipal } from "../src/project/principals.ts";
import { replicaGroups, replicaOf } from "../src/project/replica.ts";
import { applyPage, applyPageLimited, type Incoming } from "../src/project/replica-apply.ts";
import { replicaSeatList } from "../src/project/replica-seats.ts";
import {
  created,
  deleted,
  full,
  G,
  link,
  ME,
  messageOf,
  OWNER,
  ops,
  person,
} from "./replica-support.ts";
import { tempDir } from "./support.ts";

function setup(): { db: ProjectDb; path: string; local: string } {
  const path = join(tempDir(), "projects/ME/project.db");
  const db = createProject(path, ME);
  insertPrincipal(db, person("ALEX"));
  insertLink(db, link(ops(), "ALEX"));
  return { db, path, local: groupByName(db, "acme-ops")?.id ?? "" };
}

const mark = (db: ProjectDb, local: string) => replicaOf(db, local)?.watermark;

describe("replica import", () => {
  test("a wake that doesn't fit is held, and the log keeps going", () => {
    const { db, local } = setup();
    const limits = { inbox_wake: 1, urgent_reserve: 0 };
    const apply = (page: Incoming[]) => applyPageLimited(db, "L1", G, 1, page, 30, limits);
    const att = (m: string) => delivery(db, m, "ALEX")?.attention;
    expect(apply([created(1, "M1", [["ALEX", "wake"]])])).toBe(1);
    // Full: M2's wake is held, M3 queues behind it, and the owner's deletion
    // of M1 still applies.
    expect(
      apply([
        created(2, "M2", [["ALEX", "wake"]]),
        created(3, "M3", [["ALEX", "wake"]]),
        deleted(4, "M1"),
      ]),
    ).toBe(3);
    expect(mark(db, local)).toBe(4);
    expect([att("M2"), att("M3")]).toEqual(["passive", "passive"]);
    const m1 = message(db, "M1");
    expect(m1?.deleted_at !== null && m1?.body === null).toBe(true);
    // M1's deletion freed the slot: M2's wake comes, M3 waits, in order.
    expect(promoteHeldWakes(db, limits, 40)).toBe(1);
    const d2 = delivery(db, "M2", "ALEX");
    expect([d2?.attention, d2?.reason]).toEqual(["wake", "mentioned"]);
    expect(att("M3")).toBe("passive");
    expect(promoteHeldWakes(db, limits, 41)).toBe(0);
    markDelivery(db, "M2", "ALEX", "acked", null, 42);
    expect(promoteHeldWakes(db, limits, 43)).toBe(1);
    expect(att("M3")).toBe("wake");
  });

  test("an edit or deletion body must be of its kind", () => {
    const { db, local } = setup();
    applyPage(db, "L1", G, 1, [created(1, "M1")], 30);
    const asDelete = {
      kind: "message.deleted",
      message_id: "M1",
      revision: 1,
      body: "x",
      edited_at: 20,
    };
    const asEdit = { kind: "message.edited", message_id: "M1", reason: "deleted" };
    for (const bad of [
      full(2, "message.edited", "M1", asDelete),
      full(2, "message.deleted", "M1", asEdit),
    ]) {
      expect(() => applyPage(db, "L1", G, 1, [bad], 31)).toThrow();
      expect(mark(db, local)).toBe(1);
      const m = message(db, "M1");
      expect([m?.body, m?.deleted_at]).toEqual(["M1", null]);
    }
  });

  test("agents and services count on their owner's seat, a sponsor's too", () => {
    const { db, local } = setup();
    for (const p of ["SPO", "BOB"]) insertPrincipal(db, person(p));
    putGroupMember(db, local, "SPO", "sponsor", "ALEX", 6);
    putGroupMember(db, local, "BOB", "member", "ALEX", 6);
    const mk = (id: string, kind: string, owner: string) => {
      createAgent(db, { ...person(id, kind), account_id: null }, `acc-${owner}`, owner, 7);
      putGroupMember(db, local, id, "member", owner, 8);
    };
    mk("AGS", "agent", "SPO");
    mk("SVC", "service", "BOB");
    removeGroupMember(db, local, "BOB", "ALEX", 9);
    const t = [
      ["SPO", "wake"],
      ["AGS", "wake"],
      ["SVC", "wake"],
    ] as const;
    applyPage(db, "L1", G, 1, [created(1, "M1", t)], 30);
    const att = (p: string) => delivery(db, "M1", p)?.attention ?? null;
    expect([att("SPO"), att("AGS"), att("SVC")]).toEqual([null, "wake", null]);
    // The same in the seat list for the owner.
    expect(replicaSeatList(db, local).map((s) => s.remote_id)).toEqual(["AGS", "ALEX"]);
  });

  test("an older inviter link gets its maker seated on open, once", () => {
    const path = join(tempDir(), "projects/ME/project.db");
    const first = createProject(path, ME);
    insertPrincipal(first, person("ALEX"));
    insertPrincipal(first, person("GONE"));
    // As older inviter sides stored it: no maker; its replica unseated.
    insertLink(first, link(ops(), null));
    const local = groupByName(first, "acme-ops")?.id ?? "";
    expect(groupMembers(first, local)).toEqual([]);
    const c = new Database(path);
    c.run(`INSERT INTO link_invites(token_hash, share_out, allow_dm, created_by, created_at, expires_at, used_at, link_id)
             VALUES ('h1', '[]', 0, 'ALEX', 1, 100, 2, 'L1')`);
    c.close();
    closeProject(first);
    const db = openProject(path, ME);
    expect(groupMembers(db, local).map((m) => m.principal_id)).toEqual(["ALEX"]);
    expect(activeLink(db, OWNER)?.created_by).toBe("ALEX");
    // Once: leaving isn't undone by the next open.
    removeGroupMember(db, local, "ALEX", "ALEX", 50);
    closeProject(db);
    const again = openProject(path, ME);
    expect(groupMembers(again, local)).toEqual([]);
    closeProject(again);
  });

  test("a removed issuer is never seated", () => {
    const path = join(tempDir(), "projects/ME/project.db");
    const first = createProject(path, ME);
    insertPrincipal(first, { ...person("GONE"), removed_at: 3 });
    insertLink(first, link(ops(), null));
    const c = new Database(path);
    c.run(`INSERT INTO link_invites(token_hash, share_out, allow_dm, created_by, created_at, expires_at, used_at, link_id)
             VALUES ('h1', '[]', 0, 'GONE', 1, 100, 2, 'L1')`);
    c.close();
    closeProject(first);
    const db = openProject(path, ME);
    expect(groupMembers(db, groupByName(db, "acme-ops")?.id ?? "")).toEqual([]);
    closeProject(db);
  });

  test("a peer's group id must be canonical", () => {
    const path = join(tempDir(), "projects/ME/project.db");
    const db = createProject(path, ME);
    insertPrincipal(db, person("ALEX"));
    const bad =
      '[{"id":"../../x?y=1","name":"evil"},{"id":"01jgr0vp000000000000000000","name":"lower"}]';
    insertLink(db, link(bad, "ALEX"));
    expect(replicaGroups(db)).toEqual([]);
    // A legacy row with a malformed id is never followed.
    const c = new Database(path);
    c.run(`INSERT INTO groups(id, name, created_by, created_at) VALUES ('LG', 'legacy', 'ALEX', 1);
           INSERT INTO replica_groups(owner_project_id, group_id, link_id, local_group_id) VALUES ('${OWNER}', '../x', 'L1', 'LG');`);
    c.close();
    expect(replicaGroups(db)).toEqual([]);
  });
});

describe("replica import, malformed bodies", () => {
  test("a creation without its time refuses the whole page", () => {
    const { db, local } = setup();
    const body = {
      kind: "message.created",
      message: { ...messageOf("M1", [OWNER, "S1"], "x"), created_at: null },
      mentions: [],
      files: [],
      targets: [],
    };
    expect(() => applyPage(db, "L1", G, 1, [full(1, "message.created", "M1", body)], 30)).toThrow();
    expect(mark(db, local)).toBe(0);
    expect(message(db, "M1")).toBeNull();
  });
});
