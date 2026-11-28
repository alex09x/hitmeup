/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The replica's seat publisher (hitmeup-store tests/seat_publisher.rs): a
// list is kept from before it is sent until the owner acknowledges exactly
// it (a lost answer and a restart send the same bytes again, never other
// content under its epoch); its state belongs to one link instance; the
// list names only effective members. And on the owner's side only people
// delegate seats.

import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { open } from "../src/conn.ts";
import * as migrate from "../src/migrate.ts";
import { createAgent } from "../src/project/agents.ts";
import {
  createGroup,
  groupByName,
  putGroupMember,
  removeGroupMember,
} from "../src/project/groups.ts";
import { closeProject, createProject, openProject } from "../src/project/index.ts";
import { insertLink, revokeLink } from "../src/project/links.ts";
import { insertPrincipal } from "../src/project/principals.ts";
import {
  ackSeatList,
  beginSeatList,
  noteOwnerSeats,
  replicaSeatList,
  seatPublisher,
} from "../src/project/replica-seats.ts";
import { listGen, seatState } from "../src/project/seat-reads.ts";
import { applySeatList, delegateSeats, type SeatEntry } from "../src/project/seats.ts";
import { PROJECT } from "../src/schema/index.ts";
import { G, link, ME, ops, person } from "./replica-support.ts";
import { tempDir, thrown } from "./support.ts";

const human = (id: string, role: string) => ({ ...person(id), role });

describe("the seat publisher", () => {
  test("a list in flight survives a lost answer and a restart, and belongs to its link", () => {
    const path = join(tempDir(), "projects/ME/project.db");
    const db = createProject(path, ME);
    insertPrincipal(db, human("ALEX", "owner"));
    insertLink(db, link(ops(), "ALEX"));
    const p0 = seatPublisher(db, G, "L1");
    expect([p0?.owner_gen, p0?.acked_epoch, p0?.pending]).toEqual([0, 0, null]);
    noteOwnerSeats(db, G, "L1", 1, 0);
    expect(beginSeatList(db, G, "L1", 1, '{"list":1}', "d1")).toBe(true);
    expect(beginSeatList(db, G, "L1", 1, '{"other":1}', "dx")).toBe(false);
    // The answer is lost; the server restarts: the same list is still the
    // one to send.
    closeProject(db);
    const again = openProject(path, ME);
    expect(seatPublisher(again, G, "L1")?.pending).toEqual({
      epoch: 1,
      body: '{"list":1}',
      digest: "d1",
    });
    // Only its own acknowledgment settles it.
    expect(ackSeatList(again, G, "L1", 2, 1)).toBe(false);
    expect(ackSeatList(again, G, "L1", 1, 1)).toBe(true);
    const p1 = seatPublisher(again, G, "L1");
    expect([p1?.acked_epoch, p1?.acked_digest, p1?.acked_gen, p1?.pending]).toEqual([
      1,
      "d1",
      1,
      null,
    ]);
    expect(ackSeatList(again, G, "L1", 1, 1)).toBe(false);
    expect(beginSeatList(again, G, "L1", 1, "{}", "x")).toBe(false);
    // The roster changed: a fresh list under a higher epoch supersedes the
    // one in flight (never the old epoch).
    expect(beginSeatList(again, G, "L1", 2, '{"list":2}', "d2")).toBe(true);
    expect(beginSeatList(again, G, "L1", 3, '{"list":3}', "d3")).toBe(true);
    expect(seatPublisher(again, G, "L1")?.pending).toEqual({
      epoch: 3,
      body: '{"list":3}',
      digest: "d3",
    });
    expect(beginSeatList(again, G, "L1", 3, '{"list":4}', "d4")).toBe(false);
    // A relink: the state starts over for L2; L1's late answers change
    // nothing, and L1 is no longer this replica's link.
    revokeLink(again, "L1", 9);
    insertLink(again, link(ops(), "ALEX", { id: "L2" }));
    const p2 = seatPublisher(again, G, "L2");
    expect([p2?.acked_epoch, p2?.acked_digest, p2?.owner_gen, p2?.pending]).toEqual([
      0,
      null,
      0,
      null,
    ]);
    expect(ackSeatList(again, G, "L1", 2, 1)).toBe(false);
    expect(seatPublisher(again, G, "L1")).toBeNull();
    noteOwnerSeats(again, G, "L1", 7, 7);
    expect(seatPublisher(again, G, "L2")?.owner_gen).toBe(0);
    closeProject(again);
  });

  test("the list names only effective members", () => {
    const db = createProject(join(tempDir(), "projects/ME/project.db"), ME);
    insertPrincipal(db, human("ALEX", "owner"));
    insertPrincipal(db, human("BOB", "member"));
    insertPrincipal(db, human("SPO", "member"));
    insertLink(db, link(ops(), "ALEX"));
    const local = groupByName(db, "acme-ops")?.id ?? "";
    putGroupMember(db, local, "BOB", "member", "ALEX", 6);
    putGroupMember(db, local, "SPO", "sponsor", "ALEX", 6);
    for (const [id, owner] of [
      ["AG1", "ALEX"],
      ["AG2", "BOB"],
    ] as const) {
      createAgent(
        db,
        { ...human(id, "member"), kind: "agent", account_id: null },
        `acc-${owner}`,
        owner,
        7,
      );
      putGroupMember(db, local, id, "member", owner, 8);
    }
    removeGroupMember(db, local, "BOB", "ALEX", 10);
    expect(replicaSeatList(db, local).map((s) => s.remote_id)).toEqual(["AG1", "ALEX"]);
  });
});

const seat = (id: string): SeatEntry => ({ remote_id: id, name: id.toLowerCase(), roles: [] });

describe("seats on the owner's side", () => {
  test("only people delegate seats", () => {
    const db = createProject(
      join(tempDir(), "projects/O/project.db"),
      "01JOWN0000000000000000000A",
    );
    insertPrincipal(db, human("ALEX", "owner"));
    createGroup(
      db,
      {
        id: "G1",
        name: "ops",
        history: "all",
        pins: "members",
        created_by: "ALEX",
        created_at: 1,
        archived_at: null,
      },
      [["ALEX", "admin"]],
    );
    insertLink(db, link("[]", "ALEX", { share_out: '[{"id":"G1","name":"ops"}]' }));
    // An admin agent and an admin service: refused, nothing written.
    createAgent(
      db,
      { ...human("BOT", "admin"), kind: "agent", account_id: null },
      "acc-ALEX",
      "ALEX",
      2,
    );
    insertPrincipal(db, { ...human("SVC", "admin"), kind: "service", account_id: null });
    for (const who of ["BOT", "SVC"]) {
      expect(thrown(() => delegateSeats(db, who, "L1", "G1", 5, "delegated", 3)).kind).toBe(
        "forbidden",
      );
      expect(seatState(db, "L1", "G1")).toBeNull();
    }
    delegateSeats(db, "ALEX", "L1", "G1", 5, "delegated", 4);
    expect(seatState(db, "L1", "G1")).toEqual({ seat_gen: 1, list_epoch: 0 });
    // A list applied in generation 1 is acknowledged as such, also when
    // retried after seats were cleared (generation 2).
    applySeatList(db, "L1", "G1", 1, "d1", [seat("R1"), seat("R2")], 6);
    expect(listGen(db, "L1", "G1", 1)).toBe(1);
    delegateSeats(db, "ALEX", "L1", "G1", 1, "delegated", 7);
    expect(seatState(db, "L1", "G1")).toEqual({ seat_gen: 2, list_epoch: 1 });
    delegateSeats(db, "ALEX", "L1", "G1", 5, "delegated", 8);
    expect(applySeatList(db, "L1", "G1", 1, "d1", [seat("R1"), seat("R2")], 9)).toBe("unchanged");
    expect(listGen(db, "L1", "G1", 1)).toBe(1);
    expect(listGen(db, "L1", "G1", 2)).toBeNull();
    applySeatList(db, "L1", "G1", 2, "d2", [seat("R1")], 10);
    expect(listGen(db, "L1", "G1", 2)).toBe(2);
  });

  test("a list applied before v33 has an unknown generation", () => {
    const path = join(tempDir(), "projects/O/project.db");
    mkdirSync(dirname(path), { recursive: true });
    // A v32 file: list 1 applied at generation 1, then the seats were
    // cleared (generation 2); its acknowledgment was lost.
    const c = open(path);
    migrate.run(c, path, PROJECT.slice(0, 32));
    c.run(`INSERT INTO meta(key, value) VALUES ('project_id', 'O');
           INSERT INTO principals(id, name, kind, account_id, role, created_at) VALUES ('ALEX', 'alex', 'human', 'acc', 'owner', 1);
           INSERT INTO groups(id, name, history, pins, created_by, created_at) VALUES ('G1', 'ops', 'all', 'members', 'ALEX', 1);
           INSERT INTO shared_groups(group_id, shared_at) VALUES ('G1', 1);
           INSERT INTO links(id, peer_project_id, peer_name, peer_url, peer_keys, share_out, share_in, allow_dm,
             state, created_by, created_at, peer_link_id, alias)
           VALUES ('L1', 'P2', 'home', 'https://h', '[]', '[{"id":"G1","name":"ops"}]', '[]', 0, 'active', 'ALEX', 2, 'X', 'home');
           INSERT INTO seat_delegations(link_id, group_id, max_seats, approval, granted_by, granted_at, list_epoch, list_digest, seat_gen)
           VALUES ('L1', 'G1', 5, 'delegated', 'ALEX', 3, 1, 'd1', 2);`);
    c.close();
    const db = openProject(path, "O");
    // Unknown, not the generation at upgrade: the retry is acknowledged with
    // 0, which the peer never takes as in step.
    expect(listGen(db, "L1", "G1", 1)).toBe(0);
    expect(applySeatList(db, "L1", "G1", 1, "d1", [], 10)).toBe("unchanged");
    expect(listGen(db, "L1", "G1", 1)).toBe(0);
    expect(seatState(db, "L1", "G1")).toEqual({ seat_gen: 2, list_epoch: 1 });
    closeProject(db);
  });
});
