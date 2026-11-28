/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Remote seats in a shared group (hitmeup-store tests/seats.rs): only with
// the owner's delegation for that link and group; seat lists apply by a
// higher epoch only (an old list never undoes a removal); limits and owner
// approval hold. The revoked-link part of test 3 comes with link revocation
// (it needs work_delegate).

import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { createGroup, type Group } from "../src/project/groups.ts";
import { createProject, type ProjectDb } from "../src/project/index.ts";
import { insertLink } from "../src/project/links.ts";
import {
  insertPrincipal,
  isLocal,
  listPrincipals,
  type Principal,
  principalByRemote,
} from "../src/project/principals.ts";
import { remoteAudience, seated, seatedAt, waitingSeats } from "../src/project/seat-reads.ts";
import { applySeatList, approveSeat, delegateSeats, type SeatEntry } from "../src/project/seats.ts";
import { tempDir, thrown } from "./support.ts";

const PEER = "01JPEER0000000000000000000";

const human = (id: string, role: string): Principal => ({
  id,
  name: id.toLowerCase(),
  kind: "human",
  account_id: `acc-${id}`,
  role,
  audit: false,
  about: null,
  created_at: 1,
  paused_at: null,
  removed_at: null,
  roles: [],
});

const group = (id: string, name: string): Group => ({
  id,
  name,
  history: "all",
  pins: "members",
  created_by: "OWN",
  created_at: 10,
  archived_at: null,
});

/** An owner, a member, #ops shared over link L1 and #dev not shared. */
function setup(): ProjectDb {
  const db = createProject(join(tempDir(), "projects/P1/project.db"), "P1");
  insertPrincipal(db, human("OWN", "owner"));
  insertPrincipal(db, human("MEM", "member"));
  createGroup(db, group("G1", "ops"), [["OWN", "admin"]]);
  createGroup(db, group("G2", "dev"), [["OWN", "admin"]]);
  insertLink(db, {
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
    created_at: 20,
    revoked_at: null,
    peer_link_id: "01JB1NK0000000000000000000",
    alias: "home",
  });
  return db;
}

const list = (ids: string[]): SeatEntry[] =>
  ids.map((s) => ({ remote_id: s, name: s.toLowerCase(), roles: [] }));
const rid = (db: ProjectDb, remote: string) => principalByRemote(db, PEER, remote)?.id ?? "";

describe("remote seats", () => {
  test("seats need a delegation from an owner admin for a shared group", () => {
    const db = setup();
    expect(thrown(() => applySeatList(db, "L1", "G1", 1, "d1", list(["B1"]), 30)).kind).toBe(
      "forbidden",
    );
    expect(thrown(() => delegateSeats(db, "MEM", "L1", "G1", 5, "delegated", 30)).kind).toBe(
      "forbidden",
    );
    expect(thrown(() => delegateSeats(db, "OWN", "L1", "G2", 5, "delegated", 30)).kind).toBe(
      "not_found",
    );
    delegateSeats(db, "OWN", "L1", "G1", 2, "delegated", 30);
    expect(applySeatList(db, "L1", "G1", 1, "d1", list(["B1", "B2"]), 31)).toBe("applied");
    expect([seated(db, "L1", "G1", "B1"), seated(db, "L1", "G1", "B2")]).toEqual([true, true]);
    expect(seated(db, "L1", "G2", "B1")).toBe(false);
    expect(listPrincipals(db).every(isLocal)).toBe(true);
    expect(() => applySeatList(db, "L1", "G1", 2, "d2", list(["B1", "B2", "B3"]), 32)).toThrow(
      "more seats than delegated",
    );
    expect(seated(db, "L1", "G1", "B3")).toBe(false);
    // In principal id order (ULIDs), so compared as a set here.
    expect(
      remoteAudience(db, "G1")
        .map((m) => `${m.alias}/${m.name}`)
        .sort(),
    ).toEqual(["home/b1", "home/b2"]);
  });

  test("an old list never undoes a removal", () => {
    const db = setup();
    delegateSeats(db, "OWN", "L1", "G1", 5, "delegated", 30);
    applySeatList(db, "L1", "G1", 1, "d1", list(["B1", "B2"]), 31);
    applySeatList(db, "L1", "G1", 2, "d2", list(["B2"]), 32);
    expect(seated(db, "L1", "G1", "B1")).toBe(false);
    expect(() => applySeatList(db, "L1", "G1", 1, "d1", list(["B1", "B2"]), 33)).toThrow();
    expect(seated(db, "L1", "G1", "B1")).toBe(false);
    expect(applySeatList(db, "L1", "G1", 2, "d2", list(["B2"]), 34)).toBe("unchanged");
    expect(() => applySeatList(db, "L1", "G1", 2, "dX", list(["B1", "B2"]), 35)).toThrow();
    expect(seated(db, "L1", "G1", "B1")).toBe(false);
    applySeatList(db, "L1", "G1", 3, "d3", list(["B1"]), 36);
    expect([seated(db, "L1", "G1", "B1"), seated(db, "L1", "G1", "B2")]).toEqual([true, false]);
  });

  test("owner approval holds seats back", () => {
    const db = setup();
    delegateSeats(db, "OWN", "L1", "G1", 5, "owner", 30);
    applySeatList(db, "L1", "G1", 1, "d1", list(["B1"]), 31);
    expect(seated(db, "L1", "G1", "B1")).toBe(false);
    const id = rid(db, "B1");
    expect(id).not.toBe("");
    expect(thrown(() => approveSeat(db, "MEM", "L1", "G1", id, [1, 1])).kind).toBe("forbidden");
    approveSeat(db, "OWN", "L1", "G1", id, [1, 1]);
    expect(seated(db, "L1", "G1", "B1")).toBe(true);
  });

  test("a tighter limit removes the seats over it", () => {
    const db = setup();
    delegateSeats(db, "OWN", "L1", "G1", 2, "delegated", 30);
    applySeatList(db, "L1", "G1", 1, "d1", list(["B1", "B2"]), 31);
    delegateSeats(db, "OWN", "L1", "G1", 0, "delegated", 32);
    expect([seated(db, "L1", "G1", "B1"), seated(db, "L1", "G1", "B2")]).toEqual([false, false]);
    // The same list again is only a retry: it seats nobody back.
    expect(applySeatList(db, "L1", "G1", 1, "d1", list(["B1", "B2"]), 33)).toBe("unchanged");
    expect(seated(db, "L1", "G1", "B1")).toBe(false);
    delegateSeats(db, "OWN", "L1", "G1", 2, "delegated", 34);
    applySeatList(db, "L1", "G1", 2, "d2", list(["B1", "B2"]), 35);
    delegateSeats(db, "OWN", "L1", "G1", 1, "delegated", 36);
    expect(seated(db, "L1", "G1", "B1")).toBe(false);
    applySeatList(db, "L1", "G1", 3, "d3", list(["B2"]), 37);
    expect(seated(db, "L1", "G1", "B2")).toBe(true);
  });

  test("approvals and posts are bound to their grant", () => {
    const db = setup();
    delegateSeats(db, "OWN", "L1", "G1", 5, "owner", 30);
    applySeatList(db, "L1", "G1", 1, "d1", list(["B1"]), 31);
    const id = rid(db, "B1");
    approveSeat(db, "OWN", "L1", "G1", id, [1, 1]);
    expect(seatedAt(db, "L1", "G1", "B1", 1)).toBe(true);
    applySeatList(db, "L1", "G1", 2, "d2", list([]), 32);
    applySeatList(db, "L1", "G1", 3, "d3", list(["B1"]), 33);
    // The same principal, granted again (3), waits for a NEW approval.
    expect(thrown(() => approveSeat(db, "OWN", "L1", "G1", id, [1, 1])).kind).toBe("not_found");
    expect(seated(db, "L1", "G1", "B1")).toBe(false);
    approveSeat(db, "OWN", "L1", "G1", id, [3, 1]);
    expect(seatedAt(db, "L1", "G1", "B1", 1)).toBe(false);
    expect(seatedAt(db, "L1", "G1", "B1", 3)).toBe(true);
  });

  test("an approval reset fences older approvals", () => {
    const db = setup();
    delegateSeats(db, "OWN", "L1", "G1", 5, "owner", 30);
    applySeatList(db, "L1", "G1", 1, "d1", list(["B1"]), 31);
    const id = rid(db, "B1");
    approveSeat(db, "OWN", "L1", "G1", id, [1, 1]);
    // The same mode again: approvals stay.
    delegateSeats(db, "OWN", "L1", "G1", 5, "owner", 32);
    expect(seated(db, "L1", "G1", "B1")).toBe(true);
    // To delegated and back to owner: a reset, generation 2.
    delegateSeats(db, "OWN", "L1", "G1", 5, "delegated", 33);
    delegateSeats(db, "OWN", "L1", "G1", 5, "owner", 34);
    expect(seated(db, "L1", "G1", "B1")).toBe(false);
    expect(thrown(() => approveSeat(db, "OWN", "L1", "G1", id, [1, 1])).kind).toBe("not_found");
    expect(
      waitingSeats(db, "L1", "G1").map((w) => [w.principal_id, w.grant_epoch, w.approval_gen]),
    ).toEqual([[id, 1, 2]]);
    approveSeat(db, "OWN", "L1", "G1", id, [1, 2]);
    expect(seated(db, "L1", "G1", "B1")).toBe(true);
  });
});
