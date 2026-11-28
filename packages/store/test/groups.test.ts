/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Groups and seats (hitmeup-store project/groups.rs), the seat rules of
// tests/foreign_principals.rs, and a shared group's directory log
// (tests/directory_log.rs; its send test comes with messages).

import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { directoryRev } from "../src/project/group-directory.ts";
import { fedOutboxPending, groupEvents, sharedGroup } from "../src/project/group-log.ts";
import {
  addGroupMemberIfAbsent,
  createGroup,
  type Group,
  group,
  groupByName,
  groupMembers,
  listGroups,
  putGroupMember,
  removeGroupMember,
  webChatGrants,
  workWebSeats,
} from "../src/project/groups.ts";
import { createProject, type ProjectDb } from "../src/project/index.ts";
import { insertLink, type Link } from "../src/project/links.ts";
import {
  insertForeignPrincipal,
  insertPrincipal,
  type Principal,
  updateMember,
} from "../src/project/principals.ts";
import { tempDir, thrown } from "./support.ts";

const PEER = "01JPEER0000000000000000000";

function person(id: string, role: string, kind = "human"): Principal {
  return {
    id,
    name: id.toLowerCase(),
    kind,
    account_id: kind === "human" ? `acc-${id}` : null,
    role: kind === "human" || kind === "agent" ? role : null,
    audit: false,
    about: null,
    created_at: 1,
    paused_at: null,
    removed_at: null,
    roles: [],
  };
}

const ops: Group = {
  id: "G1",
  name: "ops",
  history: "all",
  pins: "members",
  created_by: "OWN",
  created_at: 1,
  archived_at: null,
};

const link = (over: Partial<Link> = {}): Link => ({
  id: "L1",
  peer_project_id: PEER,
  peer_name: "home",
  peer_url: "https://home.example",
  peer_keys: "[]",
  share_out: '[{"id":"G1","name":"ops"}]',
  share_in: "[]",
  allow_dm: false,
  state: "active",
  created_by: "OWN",
  created_at: 2,
  revoked_at: null,
  peer_link_id: "01JB1NK0000000000000000000",
  alias: "home",
  ...over,
});

function setup(shared = false): ProjectDb {
  const db = createProject(join(tempDir(), "projects/P1/project.db"), "P1");
  insertPrincipal(db, person("OWN", "owner"));
  insertPrincipal(db, person("BOB", "member"));
  createGroup(db, ops, [["OWN", "admin"]]);
  if (shared) insertLink(db, link());
  return db;
}

describe("links", () => {
  test("one active link per peer; an alias is taken once", () => {
    const db = setup(true);
    expect(thrown(() => insertLink(db, link({ id: "L2" }))).kind).toBe("already_linked");
    const other = "01JPEERB000000000000000000";
    expect(thrown(() => insertLink(db, link({ id: "L3", peer_project_id: other }))).kind).toBe(
      "name_taken",
    );
    expect(thrown(() => insertLink(db, link({ id: "L4", alias: "" }))).kind).toBe("invalid");
    insertLink(db, link({ id: "L5", peer_project_id: other, alias: "away", share_out: "[]" }));
  });
});

/** The names and roles in each directory entry of G1's log, in order. */
function directories(db: ProjectDb): string[][] {
  return groupEvents(db, "G1", 0, 100)
    .filter((e) => e.kind === "directory.changed")
    .map((e) =>
      (JSON.parse(e.body ?? "{}").members as { name: string; roles: string[] }[]).map(
        (m) => `${m.name}${JSON.stringify(m.roles)}`,
      ),
    );
}

describe("groups and seats", () => {
  test("a name is unique in any case; found by id or by name", () => {
    const db = setup();
    expect(thrown(() => createGroup(db, { ...ops, id: "G2", name: "OPS" }, [])).kind).toBe(
      "name_taken",
    );
    expect(groupByName(db, "OPS")?.id).toBe("G1");
    expect(group(db, "ops")?.id).toBe("G1");
    expect(listGroups(db).map((g) => g.name)).toEqual(["ops"]);
    expect(groupMembers(db, "G1").map((m) => [m.principal_id, m.role])).toEqual([["OWN", "admin"]]);
  });

  test("seats: added once, changed, ended; foreign principals never seated", () => {
    const db = setup();
    insertForeignPrincipal(db, { ...person("REM", "", "remote"), role: null }, [PEER, "B7"]);
    insertForeignPrincipal(db, { ...person("PEER", "", "a2a"), role: null }, null);
    for (const id of ["REM", "PEER"]) {
      expect(thrown(() => putGroupMember(db, "G1", id, "member", "OWN", 20)).kind).toBe(
        "not_found",
      );
    }
    expect(addGroupMemberIfAbsent(db, "G1", "BOB", "reader", "OWN", 10)).toBe(true);
    expect(addGroupMemberIfAbsent(db, "G1", "BOB", "admin", "OWN", 11)).toBe(false);
    // The existing seat keeps its role (tests/group_seats.rs).
    expect(groupMembers(db, "G1").find((m) => m.principal_id === "BOB")?.role).toBe("reader");
    putGroupMember(db, "G1", "BOB", "member", "OWN", 12);
    expect(groupMembers(db, "G1").find((m) => m.principal_id === "BOB")?.role).toBe("member");
    expect(webChatGrants(db, "BOB", false)).toEqual([["G1", "ops", "all", "members", "member", 0]]);
    expect(workWebSeats(db, "BOB")).toEqual([["G1", "member", 0, "all"]]);
    removeGroupMember(db, "G1", "BOB", "OWN", 13);
    expect(thrown(() => removeGroupMember(db, "G1", "BOB", "OWN", 14)).kind).toBe("not_found");
    expect(webChatGrants(db, "BOB", false)).toEqual([]);
    expect(webChatGrants(db, "BOB", true)).toEqual([["G1", "ops", "all", "members", null, null]]);
  });
});

describe("a shared group's directory", () => {
  test("every change logs its directory in its own transaction", () => {
    const db = setup(true);
    expect(sharedGroup(db, "G1")?.epoch).toBe(1);
    putGroupMember(db, "G1", "BOB", "member", "OWN", 10);
    // Leave and come back before anyone reads a page: two entries.
    removeGroupMember(db, "G1", "BOB", "OWN", 11);
    putGroupMember(db, "G1", "BOB", "member", "OWN", 12);
    updateMember(db, "OWN", "BOB", null, ["developer"], 13);
    expect(directories(db)).toEqual([
      ["bob[]", "own[]"],
      ["own[]"],
      ["bob[]", "own[]"],
      ['bob["developer"]', "own[]"],
    ]);
    // Each is queued for the link.
    expect(fedOutboxPending(db, 100)).toHaveLength(4);
    // Nothing changed: no entry.
    putGroupMember(db, "G1", "BOB", "member", "OWN", 14);
    expect(directories(db)).toHaveLength(4);
  });

  test("its revision is monotonic; a group not shared has none", () => {
    const db = setup(true);
    const before = directoryRev(db, "G1", 10);
    putGroupMember(db, "G1", "BOB", "member", "OWN", 11);
    removeGroupMember(db, "G1", "BOB", "OWN", 12);
    const after = directoryRev(db, "G1", 13);
    expect(after).not.toBe(before);
    expect(Number(after?.split(":")[0])).toBeGreaterThan(Number(before?.split(":")[0]));
    expect(directoryRev(setup(false), "G1", 1)).toBeNull();
  });
});
