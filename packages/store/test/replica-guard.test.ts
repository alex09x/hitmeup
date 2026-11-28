/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What an owner's page may NOT do to a replica (hitmeup-store
// tests/replica_guard.rs): touch a message outside this replica, claim a
// sender of ours, wake past our audience and wake policies, or apply after
// its link instance was replaced. Each refusal rolls the page back,
// watermark included. And links made before replicas get theirs on open.

import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { editAgent } from "../src/project/agent-admin.ts";
import { createAgent } from "../src/project/agents.ts";
import { delivery } from "../src/project/deliveries.ts";
import { replicaDirectory } from "../src/project/group-directory.ts";
import {
  groupByName,
  groupMembers,
  putGroupMember,
  removeGroupMember,
} from "../src/project/groups.ts";
import { closeProject, createProject, openProject, type ProjectDb } from "../src/project/index.ts";
import { insertLink, revokeLink } from "../src/project/links.ts";
import { message } from "../src/project/message-reads.ts";
import { insertPrincipal } from "../src/project/principals.ts";
import { replicaGroups, replicaOf } from "../src/project/replica.ts";
import { applyPage, type Incoming } from "../src/project/replica-apply.ts";
import { full, G, link, ME, messageOf, OG, OWNER, ops, person } from "./replica-support.ts";
import { tempDir } from "./support.ts";

function setup(): { db: ProjectDb; path: string; local: string } {
  const path = join(tempDir(), "projects/ME/project.db");
  const db = createProject(path, ME);
  insertPrincipal(db, person("ALEX"));
  insertLink(db, link(ops(), "ALEX"));
  return { db, path, local: groupByName(db, "acme-ops")?.id ?? "" };
}

const createdBody = (id: string, sender: readonly [string, string], targets: unknown[] = []) => ({
  kind: "message.created",
  message: messageOf(id, sender, "hi"),
  mentions: [],
  files: [],
  targets,
});

const mark = (db: ProjectDb, local: string) => replicaOf(db, local)?.watermark;

describe("replica guard", () => {
  test("a page touches only its own replica and never claims our senders", () => {
    const { db, path, local } = setup();
    // A local message elsewhere (a group of ours), by id.
    const c = new Database(path);
    c.run(`INSERT INTO groups(id, name, created_by, created_at) VALUES ('G9','ours','ALEX',1);
           INSERT INTO events(type, object_id, payload, created_at) VALUES ('x','LOCAL1','{}',1);
           INSERT INTO messages(id, seq, chat_kind, chat_id, thread_id, sender_id, kind, body, selectors,
             hops, priority, created_at)
           VALUES ('LOCAL1', (SELECT MAX(seq) FROM events), 'group', 'G9', 'LOCAL1', 'ALEX', 'text', 'mine', '{}', 0, 'normal', 1);`);
    c.close();
    const edit = {
      kind: "message.edited",
      message_id: "LOCAL1",
      revision: 1,
      body: "taken",
      edited_at: 20,
    };
    const del = { kind: "message.deleted", message_id: "LOCAL1", reason: "deleted" };
    const good = createdBody("M1", [OWNER, "S1"]);
    const bad: Incoming[][] = [
      [full(1, "message.created", "M1", good), full(2, "message.edited", "LOCAL1", edit)],
      [full(1, "message.deleted", "LOCAL1", del)],
      [full(1, "message.created", "LOCAL1", createdBody("LOCAL1", [OWNER, "S1"]))],
      // The body says another message than the entry.
      [full(1, "message.created", "M2", good)],
      // A sender of OUR project, unproven.
      [full(1, "message.created", "M3", createdBody("M3", [ME, "ALEX"]))],
    ];
    for (const page of bad) {
      expect(() => applyPage(db, "L1", G, 1, page, 30)).toThrow();
      expect(mark(db, local)).toBe(0);
      const m = message(db, "LOCAL1");
      expect([m?.body, m?.deleted_at]).toEqual(["mine", null]);
      expect(message(db, "M1")).toBeNull();
    }
    // The same page through the old link instance after a relink: nothing.
    revokeLink(db, "L1", 40);
    insertLink(db, link(ops(), "ALEX", { id: "L2" }));
    const page = [full(1, "message.created", "M1", good)];
    expect(() => applyPage(db, "L1", G, 1, page, 41)).toThrow();
    expect(applyPage(db, "L2", G, 1, page, 42)).toBe(1);
  });

  test("a directory entry must be this group's and intact", () => {
    const { db, local } = setup();
    const dir = (g: string) => ({
      kind: "directory.changed",
      group_id: g,
      members: [
        {
          principal: { project_id: OWNER, principal_id: "S1" },
          name: "sam",
          kind: "human",
          roles: [],
        },
      ],
    });
    const entry = (body: unknown, msg: string | null = null) =>
      full(1, "directory.changed", msg, body);
    const bad = [
      entry(dir("OTHER")),
      entry(dir(OG), "M1"),
      { ...entry(dir(OG)), original_digest: "00" },
      { ...entry(dir(OG)), body: null },
      entry([]),
    ];
    for (const e of bad) {
      expect(() => applyPage(db, "L1", G, 1, [e], 30)).toThrow();
      expect(mark(db, local)).toBe(0);
      expect(replicaDirectory(db, local)).toBeNull();
    }
    applyPage(db, "L1", G, 1, [entry(dir(OG))], 30);
    expect(JSON.parse(replicaDirectory(db, local) ?? "null")[0].name).toBe("sam");
    expect(mark(db, local)).toBe(1);
  });

  test("imported wakes obey our audience and wake policy", () => {
    const { db, local } = setup();
    insertPrincipal(db, person("BOB"));
    insertPrincipal(db, person("SPO"));
    putGroupMember(db, local, "BOB", "member", "ALEX", 6);
    putGroupMember(db, local, "SPO", "sponsor", "ALEX", 6);
    // Two agents of alex (seated): one with a sender policy; and one of bob,
    // whose owner bob then leaves.
    const mk = (id: string, owner: string) => {
      createAgent(db, { ...person(id, "agent"), account_id: null }, `acc-${owner}`, owner, 7);
      putGroupMember(db, local, id, "member", owner, 8);
    };
    mk("AG1", "ALEX");
    mk("AG2", "ALEX");
    mk("AG3", "BOB");
    editAgent(db, "ALEX", "AG2", { wake_from: ["owner"] }, null, null, 9);
    removeGroupMember(db, local, "BOB", "ALEX", 10);
    const t = (pid: string) => ({
      principal: { project_id: ME, principal_id: pid },
      attention: "wake",
      reason: "mentioned",
    });
    const body = createdBody("M1", [OWNER, "S1"], ["ALEX", "SPO", "AG1", "AG2", "AG3"].map(t));
    applyPage(db, "L1", G, 1, [full(1, "message.created", "M1", body)], 30);
    const att = (pid: string) => delivery(db, "M1", pid)?.attention ?? null;
    expect(["ALEX", "AG1", "AG2", "SPO", "AG3"].map(att)).toEqual([
      "wake",
      "wake",
      "passive",
      null,
      null,
    ]);
  });

  test("a link from before replicas gets its replica on open", () => {
    const path = join(tempDir(), "projects/ME/project.db");
    const first = createProject(path, ME);
    insertPrincipal(first, person("ALEX"));
    // The link row alone, as a file from before replicas.
    const c = new Database(path);
    c.query(
      `INSERT INTO links(id, peer_project_id, peer_name, peer_url, peer_keys, share_out, share_in,
             allow_dm, state, created_by, created_at, peer_link_id, alias)
           VALUES ('L1', ?1, 'acme', 'https://acme.example', '[]', '[]', ?2, 0, 'active', 'ALEX', 5, 'X', 'acme')`,
    ).run(OWNER, ops());
    c.close();
    expect(groupByName(first, "acme-ops")).toBeNull();
    closeProject(first);
    const db = openProject(path, ME);
    const local = groupByName(db, "acme-ops")?.id ?? "";
    const r = replicaOf(db, local);
    expect([r?.owner_project_id, r?.group_id, r?.link_id]).toEqual([OWNER, OG, "L1"]);
    expect(groupMembers(db, local).some((m) => m.principal_id === "ALEX")).toBe(true);
    // Again: nothing doubles.
    closeProject(db);
    const again = openProject(path, ME);
    expect(replicaGroups(again)).toHaveLength(1);
    closeProject(again);
  });
});
