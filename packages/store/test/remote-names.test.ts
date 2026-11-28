/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// How a remote principal is shown and reached (hitmeup-store
// tests/remote_names.rs and the module's own test): by the name the
// directory of a shared group gives it (a third project's member too), with
// an address only over an active link to its own project.

import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { createA2aRemote, revokeA2aRemote } from "../src/project/a2a-remotes.ts";
import { createProject, type ProjectDb } from "../src/project/index.ts";
import { insertLink, revokeLink } from "../src/project/links.ts";
import { message } from "../src/project/message-reads.ts";
import { insertForeignPrincipal, insertPrincipal, principal } from "../src/project/principals.ts";
import { isName, shown, shownNameOf } from "../src/project/remote-names.ts";
import { applyPage } from "../src/project/replica-apply.ts";
import { full, G, link, ME, messageOf, OG, OWNER, ops, person } from "./replica-support.ts";
import { tempDir } from "./support.ts";

const THIRD = "01JTH1RD000000000000000000";

/** This project, linked (L1, alias `acme`) with OWNER, which shares #ops. */
function setup(): ProjectDb {
  const db = createProject(join(tempDir(), "projects/ME/project.db"), ME);
  insertPrincipal(db, person("ALEX"));
  insertLink(db, link(ops(), "ALEX"));
  return db;
}

/** The owner's directory of #ops: `members` as (project, id, name). */
const directory = (gseq: number, members: readonly (readonly [string, string, string])[]) =>
  full(gseq, "directory.changed", null, {
    kind: "directory.changed",
    group_id: OG,
    members: members.map(([project_id, principal_id, name]) => ({
      principal: { project_id, principal_id },
      name,
      kind: "human",
      roles: [],
    })),
  });

/** A message `id` in #ops by (`project`, `who`). */
const said = (gseq: number, id: string, project: string, who: string) =>
  full(gseq, "message.created", id, {
    kind: "message.created",
    message: messageOf(id, [project, who], "hi", { proposal: null }),
    mentions: [],
    files: [],
    targets: [],
  });

/** The name and address of the sender of message `id`. */
function sender(db: ProjectDb, id: string): [string, string | null] {
  const p = principal(db, message(db, id)?.sender_id ?? "");
  if (p === null) throw new Error(`no sender of ${id}`);
  const s = shown(db, p);
  expect(shownNameOf(db, p.id)).toBe(s.name);
  return [s.name, s.address];
}

const M = (x: string) => `01JMSG0000000000000000000${x}`;

describe("remote names", () => {
  test("only a name by the rules is part of an address", () => {
    for (const good of ["carol", "b0b", "a-b_c", "0x"]) expect(isName(good)).toBe(true);
    for (const bad of ["", "Carol", "a b", "a/b", "-a", "_a", "ca\u{301}rol", "a".repeat(65)]) {
      expect(isName(bad)).toBe(false);
    }
  });

  test("a remote sender is shown by the directory, and reached only over a link", () => {
    const db = setup();
    const page = [
      directory(1, [
        [OWNER, "O1", "olga"],
        [OWNER, "O2", "Dave Smith"],
        // A third project's member, seated in the owner's group.
        [THIRD, "C1", "carol"],
      ]),
      said(2, M("A"), OWNER, "O1"),
      said(3, M("B"), OWNER, "O2"),
      said(4, M("C"), THIRD, "C1"),
      said(5, M("D"), THIRD, "C9"),
    ];
    applyPage(db, "L1", G, 1, page, 20);
    // The owner's member: the address that reaches her over the link.
    expect(sender(db, M("A"))).toEqual(["acme/olga", "acme/olga"]);
    // A name that is no name by the rules: shown, never an address.
    expect(sender(db, M("B"))).toEqual(["Dave Smith (acme)", null]);
    // The third project's: named by the group's directory; no link to it.
    expect(sender(db, M("C"))).toEqual(["carol (no link)", null]);
    // Nobody named this one: its key, no address.
    expect(sender(db, M("D"))).toEqual([`${THIRD}/C9`, null]);
    // A member that is no object, or whose name is no text, names nobody,
    // and breaks no other name.
    const odd = full(6, "directory.changed", null, {
      kind: "directory.changed",
      group_id: OG,
      members: [
        "junk",
        7,
        null,
        { principal: { project_id: OWNER, principal_id: "O7" }, name: 7 },
        {
          principal: { project_id: OWNER, principal_id: "O1" },
          name: "olga",
          kind: "human",
          roles: [],
        },
        {
          principal: { project_id: THIRD, principal_id: "C1" },
          name: "carol",
          kind: "remote",
          roles: [],
        },
      ],
    });
    applyPage(db, "L1", G, 1, [odd, said(7, M("E"), OWNER, "O7")], 21);
    expect(sender(db, M("A"))[0]).toBe("acme/olga");
    expect(sender(db, M("E"))).toEqual([`${OWNER}/O7`, null]);
    // A link to the third project too: Carol is still named only by the
    // OTHER project's directory: shown, never an address.
    insertLink(
      db,
      link("[]", "ALEX", {
        id: "L2",
        peer_project_id: THIRD,
        peer_name: "third",
        peer_url: "https://third.example",
        allow_dm: true,
        created_at: 6,
        peer_link_id: "01JB1NK0000000000000000002",
        alias: "third",
      }),
    );
    expect(sender(db, M("C"))).toEqual(["carol (third)", null]);
    // A member of this project: its name is its address.
    const alex = principal(db, "ALEX");
    if (alex === null) throw new Error("no alex");
    expect(shown(db, alex)).toEqual({ name: "alex", address: "alex" });
    // The link revoked: still shown by her name, with nothing that could be
    // taken for an address.
    revokeLink(db, "acme", 30);
    expect(sender(db, M("A"))).toEqual(["olga (no link)", null]);
  });

  test("an A2A agent has an address only while it is a registered remote", () => {
    const db = setup();
    insertForeignPrincipal(
      db,
      {
        id: "PEER",
        name: "",
        kind: "a2a",
        account_id: null,
        role: null,
        audit: false,
        about: null,
        created_at: 1,
        paused_at: null,
        removed_at: null,
        roles: [],
      },
      null,
    );
    const peer = principal(db, "PEER");
    if (peer === null) throw new Error("no peer");
    expect(shown(db, peer)).toEqual({ name: "a2a/PEER", address: null });
    // A registered outbound remote is DMed by its name, until revoked.
    const at = { endpoint: "https://helper.example/a2a", card_url: "https://helper.example/card" };
    const id = createA2aRemote(db, "helper", at, null, null, "ALEX", 10);
    const remote = principal(db, id);
    if (remote === null) throw new Error("no remote");
    expect(shown(db, remote)).toEqual({ name: "helper", address: "helper" });
    expect(revokeA2aRemote(db, id, "ALEX", 20)).toBe(true);
    expect(shown(db, remote)).toEqual({ name: "helper", address: null });
  });
});
