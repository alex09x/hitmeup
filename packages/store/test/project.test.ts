/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// project.db (hitmeup-store tests/project.rs, the tests other files don't
// cover): creation and reopening, the promotion and demotion race, unique
// group names and an idempotent create, ids and names that never shadow
// each other, membership history, the server.db project registry, and
// style settings read as one snapshot. Rust's thread races are both
// orders in turn; the snapshot read alternates with a second writer.

import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { ulid } from "@hitmeup/proto";
import type { OpRecord } from "../src/ops.ts";
import {
  createGroup,
  type Group,
  group,
  groupByName,
  groupMembers,
  listGroups,
  putGroupMember,
  removeGroupMember,
} from "../src/project/groups.ts";
import {
  closeProject,
  createProject,
  openProject,
  type ProjectDb,
  setSetting,
  setting,
} from "../src/project/index.ts";
import { insertPrincipal, principal, updateMember } from "../src/project/principals.ts";
import { styleSettings, updateStyle } from "../src/project/style.ts";
import { createAccount } from "../src/server/accounts.ts";
import { membership, project, registerProject } from "../src/server/projects.ts";
import { person } from "./replica-support.ts";
import { account, serverDb, tempDir, thrown } from "./support.ts";

const human = (id: string, name: string, role: string) => ({ ...person(id), name, role });

function pdb(): { db: ProjectDb; path: string } {
  const path = join(tempDir(), "projects/P1/project.db");
  return { db: createProject(path, "P1"), path };
}

const make = (id: string, name: string, at = 10): Group => ({
  id,
  name,
  history: "all",
  pins: "members",
  created_by: "A",
  created_at: at,
  archived_at: null,
});

describe("project.db", () => {
  test("create, reopen, and a wrong project", () => {
    const { db, path } = pdb();
    expect(db.projectId).toBe("P1");
    setSetting(db, "display_name", "Shop");
    expect(() => setSetting(db, "project_id", "X")).toThrow();
    closeProject(db);
    const again = openProject(path);
    expect([again.projectId, setting(again, "display_name")]).toEqual(["P1", "Shop"]);
    closeProject(again);
    expect(thrown(() => createProject(path, "P2")).kind).toBe("invalid");
    expect(thrown(() => openProject(join(tempDir(), "nope.db"))).kind).toBe("not_found");
  });

  test("a promotion and a demotion: whatever the order, the target ends an owner", () => {
    for (const promoteFirst of [true, false]) {
      const { db } = pdb();
      insertPrincipal(db, human("O", "olga", "owner"));
      insertPrincipal(db, human("A", "adam", "admin"));
      insertPrincipal(db, human("T", "tom", "member"));
      const promote = () => updateMember(db, "O", "T", "owner", ["lead"], 1);
      const demote = () => {
        try {
          updateMember(db, "A", "T", "member", ["intern"], 1);
        } catch (e) {
          // The admin may never demote an owner.
          expect((e as { kind?: string }).kind).toBe("forbidden");
        }
      };
      if (promoteFirst) {
        promote();
        demote();
      } else {
        demote();
        promote();
      }
      const t = principal(db, "T");
      // Each change applied as a whole or not at all: no mixed result.
      expect([t?.role, t?.roles]).toEqual(["owner", ["lead"]]);
    }
  });

  test("group names are unique, and a create is idempotent", () => {
    const { db } = pdb();
    insertPrincipal(db, human("A", "alex", "owner"));
    createGroup(db, make("G1", "ops"), []);
    expect(thrown(() => createGroup(db, make("G2", "OPS"), [])).kind).toBe("name_taken");
    const op = (digest: string): OpRecord => ({
      principal: "A",
      endpoint: "POST groups",
      key: "k1",
      digest: new TextEncoder().encode(digest),
      status: 200,
      response: '{"id":"G3"}',
      expires_at: 1000,
    });
    expect(createGroup(db, make("G3", "review"), [], op("d1"))).toEqual({ done: null });
    // The same request again: the stored reply, no second group.
    expect(createGroup(db, make("G4", "review"), [], op("d1"))).toEqual({
      replayed: { status: 200, response: '{"id":"G3"}' },
    });
    expect(thrown(() => createGroup(db, make("G5", "other"), [], op("d2"))).kind).toBe(
      "idempotency_key_reused",
    );
    expect(group(db, "other")).toBeNull();
  });

  test("ids and names never shadow each other", () => {
    const { db } = pdb();
    insertPrincipal(db, human("A", "alex", "owner"));
    const gid = ulid();
    createGroup(db, make(gid, "ops", 1), []);
    expect(group(db, gid)?.name).toBe("ops");
    expect(group(db, gid.toLowerCase())?.id).toBe(gid);
    expect(groupByName(db, gid)).toBeNull();
    // A file of another project at this project's path is refused.
    const foreign = join(tempDir(), "foreign.db");
    closeProject(createProject(foreign, "P2"));
    expect(thrown(() => openProject(foreign, "P1")).kind).toBe("invalid");
    const other = openProject(foreign, "P2");
    expect(other.projectId).toBe("P2");
    closeProject(other);
  });

  test("groups and membership history", () => {
    const { db, path } = pdb();
    insertPrincipal(db, human("A", "alex", "owner"));
    insertPrincipal(db, human("B", "bob", "member"));
    createGroup(db, make("G1", "ops"), [["A", "admin"]]);
    expect(group(db, "OPS")?.id).toBe("G1");
    // "G1" is not id-shaped, so it is a name lookup; real ids are ULIDs.
    expect(group(db, "G1")).toBeNull();
    expect(() => createGroup(db, make("G2", "ops"), [])).toThrow();
    // A failing member rolls the whole group back.
    expect(thrown(() => createGroup(db, make("G3", "bad"), [["NOPE", "member"]])).kind).toBe(
      "not_found",
    );
    expect(group(db, "bad")).toBeNull();
    putGroupMember(db, "G1", "B", "reader", "A", 20);
    putGroupMember(db, "G1", "B", "member", "A", 21);
    const m = groupMembers(db, "G1");
    expect([m.length, m[1]?.role, m[1]?.joined_at]).toEqual([2, "member", 20]);
    removeGroupMember(db, "G1", "B", "A", 30);
    expect(thrown(() => removeGroupMember(db, "G1", "B", "A", 31)).kind).toBe("not_found");
    putGroupMember(db, "G1", "B", "member", "A", 40);
    const c = new Database(path, { readonly: true });
    expect(
      c
        .query<{ n: number }, []>("SELECT COUNT(*) AS n FROM group_members WHERE principal_id='B'")
        .get()?.n,
    ).toBe(2);
    c.close();
    expect(listGroups(db)).toHaveLength(1);
  });

  test("style settings are read as one snapshot", () => {
    const { db, path } = pdb();
    const a = { mode: "warn", max_words: "10", locale: "en" };
    const b = { mode: "off", max_words: "50", locale: "es" };
    updateStyle(db, a, () => true);
    // Another connection rewrites them in one transaction each time; every
    // read sees one version whole.
    const other = new Database(path);
    const put = other.query(
      "INSERT INTO meta(key, value) VALUES (?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
    );
    for (let i = 0; i < 50; i++) {
      const next = i % 2 === 0 ? b : a;
      other.transaction(() => {
        put.run("style.mode", next.mode);
        put.run("style.max_words", next.max_words);
        put.run("style.locale", next.locale);
      })();
      expect([a, b]).toContainEqual(styleSettings(db));
    }
    other.close();
  });
});

describe("the server.db project registry", () => {
  test("it is atomic, and names are unique", () => {
    const db = serverDb();
    createAccount(db, account("A1", "alex"));
    const p1 = ulid();
    const p = { id: p1, name: "shop", created_at: 1, state: "active" as const };
    const m = { account_id: "A1", project_id: p1, principal_id: "X1" };
    registerProject(db, p, m);
    expect(
      thrown(() =>
        registerProject(db, { ...p, id: "P2", name: "SHOP" }, { ...m, project_id: "P2" }),
      ).kind,
    ).toBe("name_taken");
    expect(project(db, "Shop")?.id).toBe(p1);
    expect(project(db, p1)?.name).toBe("shop");
    expect(project(db, p1.toLowerCase())?.name).toBe("shop");
    expect(membership(db, "A1", p1)?.principal_id).toBe("X1");
    expect(membership(db, "A1", "P2")).toBeNull();
    // An unknown account fails the membership insert and the project row with it.
    expect(() =>
      registerProject(
        db,
        { ...p, id: "P3", name: "infra" },
        { account_id: "NOPE", project_id: "P3", principal_id: "X" },
      ),
    ).toThrow();
    expect(project(db, "infra")).toBeNull();
  });
});
