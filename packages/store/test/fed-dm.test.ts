/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// DMs across a link (hitmeup-store tests/fed_dm.rs): recorded only over an
// active link that allows DMs; at the peer a copy names only the DM's other
// member (or our own member, for its accepted submission), never lands
// outside its thread, and a deletion erases it; at the authority every post
// queues its copy.

import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { createAgent } from "../src/project/agents.ts";
import { delivery } from "../src/project/deliveries.ts";
import { recordFedDm } from "../src/project/fed-dm.ts";
import { applyDmCopy } from "../src/project/fed-dm-copy.ts";
import { dmOutboxPending, dmOutboxSent, dmPush } from "../src/project/fed-dm-outbox.ts";
import { NO_IMPORT_LIMITS } from "../src/project/held-wakes.ts";
import { createProject, type ProjectDb } from "../src/project/index.ts";
import { insertLink } from "../src/project/links.ts";
import { message } from "../src/project/message-reads.ts";
import { type NewMessage, sendMessageOnce } from "../src/project/messages.ts";
import { insertPrincipal, principal } from "../src/project/principals.ts";
import { link, ME, person } from "./replica-support.ts";
import { tempDir, thrown } from "./support.ts";

const PEER = "01JPEER0000000000000000000";
const THEM = "01JTHEM0000000000000000000";
const THREAD = "01JTHREAD00000000000000000";

function setup(allowDm: boolean): ProjectDb {
  const db = createProject(join(tempDir(), "projects/ME/project.db"), ME);
  insertPrincipal(db, { ...person("BOB"), account_id: "acc-bob", role: "owner" });
  insertLink(
    db,
    link("[]", "BOB", {
      peer_project_id: PEER,
      peer_name: "shop",
      peer_url: "https://shop.example",
      allow_dm: allowDm,
      alias: "shop",
    }),
  );
  return db;
}

const created = (id: string, sender: readonly [string, string], over: object = {}) => ({
  kind: "created",
  message: {
    id,
    thread_id: id,
    reply_to: null,
    sender: { project_id: sender[0], principal_id: sender[1] },
    kind: "text",
    body: "hey",
    priority: "normal",
    hops: 0,
    created_at: 10,
    ...over,
  },
});

const copy = (db: ProjectDb, pos: number, body: unknown, at = 20) =>
  applyDmCopy(db, "L1", PEER, THREAD, pos, JSON.stringify(body), NO_IMPORT_LIMITS, at);

describe("DMs across a link", () => {
  test("a copy lands only in its DM, from its members", () => {
    const db = setup(true);
    const dm = recordFedDm(
      db,
      "L1",
      "BOB",
      { id: THEM, name: "alex" },
      { project: PEER, thread: THREAD },
      3,
    );
    expect([dm.authority_project_id, dm.local_member]).toEqual([PEER, "BOB"]);
    // From the other member: a copy, waking bob.
    expect(copy(db, 1, created("M1", [PEER, THEM]))).toBe(true);
    expect(delivery(db, "M1", "BOB")?.reason).toBe("dm");
    expect(copy(db, 2, created("M1", [PEER, THEM]))).toBe(false);
    // Anyone else of the peer, or our own member unproven: refused.
    expect(() => copy(db, 3, created("M2", [PEER, "01JSOMEONE0000000000000000"]))).toThrow();
    expect(() => copy(db, 4, created("M3", [ME, "BOB"]))).toThrow();
    // Over another link, or for a DM not recorded: nothing.
    const other = JSON.stringify(created("M4", [PEER, THEM]));
    expect(
      thrown(() => applyDmCopy(db, "L9", PEER, THREAD, 99, other, NO_IMPORT_LIMITS, 21)).kind,
    ).toBe("not_found");
    // A deletion erases the copy.
    expect(copy(db, 5, { kind: "deleted", message_id: "M1" })).toBe(true);
    const m = message(db, "M1");
    expect(m?.deleted_at !== null && m?.body === null).toBe(true);
  });

  test("a reply with no signed sender kind needs an address to wake an agent", () => {
    const db = setup(true);
    const bob = principal(db, "BOB");
    if (bob === null) throw new Error("no bob");
    createAgent(
      db,
      { ...bob, id: "AGENT", name: "agent", kind: "agent", role: "member", account_id: null },
      "acc-bob",
      "BOB",
      2,
    );
    recordFedDm(
      db,
      "L1",
      "AGENT",
      { id: THEM, name: "alex" },
      { project: PEER, thread: THREAD },
      3,
    );
    expect(copy(db, 1, created("M1", [PEER, THEM]))).toBe(true);
    expect(delivery(db, "M1", "AGENT")?.attention).toBe("wake");
    const reply = (id: string, addressed: boolean) =>
      created(id, [PEER, THEM], {
        thread_id: "M1",
        reply_to: "M1",
        ...(addressed ? { addressed: true } : {}),
      });
    expect(copy(db, 2, reply("M2", false))).toBe(true);
    expect(delivery(db, "M2", "AGENT")?.attention).toBe("passive");
    expect(copy(db, 3, reply("M3", true))).toBe(true);
    expect(delivery(db, "M3", "AGENT")?.attention).toBe("wake");
  });

  test("only a link that allows DMs carries one", () => {
    const db = setup(false);
    expect(
      thrown(() => recordFedDm(db, "L1", "BOB", { id: THEM, name: "alex" }, null, 3)).kind,
    ).toBe("forbidden");
  });

  test("the authority queues each post for the peer", () => {
    const db = setup(true);
    const dm = recordFedDm(db, "L1", "BOB", { id: THEM, name: "alex" }, null, 3);
    expect(dm.authority_thread_id).toBe(dm.thread_id);
    const m: NewMessage = {
      id: "M1",
      chat_kind: "dm",
      chat_id: dm.thread_id,
      thread_id: "M1",
      reply_to: null,
      sender_id: "BOB",
      kind: "text",
      body: "hi",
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
    };
    const caps = { fanout: 10, inbox_wake: 10, urgent_reserve: 0, sender_rate: null };
    sendMessageOnce(db, m, [], [], caps, null, () => "");
    const pending = dmOutboxPending(db, 10, 11);
    expect(pending).toHaveLength(1);
    const p = pending[0];
    if (p === undefined) throw new Error("no entry");
    expect([p.thread_id, p.message_id, p.kind]).toEqual([dm.thread_id, "M1", "created"]);
    const push = JSON.parse(dmPush(db, p, 11) ?? "null");
    expect([push.to, push.member.id, push.entry.message.sender.principal_id]).toEqual([
      THEM,
      "BOB",
      "BOB",
    ]);
    dmOutboxSent(db, p.pos, 11);
    expect(dmOutboxPending(db, 10, 11)).toEqual([]);
  });
});
