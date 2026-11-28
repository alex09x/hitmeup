/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Edits, tombstones, pins and traces (hitmeup-store tests/edits.rs), and
// retention with real sends and pins (tests/retention.rs). The policy race
// is the other writer's commit between the cleanup's selection and its
// delete: one thread, the same rule (the delete decides in its own
// transaction).

import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { inbox, markDelivery } from "../src/project/deliveries.ts";
import {
  deleteMessage,
  editMessage,
  expireMessage,
  pins,
  revisionCount,
  rfc3339,
  setPinned,
  tombstone,
  trace,
} from "../src/project/edits.ts";
import { eventsAfter, lastEventSeq } from "../src/project/events.ts";
import { isPinned } from "../src/project/expiry.ts";
import { createProject, type ProjectDb } from "../src/project/index.ts";
import { takeDelivery } from "../src/project/lease-ops.ts";
import { message } from "../src/project/message-reads.ts";
import { type NewMessage, sendMessage } from "../src/project/messages.ts";
import { insertPrincipal, type Principal } from "../src/project/principals.ts";
import {
  chatRetention,
  effectiveRetention,
  expiredMessages,
  projectRetention,
  setChatRetention,
  setProjectRetention,
  updateChatRetention,
  updateProjectRetention,
  wouldExpire,
} from "../src/project/retention.ts";
import { tempDir, thrown } from "./support.ts";

const DAY = 86_400_000;
const T0 = 1_000_000;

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

const msg = (id: string, chat: string, at: number, over: Partial<NewMessage> = {}): NewMessage => ({
  id,
  chat_kind: "group",
  chat_id: chat,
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

function pdb(): { db: ProjectDb; path: string } {
  const path = join(tempDir(), "project.db");
  const db = createProject(path, "P1");
  insertPrincipal(db, person("A"));
  insertPrincipal(db, person("B"));
  return { db, path };
}

/** A DM from A to B ("M1"), with B's wake delivery. */
function dm(): { db: ProjectDb; path: string } {
  const p = pdb();
  sendMessage(
    p.db,
    msg("M1", "T1", 10, { chat_kind: "dm", body: "first" }),
    [],
    [{ principal_id: "B", attention: "wake", reason: "dm" }],
  );
  return p;
}

/** The cleanup of one project, as the server runs it: how many it deleted. */
const cleanup = (db: ProjectDb, now: number) =>
  expiredMessages(db, now, 500).filter((id) => expireMessage(db, id, now)).length;

const gone = (db: ProjectDb, id: string) => {
  const m = message(db, id);
  return m !== null && m.deleted_at !== null && m.body === null;
};

describe("edits, tombstones, pins and traces", () => {
  test("edits keep revisions and write an event", () => {
    const { db } = dm();
    const before = lastEventSeq(db);
    editMessage(db, "M1", "second", 20);
    editMessage(db, "M1", "third", 30);
    const m = message(db, "M1");
    expect([m?.body, m?.edited_at]).toEqual(["third", 30]);
    expect(revisionCount(db, "M1")).toBe(3);
    expect(eventsAfter(db, before, 10).filter((e) => e.kind === "message.edited")).toHaveLength(2);
    expect(thrown(() => editMessage(db, "NOPE", "x", 31)).kind).toBe("not_found");
  });

  test("a tombstone erases the body and retires deliveries", () => {
    const { db } = dm();
    editMessage(db, "M1", "secret v2", 20);
    expect(setPinned(db, "M1", true, "A", 21)).toBe(true);
    deleteMessage(db, "M1", "A", 30);
    const m = message(db, "M1");
    expect([m?.body, m?.deleted_at, m?.deleted_by]).toEqual([null, 30, "A"]);
    expect(revisionCount(db, "M1")).toBe(0);
    expect(isPinned(db, "M1")).toBe(false);
    expect(trace(db, "M1", 0)[0]?.retired).toBe("deleted");
    expect(
      inbox(db, "B", { unacked: true, attention: null, limit: 10, before: null, active_at: null }),
    ).toEqual([]);
    for (const f of [
      () => editMessage(db, "M1", "x", 31),
      () => deleteMessage(db, "M1", "A", 31),
      () => setPinned(db, "M1", true, "A", 31),
    ]) {
      expect(thrown(f).kind).toBe("not_found");
    }
  });

  test("pins are idempotent and listed newest first", () => {
    const { db } = dm();
    const before = lastEventSeq(db);
    expect(setPinned(db, "M1", true, "B", 20)).toBe(true);
    expect(setPinned(db, "M1", true, "A", 21)).toBe(false);
    const p = pins(db, "dm", "T1");
    expect([p.length, p[0]?.pinned_by]).toEqual([1, "B"]);
    expect(setPinned(db, "M1", false, "A", 22)).toBe(true);
    expect(setPinned(db, "M1", false, "A", 23)).toBe(false);
    expect(eventsAfter(db, before, 10).filter((e) => e.kind === "message.pinned")).toHaveLength(2);
  });

  test("a policy extension committed before the cleanup's delete wins", () => {
    const { db, path } = dm();
    setProjectRetention(db, { messages: 1_000, attachments: null });
    const now = 5_000;
    expect(expiredMessages(db, now, 10)).toHaveLength(1);
    // Another writer extends the policy to forever after the selection.
    const other = new Database(path);
    other.run("UPDATE meta SET value='forever' WHERE key='retention.messages'");
    other.close();
    expect(expireMessage(db, "M1", now)).toBe(false);
    expect(message(db, "M1")?.deleted_at).toBeNull();
  });

  test("a message past its retention takes no mutation", () => {
    const { db } = dm();
    setProjectRetention(db, { messages: 1_000, attachments: null });
    const now = 5_000;
    expect(thrown(() => editMessage(db, "M1", "changed", now)).kind).toBe("not_found");
    expect(thrown(() => setPinned(db, "M1", true, "A", now)).kind).toBe("not_found");
    expect(thrown(() => takeDelivery(db, "M1", "B", "S1", now)).kind).toBe("not_found");
    const d = markDelivery(db, "M1", "B", "acked", "S1", now);
    expect([d.state, d.handled_by, d.taken_by]).toEqual(["acked", null, null]);
    expect(message(db, "M1")?.edited_at).toBeNull();
    expect(isPinned(db, "M1")).toBe(false);
    // While it was live, the same call works.
    editMessage(db, "M1", "changed", 500);
  });

  test("a tombstone says who and when, in RFC 3339", () => {
    expect(rfc3339(0)).toBe("1970-01-01T00:00:00.000Z");
    expect(rfc3339(1_795_846_720_805)).toBe(new Date(1_795_846_720_805).toISOString());
    expect(rfc3339(-1)).toBe("1969-12-31T23:59:59.999Z");
    expect(tombstone('a"b\\c', 0)).toBe('{"by":"a\\"b\\\\c","at":"1970-01-01T00:00:00.000Z"}');
  });
});

describe("retention with sends and pins", () => {
  test("a chat retention removes its old messages, except pins, once", () => {
    const { db } = pdb();
    setChatRetention(db, "group", "G1", { messages_ms: DAY, attachments_ms: null }, "A", T0);
    sendMessage(db, msg("old", "G1", T0), [], []);
    sendMessage(db, msg("pinned", "G1", T0), [], []);
    setPinned(db, "pinned", true, "A", T0);
    sendMessage(db, msg("reply", "G1", T0, { thread_id: "old", reply_to: "old" }), [], []);
    sendMessage(db, msg("elsewhere", "G2", T0), [], []);
    expect(cleanup(db, T0 + DAY - 1)).toBe(0);
    const now = T0 + DAY + 1;
    expect(wouldExpire(db, "group", "G1", now)).toBe(2);
    expect(cleanup(db, now)).toBe(2);
    expect(gone(db, "old") && gone(db, "reply")).toBe(true);
    expect(message(db, "old")?.deleted_by).toBe("retention");
    expect(gone(db, "pinned") || gone(db, "elsewhere")).toBe(false);
    expect(cleanup(db, now)).toBe(0);
  });

  test("a ttl wins over a pin and counts in what will be removed", () => {
    const { db } = pdb();
    sendMessage(db, msg("short", "G1", T0, { expires_at: T0 + 3_600_000 }), [], []);
    setPinned(db, "short", true, "A", T0);
    const now = T0 + 3_600_001;
    expect(wouldExpire(db, "group", "G1", now)).toBe(1);
    expect(cleanup(db, now)).toBe(1);
    expect(gone(db, "short")).toBe(true);
  });

  test("a pin made after the selection wins, and a pin never revives", () => {
    const { db } = pdb();
    setChatRetention(db, "group", "G1", { messages_ms: DAY, attachments_ms: null }, "A", T0);
    sendMessage(db, msg("runbook", "G1", T0), [], []);
    const now = T0 + DAY + 1;
    expect(expiredMessages(db, now, 10)).toEqual(["runbook"]);
    setPinned(db, "runbook", true, "A", now - 2);
    expect(expireMessage(db, "runbook", now)).toBe(false);
    expect(gone(db, "runbook")).toBe(false);
    sendMessage(db, msg("old", "G1", now), [], []);
    expect(thrown(() => setPinned(db, "old", true, "A", now + DAY + 1)).kind).toBe("not_found");
  });

  test("an expired message keeps no refs in the store", () => {
    const { db } = pdb();
    setChatRetention(db, "group", "G1", { messages_ms: DAY, attachments_ms: null }, "A", T0);
    const secret = '[{"type":"url","url":"https://ci.example/run?token=s3cret"}]';
    sendMessage(db, msg("run", "G1", T0, { refs: secret }), [], []);
    expect(cleanup(db, T0 + DAY + 1)).toBe(1);
    const m = message(db, "run");
    expect([m?.refs, m?.body]).toEqual([null, null]);
  });

  test("the shorter of chat and project wins, and updates keep other fields", () => {
    const { db } = pdb();
    expect(projectRetention(db)).toEqual({ messages: null, attachments: 90 * DAY });
    updateProjectRetention(db, { messages: 30 * DAY }, () => true);
    expect(updateProjectRetention(db, { attachments: 7 * DAY }, () => true)).toEqual({
      messages: 30 * DAY,
      attachments: 7 * DAY,
    });
    setChatRetention(db, "group", "G1", { messages_ms: null, attachments_ms: 20 * DAY }, "A", T0);
    updateChatRetention(db, "group", "G1", { messages: 14 * DAY }, "A", T0, () => {});
    expect(chatRetention(db, "group", "G1")).toEqual({
      messages_ms: 14 * DAY,
      attachments_ms: 20 * DAY,
    });
    expect(effectiveRetention(db, "group", "G1")).toEqual({
      messages: 14 * DAY,
      attachments: 7 * DAY,
    });
    updateChatRetention(db, "group", "G1", { attachments: null }, "A", T0, () => {});
    expect(effectiveRetention(db, "group", "G1").attachments).toBe(7 * DAY);
    const refuse = () => {
      throw new Error("forbidden");
    };
    expect(() =>
      updateChatRetention(db, "group", "G1", { messages: DAY }, "A", T0, refuse),
    ).toThrow();
    expect(chatRetention(db, "group", "G1").messages_ms).toBe(14 * DAY);
    expect(thrown(() => updateProjectRetention(db, { messages: DAY }, () => false)).kind).toBe(
      "forbidden",
    );
    expect(projectRetention(db).messages).toBe(30 * DAY);
  });
});
