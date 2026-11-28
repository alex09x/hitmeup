/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Principals of a project (hitmeup-store tests/foreign_principals.rs, the
// parts without group seats, and update_member's rules); the event log.

import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { read, write } from "../src/conn.ts";
import { event, eventsAfter, firstEventSeq, lastEventSeq } from "../src/project/events.ts";
import { createProject, type ProjectDb } from "../src/project/index.ts";
import {
  hasRole,
  insertForeignPrincipal,
  insertPrincipal,
  isAdmin,
  isLocal,
  listPrincipals,
  type Principal,
  principal,
  principalByAccount,
  principalByName,
  principalByRemote,
  principalJoinedSeq,
  updateMember,
} from "../src/project/principals.ts";
import { tempDir, thrown } from "./support.ts";

const PEER = "01JPEER0000000000000000000";

function p(id: string, kind: string, role: string | null): Principal {
  return {
    id,
    name: id.toLowerCase(),
    kind,
    account_id: kind === "human" ? `acc-${id}` : null,
    role,
    audit: false,
    about: null,
    created_at: 1,
    paused_at: null,
    removed_at: null,
    roles: [],
  };
}

function pdb(): ProjectDb {
  const db = createProject(join(tempDir(), "projects/P1/project.db"), "P1");
  insertPrincipal(db, p("OWN", "human", "owner"));
  return db;
}

const ids = (db: ProjectDb) => listPrincipals(db).map((x) => x.id);

describe("foreign principals", () => {
  test("they hold no role and no name", () => {
    const db = pdb();
    insertForeignPrincipal(db, p("REM", "remote", null), [PEER, "B7"]);
    insertForeignPrincipal(db, p("PEER", "a2a", null), null);
    const r = principal(db, "REM");
    expect([r?.kind, r?.role]).toEqual(["remote", null]);
    if (r === null) throw new Error("stored");
    expect([isAdmin(r), hasRole(r, "member"), isLocal(r)]).toEqual([false, false, false]);
    expect(principalByName(db, "rem")).toBeNull();
    expect(principalByName(db, "peer")).toBeNull();
    expect(ids(db)).toEqual(["OWN"]);
    expect(principalByRemote(db, PEER, "B7")?.id).toBe("REM");
    // The same remote identity can't be added twice.
    expect(() =>
      insertForeignPrincipal(db, { ...p("REM2", "remote", null), name: "rem2" }, [PEER, "B7"]),
    ).toThrow();
  });

  test("every mixed shape is refused", () => {
    const db = pdb();
    const remote = [PEER, "B7"] as const;
    expect(() => insertPrincipal(db, p("R1", "remote", "member"))).toThrow();
    expect(() => insertPrincipal(db, p("R2", "a2a", null))).toThrow();
    expect(() => insertPrincipal(db, p("H1", "human", null))).toThrow();
    expect(thrown(() => insertForeignPrincipal(db, p("A1", "agent", null), null)).kind).toBe(
      "invalid",
    );
    expect(thrown(() => insertForeignPrincipal(db, p("R3", "remote", "member"), remote)).kind).toBe(
      "invalid",
    );
    expect(() => insertForeignPrincipal(db, p("R4", "remote", null), null)).toThrow();
    expect(() => insertForeignPrincipal(db, p("X1", "a2a", null), remote)).toThrow();
    expect(() =>
      insertForeignPrincipal(db, { ...p("R5", "remote", null), account_id: "acc" }, remote),
    ).toThrow();
    expect(() =>
      insertForeignPrincipal(db, { ...p("X2", "a2a", null), audit: true }, null),
    ).toThrow();
    expect(ids(db)).toEqual(["OWN"]);
    for (const id of ["R1", "R2", "H1", "A1", "R3", "R4", "X1", "R5", "X2"]) {
      expect(principal(db, id)).toBeNull();
    }
  });

  test("foreign names never collide with members or each other", () => {
    const db = pdb();
    insertPrincipal(db, { ...p("BLD", "agent", "member"), name: "builder" });
    const far = { ...p("R1", "remote", null), name: "builder" };
    expect(insertForeignPrincipal(db, far, ["01JPEERA000000000000000000", "B1"])).toBe(
      "01JPEERA000000000000000000/B1",
    );
    expect(
      insertForeignPrincipal(db, { ...far, id: "R2" }, ["01JPEERB000000000000000000", "B1"]),
    ).toBe("01JPEERB000000000000000000/B1");
    expect(insertForeignPrincipal(db, p("X1", "a2a", null), null)).toBe("a2a/X1");
    expect(principalByName(db, "BUILDER")?.id).toBe("BLD");
    const sneaky = { ...p("H9", "human", "member"), name: "01JPEERA000000000000000000/B2" };
    expect(thrown(() => insertPrincipal(db, sneaky)).detail).toEqual({
      kind: "invalid",
      message: "a member name has no `/`",
    });
  });

  test("member operations refuse foreign principals", () => {
    const db = pdb();
    insertForeignPrincipal(db, p("REM", "remote", null), [PEER, "B7"]);
    expect(thrown(() => updateMember(db, "OWN", "REM", "admin", null, 5)).kind).toBe("not_found");
    expect(thrown(() => updateMember(db, "REM", "OWN", "member", null, 5)).kind).toBe("forbidden");
    const r = principal(db, "REM");
    expect([r?.role, r?.removed_at]).toEqual([null, null]);
  });
});

describe("members", () => {
  test("roles: owners only grant or take ownership, the last owner stays", () => {
    const db = pdb();
    insertPrincipal(db, { ...p("ADM", "human", "admin"), roles: ["ci", "developer"] });
    insertPrincipal(db, p("MEM", "human", "member"));
    expect(principal(db, "ADM")?.roles).toEqual(["ci", "developer"]);
    expect(principalByAccount(db, "acc-ADM")?.id).toBe("ADM");
    expect(thrown(() => updateMember(db, "MEM", "ADM", "member", null, 5)).kind).toBe("forbidden");
    expect(thrown(() => updateMember(db, "ADM", "MEM", "owner", null, 5)).kind).toBe("forbidden");
    expect(thrown(() => updateMember(db, "OWN", "OWN", "admin", null, 5)).kind).toBe("last_owner");
    updateMember(db, "ADM", "MEM", "admin", ["qa"], 6);
    updateMember(db, "OWN", "MEM", "owner", null, 7);
    updateMember(db, "MEM", "OWN", "member", null, 8);
    expect(listPrincipals(db).map((x) => [x.id, x.role])).toEqual([
      ["ADM", "admin"],
      ["MEM", "owner"],
      ["OWN", "member"],
    ]);
    expect(principal(db, "MEM")?.roles).toEqual(["qa"]);
    const log = read(db, (c) =>
      c
        .query<{ action: string; detail: string }, []>(
          "SELECT action, detail FROM audit_log ORDER BY rowid",
        )
        .all(),
    );
    expect(log).toEqual([
      { action: "set_role", detail: "member -> admin" },
      { action: "set_roles", detail: "qa" },
      { action: "set_role", detail: "admin -> owner" },
      { action: "set_role", detail: "owner -> member" },
    ]);
  });

  test("a member joins at the log's end; the event log pages", () => {
    const db = pdb();
    expect([lastEventSeq(db), firstEventSeq(db)]).toEqual([0, 0]);
    write(db, (c) => {
      event(c, "principal.added", "X", "principal:X", "{}", 5);
      event(c, "principal.added", "Y", null, '{"a":1}', 6);
    });
    insertPrincipal(db, p("NEW", "human", "member"));
    expect(principalJoinedSeq(db, "NEW")).toBe(2);
    expect(principalJoinedSeq(db, "NONE")).toBe(0);
    expect(eventsAfter(db, 1, 10)).toEqual([
      {
        seq: 2,
        kind: "principal.added",
        object_id: "Y",
        audience: null,
        payload: '{"a":1}',
        created_at: 6,
      },
    ]);
    expect([lastEventSeq(db), firstEventSeq(db)]).toEqual([2, 1]);
  });
});
