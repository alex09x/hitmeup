/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Joining and leaving a project (hitmeup-store project/membership.rs), and
// the member rules of tests/project.rs (principals_roles_and_last_owner).

import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { read } from "../src/conn.ts";
import { createGroup, groupMembers } from "../src/project/groups.ts";
import { createProject, type ProjectDb } from "../src/project/index.ts";
import {
  acceptInvite,
  activateSignupJoin,
  checkInvite,
  createInvite,
  inviteIssuerAccount,
  provisionalJoins,
  removeMember,
  removeMemberOnce,
  reserveSignupJoin,
  undoSignupJoin,
} from "../src/project/membership.ts";
import {
  insertPrincipal,
  listPrincipals,
  type Principal,
  principal,
  principalByAccount,
  principalByName,
  updateMember,
} from "../src/project/principals.ts";
import { h, tempDir, thrown } from "./support.ts";

const human = (id: string, name: string, role: string): Principal => ({
  id,
  name,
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

function pdb(): ProjectDb {
  return createProject(join(tempDir(), "projects/P1/project.db"), "P1");
}

const count = (db: ProjectDb, table: string) =>
  read(db, (c) => c.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n ?? 0);

describe("members", () => {
  test("principals, roles and the last owner", () => {
    const db = pdb();
    insertPrincipal(db, { ...human("A", "alex", "owner"), roles: ["lead"] });
    insertPrincipal(db, human("B", "bob", "member"));
    expect(() => insertPrincipal(db, human("C", "ALEX", "member"))).toThrow();
    expect(principalByName(db, "Alex")?.roles).toEqual(["lead"]);
    expect(principalByAccount(db, "acc-B")?.name).toBe("bob");
    expect(thrown(() => updateMember(db, "A", "A", "admin", null, 2)).kind).toBe("last_owner");
    expect(thrown(() => updateMember(db, "B", "A", null, ["x"], 2)).kind).toBe("forbidden");
    updateMember(db, "A", "B", "owner", null, 3);
    updateMember(db, "B", "A", "admin", null, 4);
    expect(principal(db, "A")?.role).toBe("admin");
    updateMember(db, "B", "B", null, ["developer", "ci"], 5);
    expect(principal(db, "B")?.roles).toEqual(["ci", "developer"]);
    expect(thrown(() => updateMember(db, "A", "B", "member", null, 6)).kind).toBe("forbidden");
    expect(thrown(() => updateMember(db, "A", "A", "owner", null, 6)).kind).toBe("forbidden");
    expect(thrown(() => updateMember(db, "B", "Z", "admin", null, 6)).kind).toBe("not_found");
    expect(listPrincipals(db).map((p) => p.name)).toEqual(["alex", "bob"]);
    expect(count(db, "audit_log")).toBe(3);
  });
});

describe("invites", () => {
  test("an invite grants at most its issuer's role, once, while the issuer may", () => {
    const db = pdb();
    insertPrincipal(db, human("OWN", "own", "owner"));
    insertPrincipal(db, human("MEM", "mem", "member"));
    expect(thrown(() => createInvite(db, h(1), "admin", "MEM", 100, 1)).kind).toBe("forbidden");
    expect(thrown(() => createInvite(db, h(1), "king", "OWN", 100, 1)).kind).toBe("forbidden");
    createInvite(db, h(1), "admin", "OWN", 100, 1);
    expect(checkInvite(db, h(1), 10)).toBe("admin");
    expect(inviteIssuerAccount(db, h(1))).toBe("acc-OWN");
    expect(thrown(() => checkInvite(db, h(9), 10)).kind).toBe("not_found");
    expect(thrown(() => checkInvite(db, h(1), 100)).kind).toBe("invite_expired");
    const p = acceptInvite(db, h(1), "acc-NEW", "newbie", 10);
    expect([p.name, p.role, p.kind]).toEqual(["newbie", "admin", "human"]);
    // A retry by the same account is the same principal; another account is refused.
    expect(acceptInvite(db, h(1), "acc-NEW", "newbie", 11).id).toBe(p.id);
    expect(thrown(() => acceptInvite(db, h(1), "acc-X", "x", 11)).kind).toBe("invite_used");
    expect(thrown(() => checkInvite(db, h(1), 11)).kind).toBe("invite_used");
    // A demoted issuer's invite stops working.
    createInvite(db, h(2), "admin", "OWN", 100, 12);
    insertPrincipal(db, human("O2", "o2", "owner"));
    updateMember(db, "O2", "OWN", "member", null, 13);
    expect(thrown(() => acceptInvite(db, h(2), "acc-Y", "y", 14)).kind).toBe("invite_expired");
    // A name taken; an account that is a member already.
    createInvite(db, h(3), "member", "O2", 100, 15);
    expect(thrown(() => acceptInvite(db, h(3), "acc-Z", "mem", 16)).kind).toBe("name_taken");
    expect(thrown(() => acceptInvite(db, h(3), "acc-MEM", "z", 16)).kind).toBe("already_member");
  });

  test("a removed person comes back as the same principal, with no seats", () => {
    const db = pdb();
    insertPrincipal(db, human("OWN", "own", "owner"));
    insertPrincipal(db, { ...human("BOB", "bob", "admin"), roles: ["ci"], audit: true });
    createGroup(
      db,
      {
        id: "G1",
        name: "ops",
        history: "all",
        pins: "members",
        created_by: "OWN",
        created_at: 1,
        archived_at: null,
      },
      [
        ["OWN", "admin"],
        ["BOB", "member"],
      ],
    );
    createInvite(db, h(4), "member", "BOB", 100, 2);
    const removed = removeMember(db, "OWN", "BOB", 5);
    expect([removed.removed_at, removed.audit]).toEqual([5, false]);
    expect(groupMembers(db, "G1").map((m) => m.principal_id)).toEqual(["OWN"]);
    // Its unused invites end with it.
    expect(thrown(() => checkInvite(db, h(4), 6)).kind).toBe("invite_expired");
    createInvite(db, h(5), "member", "OWN", 100, 7);
    const back = acceptInvite(db, h(5), "acc-BOB", "ignored", 8);
    expect([back.id, back.name, back.role, back.roles, back.removed_at]).toEqual([
      "BOB",
      "bob",
      "member",
      [],
      null,
    ]);
    expect(groupMembers(db, "G1").map((m) => m.principal_id)).toEqual(["OWN"]);
  });

  test("removal rules, once per key", () => {
    const db = pdb();
    insertPrincipal(db, human("OWN", "own", "owner"));
    insertPrincipal(db, human("ADM", "adm", "admin"));
    insertPrincipal(db, human("O2", "o2", "owner"));
    expect(thrown(() => removeMember(db, "ADM", "OWN", 1)).kind).toBe("forbidden");
    expect(thrown(() => removeMember(db, "OWN", "NONE", 1)).kind).toBe("not_found");
    const op = {
      principal: "OWN",
      endpoint: "DELETE member",
      key: "k",
      digest: h(1),
      status: 204,
      response: "",
      expires_at: 1000,
    };
    expect(removeMemberOnce(db, "OWN", "O2", 2, op)).toEqual({ done: null });
    expect(removeMemberOnce(db, "OWN", "O2", 3, op)).toEqual({
      replayed: { status: 204, response: "" },
    });
    expect(thrown(() => removeMember(db, "OWN", "OWN", 4)).kind).toBe("last_owner");
  });

  test("a sign-up join is provisional until its account exists", () => {
    const db = pdb();
    insertPrincipal(db, human("OWN", "own", "owner"));
    createInvite(db, h(6), "member", "OWN", 100, 1);
    const p = reserveSignupJoin(db, h(6), "acc-NEW", "new", 2);
    expect(p.removed_at).toBe(2);
    expect(listPrincipals(db).map((x) => x.id)).toEqual(["OWN"]);
    expect(provisionalJoins(db)).toEqual([{ id: p.id, account_id: "acc-NEW" }]);
    // Undone: the invite is free again.
    expect(undoSignupJoin(db, p.id, 3)).toBe(true);
    expect(principal(db, p.id)).toBeNull();
    expect(checkInvite(db, h(6), 4)).toBe("member");
    const again = reserveSignupJoin(db, h(6), "acc-NEW", "new", 5);
    activateSignupJoin(db, again.id);
    expect(principal(db, again.id)?.removed_at).toBeNull();
    expect(undoSignupJoin(db, again.id, 6)).toBe(false);
    // A retry of the accept after a provisional join finishes it.
    createInvite(db, h(7), "member", "OWN", 100, 7);
    const later = reserveSignupJoin(db, h(7), "acc-LATE", "late", 8);
    expect(acceptInvite(db, h(7), "acc-LATE", "late", 9).removed_at).toBeNull();
    expect(principal(db, later.id)?.removed_at).toBeNull();
  });
});
