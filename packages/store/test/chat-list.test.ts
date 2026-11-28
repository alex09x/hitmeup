/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A member's chat list (project/chat_list.rs, chat_threads.rs): the v52
// index of DM members (the module's own Rust test), and the reads the list
// is made of, each behind the one live rule and the caller's floor.

import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { open } from "../src/conn.ts";
import * as migrate from "../src/migrate.ts";
import {
  dmThreadsOf,
  lastVisible,
  openWakesIn,
  readableChatPage,
  seatOf,
  seatsOf,
  unreadIn,
} from "../src/project/chat-list.ts";
import { chatThreadStats, chatWorkThreads } from "../src/project/chat-threads.ts";
import { deleteMessage } from "../src/project/edits.ts";
import { createGroup } from "../src/project/groups.ts";
import {
  closeProject,
  createProject,
  openProject,
  type ProjectDb,
  setClock,
} from "../src/project/index.ts";
import { dmThread } from "../src/project/message-reads.ts";
import { type NewMessage, sendMessage } from "../src/project/messages.ts";
import { insertPrincipal, type Principal } from "../src/project/principals.ts";
import { PROJECT } from "../src/schema/index.ts";
import { tempDir } from "./support.ts";

const person = (id: string): Principal => ({
  id,
  name: id.toLowerCase(),
  kind: "human",
  account_id: `acc-${id}`,
  role: "member",
  audit: false,
  about: null,
  created_at: 1,
  paused_at: null,
  removed_at: null,
  roles: [],
});

const msg = (id: string, at: number, over: Partial<NewMessage> = {}): NewMessage => ({
  id,
  chat_kind: "group",
  chat_id: "G1",
  thread_id: id,
  reply_to: null,
  sender_id: "A",
  kind: "text",
  body: `body of ${id}`,
  selectors: "{}",
  refs: null,
  hops: 0,
  priority: "normal",
  deliver_by: null,
  created_at: at,
  session_id: null,
  attachments: [],
  expires_at: null,
  collect_until: null,
  remote_targets: [],
  directory: null,
  authority: null,
  ...over,
});

const G1 = { kind: "group", id: "G1" };

/** A and B in group G1 (A its admin). */
function team(): ProjectDb {
  const db = createProject(join(tempDir(), "project.db"), "P1");
  insertPrincipal(db, person("A"));
  insertPrincipal(db, person("B"));
  createGroup(
    db,
    {
      id: "G1",
      name: "ops",
      history: "all",
      pins: "members",
      created_by: "A",
      created_at: 1,
      archived_at: null,
    },
    [
      ["A", "admin"],
      ["B", "member"],
    ],
  );
  return db;
}

const wake = (to: string) => [{ principal_id: to, attention: "wake", reason: "mention" }];

describe("chat list", () => {
  test("v52 indexes the DM threads there were, tagged or not", () => {
    const path = join(tempDir(), "project.db");
    const c = open(path);
    const before = PROJECT.findIndex((m) => m[0] === 52);
    migrate.run(c, path, PROJECT.slice(0, before));
    c.run(`INSERT INTO meta(key, value) VALUES('project_id', 'P1');
           INSERT INTO dm_threads(id, participants, created_at) VALUES
             ('T1', '["A","B"]', 1),
             ('T2', '["A","C"]#P9/remote-thread', 2),
             ('T3', '["B","C"]', 3);`);
    c.close();
    const db = openProject(path, "P1");
    expect(dmThreadsOf(db, "A")).toEqual(["T1", "T2"]);
    expect(dmThreadsOf(db, "C")).toEqual(["T2", "T3"]);
    expect(dmThreadsOf(db, "Z")).toEqual([]);
    // A new thread is indexed when it is made.
    const t = dmThread(db, ["A", "Z"], 4);
    expect(dmThreadsOf(db, "Z")).toEqual([t]);
    closeProject(db);
  });

  test("seats are a principal's own", () => {
    const db = team();
    expect(seatOf(db, "G1", "B")?.role).toBe("member");
    expect(seatOf(db, "G1", "Z")).toBeNull();
    expect(seatsOf(db, "A").map((s) => [s.group_id, s.seat.role])).toEqual([["G1", "admin"]]);
  });

  test("the newest visible message skips deleted and expired ones, and respects the floor", () => {
    const db = team();
    setClock(db, () => 1_000);
    sendMessage(db, msg("M1", 10), [], []);
    sendMessage(db, msg("M2", 20), [], []);
    sendMessage(db, msg("M3", 30, { expires_at: 500 }), [], []);
    const m2 = lastVisible(db, G1, 0);
    expect(m2?.id).toBe("M2");
    deleteMessage(db, "M2", "A", 40);
    expect(lastVisible(db, G1, 0)?.id).toBe("M1");
    // Above the seq of M1 nothing is visible any more.
    expect(lastVisible(db, G1, m2?.seq ?? 0)).toBeNull();
    expect(readableChatPage(db, G1, 0, null, 10).map((m) => m.id)).toEqual(["M1", "M2", "M3"]);
  });

  test("open wakes and unread counts stop past the cap, and one's own aren't unread", () => {
    const db = team();
    setClock(db, () => 1_000);
    for (const id of ["W1", "W2", "W3"]) sendMessage(db, msg(id, 10), [], wake("B"));
    sendMessage(
      db,
      msg("OWN", 10, { sender_id: "B" }),
      [],
      [{ principal_id: "B", attention: "passive", reason: null }],
    );
    expect(openWakesIn(db, "B", G1, 0, 10)).toBe(3);
    expect(openWakesIn(db, "B", G1, 0, 1)).toBe(2);
    expect(unreadIn(db, "B", G1, 0, 10)).toBe(3);
    expect(openWakesIn(db, "A", G1, 0, 10)).toBe(0);
  });

  test("thread stats count live replies per named root", () => {
    const db = team();
    setClock(db, () => 1_000);
    sendMessage(db, msg("R", 10), [], []);
    sendMessage(db, msg("R1", 20, { thread_id: "R", reply_to: "R" }), [], []);
    sendMessage(db, msg("R2", 30, { thread_id: "R", reply_to: "R" }), [], []);
    deleteMessage(db, "R2", "A", 40);
    const stats = chatThreadStats(db, G1, 0, ["R", "NONE"]);
    expect(stats.get("R")).toEqual({ replies: 1, updates: 1, last: 20, root_live: true });
    expect(stats.has("NONE")).toBe(false);
    expect(chatThreadStats(db, G1, 0, []).size).toBe(0);
    expect(chatWorkThreads(db, "G1", 0, ["R"]).size).toBe(0);
  });
});
