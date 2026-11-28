/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// DM copies across a link, in order (hitmeup-store tests/fed_dm_order.rs):
// entries apply by their authority's position, so a late creation never
// shows a message erased before it; an id again must say the same; ancestry
// is kept as the authority said; two opens at once are two conversations;
// an imported DM wakes by the recipient's policy; the authority exports only
// live messages with their expiry, per DM in order, and drops what a revoked
// link no longer carries.

import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { editAgent } from "../src/project/agent-admin.ts";
import { createAgent } from "../src/project/agents.ts";
import { delivery } from "../src/project/deliveries.ts";
import { recordFedDm } from "../src/project/fed-dm.ts";
import { applyDmCopy } from "../src/project/fed-dm-copy.ts";
import {
  dmOutboxDropInactive,
  dmOutboxFailed,
  dmOutboxPending,
  dmOutboxSent,
  dmPush,
} from "../src/project/fed-dm-outbox.ts";
import { NO_IMPORT_LIMITS } from "../src/project/held-wakes.ts";
import { createProject, type ProjectDb } from "../src/project/index.ts";
import { insertLink } from "../src/project/links.ts";
import { dmParticipants, message } from "../src/project/message-reads.ts";
import { sendMessageOnce } from "../src/project/messages.ts";
import { insertPrincipal } from "../src/project/principals.ts";
import { link, ME, person } from "./replica-support.ts";
import { tempDir } from "./support.ts";

const PEER = "01JPEER0000000000000000000";
const THEM = "01JTHEM0000000000000000000";
const THREAD = "01JTHREAD00000000000000000";

function setup(): { db: ProjectDb; path: string } {
  const path = join(tempDir(), "projects/ME/project.db");
  const db = createProject(path, ME);
  insertPrincipal(db, { ...person("BOB"), role: "owner" });
  insertLink(
    db,
    link("[]", "BOB", {
      peer_project_id: PEER,
      peer_name: "shop",
      peer_url: "https://shop.example",
      allow_dm: true,
      alias: "shop",
    }),
  );
  return { db, path };
}

const created = (id: string, text: string, replyTo: string | null = null) =>
  JSON.stringify({
    kind: "created",
    message: {
      id,
      thread_id: replyTo ?? id,
      reply_to: replyTo,
      sender: { project_id: PEER, principal_id: THEM },
      kind: "text",
      body: text,
      priority: "normal",
      hops: 0,
      created_at: 10,
    },
  });
const deleted = (id: string) => JSON.stringify({ kind: "deleted", message_id: id });

/** `member`'s DM kept by the peer (its thread `thread`). */
const dm = (db: ProjectDb, member: string, thread: string) =>
  recordFedDm(db, "L1", member, { id: THEM, name: "alex" }, { project: PEER, thread }, 3);

const apply = (db: ProjectDb, thread: string, pos: number, body: string) =>
  applyDmCopy(db, "L1", PEER, thread, pos, body, NO_IMPORT_LIMITS, 20);

function send(db: ProjectDb, thread: string, id: string, expiresAt: number | null): void {
  const m = {
    id,
    chat_kind: "dm",
    chat_id: thread,
    thread_id: id,
    reply_to: null,
    sender_id: "BOB",
    kind: "text",
    body: `body ${id}`,
    selectors: "{}",
    refs: null,
    hops: 0,
    priority: "normal",
    deliver_by: null,
    created_at: 10,
    session_id: null,
    attachments: [],
    expires_at: expiresAt,
    collect_until: null,
    remote_targets: [],
    directory: null,
    authority: null,
  };
  sendMessageOnce(
    db,
    m,
    [],
    [],
    { fanout: 10, inbox_wake: 10, urgent_reserve: 0, sender_rate: null },
    null,
    () => "",
  );
}

describe("DM copies in order", () => {
  test("a late creation never shows a message erased before it", () => {
    const { db } = setup();
    dm(db, "BOB", THREAD);
    // The deletion (position 2) wins the race with its creation (1).
    expect(apply(db, THREAD, 2, deleted("M1"))).toBe(true);
    expect(apply(db, THREAD, 1, created("M1", "secret"))).toBe(false);
    expect(message(db, "M1")).toBeNull();
    // Even under a newer position the erased message stays erased.
    expect(apply(db, THREAD, 3, created("M1", "secret"))).toBe(false);
    expect(message(db, "M1")).toBeNull();
    // A repeated push changes nothing.
    expect(apply(db, THREAD, 4, created("M2", "hi"))).toBe(true);
    expect(apply(db, THREAD, 4, created("M2", "hi"))).toBe(false);
  });

  test("an id again must say the same", () => {
    const { db } = setup();
    dm(db, "BOB", THREAD);
    expect(apply(db, THREAD, 1, created("M1", "safe"))).toBe(true);
    expect(apply(db, THREAD, 2, created("M1", "safe"))).toBe(false);
    expect(() => apply(db, THREAD, 3, created("M1", "evil"))).toThrow();
    expect(message(db, "M1")?.body).toBe("safe");
  });

  test("ancestry is kept as the authority said", () => {
    const { db } = setup();
    dm(db, "BOB", THREAD);
    // M1 never came (erased there before its push): M2 still replies to it.
    expect(apply(db, THREAD, 2, created("M2", "re", "M1"))).toBe(true);
    const m2 = message(db, "M2");
    expect([m2?.reply_to, m2?.thread_id]).toEqual(["M1", "M1"]);
  });

  test("opening at once on both sides makes two conversations", () => {
    const { db } = setup();
    const ours = recordFedDm(db, "L1", "BOB", { id: THEM, name: "alex" }, null, 3);
    const theirs = recordFedDm(
      db,
      "L1",
      "BOB",
      { id: THEM, name: "alex" },
      { project: PEER, thread: THREAD },
      4,
    );
    expect(ours.thread_id).not.toBe(theirs.thread_id);
    expect(theirs.authority_project_id).toBe(PEER);
    expect(apply(db, THREAD, 1, created("M1", "hi"))).toBe(true);
    expect(message(db, "M1")?.chat_id).toBe(theirs.thread_id);
    const members = dmParticipants(db, theirs.thread_id) ?? [];
    expect(members).toHaveLength(2);
    expect(members).toContain("BOB");
  });

  test("an imported DM wakes by the recipient's own policy", () => {
    const { db, path } = setup();
    insertPrincipal(db, person("CAROL"));
    const agent = (id: string, acc: string, owner: string) =>
      createAgent(db, { ...person(id, "agent"), account_id: null }, acc, owner, 7);
    agent("FREE", "acc-BOB", "BOB");
    agent("OWNERONLY", "acc-BOB", "BOB");
    agent("ORPHAN", "acc-CAROL", "CAROL");
    editAgent(db, "BOB", "OWNERONLY", { wake_from: ["owner"] }, null, null, 8);
    const c = new Database(path);
    c.run("UPDATE principals SET removed_at=9 WHERE id='CAROL'");
    c.close();
    ["FREE", "OWNERONLY", "ORPHAN"].forEach((who, i) => {
      const thread = `01JTHREAD0000000000000000${i}`;
      dm(db, who, thread);
      expect(apply(db, thread, 1, created(`M${i}`, "go"))).toBe(true);
    });
    const att = (m: string, p: string) => delivery(db, m, p)?.attention;
    expect([att("M0", "FREE"), att("M1", "OWNERONLY"), att("M2", "ORPHAN")]).toEqual([
      "wake",
      "passive",
      "passive",
    ]);
  });

  test("the authority exports live messages in order and drops a revoked link's work", () => {
    const { db, path } = setup();
    const t = recordFedDm(db, "L1", "BOB", { id: THEM, name: "alex" }, null, 3).thread_id;
    send(db, t, "M1", 1_000);
    send(db, t, "M2", null);
    // Only the DM's first entry is due; the next waits for it.
    const pending = dmOutboxPending(db, 10, 500);
    expect(pending.map((p) => [p.message_id, p.kind])).toEqual([["M1", "created"]]);
    const p1 = pending[0]?.pos ?? 0;
    // While live it carries its expiry; past it, nothing is exported.
    const entry = { pos: p1, thread_id: t, message_id: "M1", kind: "created" };
    const push = JSON.parse(dmPush(db, entry, 500) ?? "null");
    expect([push.pos, push.entry.message.expires_at]).toEqual([p1, 1_000]);
    expect(dmPush(db, entry, 1_000)).toBeNull();
    // A failure waits; then M1 goes, then M2.
    dmOutboxFailed(db, p1, "503", 60_000, 500);
    expect(dmOutboxPending(db, 10, 501)).toEqual([]);
    dmOutboxSent(db, p1, 60_600);
    expect(dmOutboxPending(db, 10, 60_600)[0]?.message_id).toBe("M2");
    // The link is revoked: its work is dropped.
    const c = new Database(path);
    c.run("UPDATE links SET state='revoked' WHERE id='L1'");
    c.close();
    expect(dmOutboxDropInactive(db, 70_000)).toBe(1);
    expect(dmOutboxPending(db, 10, 70_000)).toEqual([]);
  });
});
