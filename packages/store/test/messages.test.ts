/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Sending and reading messages (hitmeup-store project/messages.rs):
// tests/send.rs (the inbox read through the delivery rows until deliveries
// are ported), the send test of tests/directory_log.rs, and the send checks.
// tests/send_rules.rs needs agents, proposals and replica imports.

import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { read } from "../src/conn.ts";
import { lastEventSeq } from "../src/project/events.ts";
import { directoryRev } from "../src/project/group-directory.ts";
import { createGroup, putGroupMember } from "../src/project/groups.ts";
import { createProject, type ProjectDb, setClock } from "../src/project/index.ts";
import { insertLink } from "../src/project/links.ts";
import {
  attachments,
  chatMessages,
  dmParticipants,
  dmThread,
  findDmThread,
  mentionsOf,
  message,
  parseList,
  threadMessages,
} from "../src/project/message-reads.ts";
import type { Recipient } from "../src/project/message-types.ts";
import {
  type NewMessage,
  type SendLimits,
  sendMessage,
  sendMessageOnce,
} from "../src/project/messages.ts";
import { insertPrincipal, type Principal, updateMember } from "../src/project/principals.ts";
import { tempDir, thrown } from "./support.ts";

const person = (id: string, role = "member"): Principal => ({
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

const msg = (id: string, over: Partial<NewMessage> = {}): NewMessage => ({
  id,
  chat_kind: "group",
  chat_id: "P1",
  thread_id: id,
  reply_to: null,
  sender_id: "A",
  kind: "text",
  body: "hello",
  selectors: "{}",
  refs: null,
  hops: 0,
  priority: "normal",
  deliver_by: null,
  created_at: 10,
  session_id: null,
  attachments: [],
  expires_at: null,
  collect_until: null,
  remote_targets: [],
  directory: null,
  authority: null,
  ...over,
});

const caps: SendLimits = { fanout: 10, inbox_wake: 10, urgent_reserve: 0, sender_rate: null };
const wake = (id: string, reason = "dm"): Recipient => ({
  principal_id: id,
  attention: "wake",
  reason,
});

function pdb(): ProjectDb {
  const db = createProject(join(tempDir(), "projects/P1/project.db"), "P1");
  insertPrincipal(db, person("A", "owner"));
  insertPrincipal(db, person("B"));
  return db;
}

const deliveries = (db: ProjectDb, to: string) =>
  read(
    db,
    (c) =>
      c
        .query<{ n: number }, [string]>(
          "SELECT COUNT(*) AS n FROM deliveries WHERE recipient_id=?1",
        )
        .get(to)?.n ?? 0,
  );

describe("sending", () => {
  test("a failed or empty reply leaves nothing behind", () => {
    const db = pdb();
    const op = {
      principal: "A",
      endpoint: "POST /v1/projects/P1/messages",
      key: "k1",
      digest: new Uint8Array(32).fill(1),
      status: 201,
      response: "",
      expires_at: 1_000_000,
    };
    const before = lastEventSeq(db);
    const failing = () => {
      throw new Error("render failed");
    };
    for (const render of [failing, () => ""]) {
      expect(() => sendMessageOnce(db, msg("M1"), [], [wake("B")], caps, op, render)).toThrow();
      expect(message(db, "M1")).toBeNull();
      expect(lastEventSeq(db)).toBe(before);
      expect(deliveries(db, "B")).toBe(0);
    }
    // No operation record either: the same key now sends for real.
    const done = sendMessageOnce(db, msg("M1"), [], [wake("B")], caps, op, (s) => `{"seq":${s}}`);
    expect("done" in done).toBe(true);
    expect(sendMessageOnce(db, msg("M1"), [], [wake("B")], caps, op, () => "x")).toEqual({
      replayed: { status: 201, response: `{"seq":${"done" in done ? done.done : 0}}` },
    });
  });

  test("the message, its mentions and deliveries are stored; reads apply expiry", () => {
    const db = pdb();
    let now = 20;
    setClock(db, () => now);
    const seq = sendMessage(
      db,
      msg("M1", { expires_at: 50 }),
      [{ kind: "principal", target: "B", resolved: ["B"] }],
      [wake("B", "mentioned")],
    );
    expect(message(db, "M1")).toMatchObject({ seq, body: "hello", sender_id: "A" });
    expect(mentionsOf(db, "M1")).toEqual([{ kind: "principal", target: "B", resolved: ["B"] }]);
    expect(deliveries(db, "B")).toBe(1);
    sendMessage(db, msg("M2", { thread_id: "M1", reply_to: "M1", created_at: 11 }), [], []);
    expect(threadMessages(db, "M1").map((m) => m.id)).toEqual(["M1", "M2"]);
    expect(chatMessages(db, "group", "P1", null, 1).map((m) => m.id)).toEqual(["M2"]);
    expect(attachments(db, "M1")).toEqual([]);
    // Past its ttl it reads as a tombstone by retention.
    now = 50;
    expect(message(db, "M1")).toMatchObject({
      body: null,
      deleted_at: 50,
      deleted_by: "retention",
    });
  });

  test("limits: fan-out, a full inbox, a missing file", () => {
    const db = pdb();
    const one = { ...caps, fanout: 1, inbox_wake: 1 };
    expect(
      thrown(() => sendMessageOnce(db, msg("M1"), [], [wake("A"), wake("B")], one, null, () => ""))
        .detail,
    ).toEqual({
      kind: "fanout_exceeded",
      limit: 1,
    });
    sendMessageOnce(db, msg("M2"), [], [wake("B")], one, null, () => "");
    expect(
      thrown(() => sendMessageOnce(db, msg("M3"), [], [wake("B")], one, null, () => "")).detail,
    ).toEqual({
      kind: "inbox_full",
      recipient: "B",
    });
    // An urgent message has the reserve.
    sendMessageOnce(
      db,
      msg("M4", { priority: "urgent" }),
      [],
      [wake("B")],
      { ...one, urgent_reserve: 1 },
      null,
      () => "",
    );
    const file = { name: "f.txt", sha256: "ab", source: null };
    expect(thrown(() => sendMessage(db, msg("M5", { attachments: [file] }), [], [])).kind).toBe(
      "blob_gone",
    );
  });

  test("DM threads: one per set of people", () => {
    const db = pdb();
    expect(thrown(() => dmThread(db, ["A", "A"], 1)).kind).toBe("invalid");
    const t = dmThread(db, ["B", "A"], 1);
    expect(dmThread(db, ["A", "B", "A"], 2)).toBe(t);
    expect(findDmThread(db, ["A", "B"])).toBe(t);
    expect(findDmThread(db, ["A", "C"])).toBeNull();
    expect(dmParticipants(db, t)).toEqual(["A", "B"]);
    expect(parseList('["X","Y"]#P2/T9')).toEqual(["X", "Y"]);
  });
});

describe("a shared group's directory and a send", () => {
  test("a send resolved against an older directory is refused", () => {
    const db = pdb();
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
      [["A", "admin"]],
    );
    insertLink(db, {
      id: "L1",
      peer_project_id: "01JPEER0000000000000000000",
      peer_name: "home",
      peer_url: "https://home.example",
      peer_keys: "[]",
      share_out: '[{"id":"G1","name":"ops"}]',
      share_in: "[]",
      allow_dm: false,
      state: "active",
      created_by: "A",
      created_at: 2,
      revoked_at: null,
      peer_link_id: "01JB1NK0000000000000000000",
      alias: "home",
    });
    putGroupMember(db, "G1", "B", "member", "A", 10);
    const rev = directoryRev(db, "G1", 11);
    expect(rev).not.toBeNull();
    // Bob's roles change between resolving and committing.
    updateMember(db, "A", "B", null, ["developer"], 12);
    const inG1 = (id: string, directory: string | null) =>
      msg(id, { chat_id: "G1", body: "%developer go", created_at: 20, directory });
    expect(
      thrown(() => sendMessageOnce(db, inG1("M1", rev), [], [], caps, null, () => "")).kind,
    ).toBe("directory_changed");
    expect(message(db, "M1")).toBeNull();
    sendMessageOnce(db, inG1("M2", directoryRev(db, "G1", 21)), [], [], caps, null, () => "");
    expect(message(db, "M2")).not.toBeNull();
  });
});
