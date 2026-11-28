/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Retention and what it lets be seen now (hitmeup-store project/retention.rs
// and expiry.rs), on message rows written directly. tests/retention.rs
// itself sends and pins messages: it comes with messages and edits.

import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { read, write } from "../src/conn.ts";
import { eventsAfter } from "../src/project/events.ts";
import { filesReadable, liveNow, messageGoneAt, settle } from "../src/project/expiry.ts";
import { createProject, type ProjectDb, setClock } from "../src/project/index.ts";
import { MESSAGE_COLS, type Message } from "../src/project/message-types.ts";
import { insertPrincipal } from "../src/project/principals.ts";
import {
  DEFAULT_ATTACHMENTS,
  effectiveRetention,
  expireAttachments,
  expiredMessages,
  maySetChatNow,
  projectRetention,
  setChatRetention,
  shortest,
  updateChatRetention,
  updateProjectRetention,
  wouldExpire,
} from "../src/project/retention.ts";
import { tempDir, thrown } from "./support.ts";

const DAY = 86_400_000;
/** The default attachment retention. */
const NINETY_DAYS = 90 * DAY;

function pdb(): ProjectDb {
  const db = createProject(join(tempDir(), "projects/P1/project.db"), "P1");
  insertPrincipal(db, {
    id: "A",
    name: "alex",
    kind: "human",
    account_id: "acc-A",
    role: "owner",
    audit: false,
    about: null,
    created_at: 1,
    paused_at: null,
    removed_at: null,
    roles: [],
  });
  return db;
}

/** A message row in #all at `at`, with `ttl` and a file. */
function message(
  c: Database,
  id: string,
  seq: number,
  at: number,
  ttl: number | null = null,
): void {
  c.query(
    `INSERT INTO messages(id, seq, chat_kind, chat_id, thread_id, sender_id, kind, body, selectors, created_at, expires_at)
     VALUES (?1, ?2, 'group', 'all', ?1, 'A', 'text', 'hi', '{}', ?3, ?4)`,
  ).run(id, seq, at, ttl);
  c.query(
    "INSERT INTO attachments(message_id, idx, name, sha256, generation, size) VALUES (?1, 0, 'f', 'ab', 1, 3)",
  ).run(id);
}

const row = (db: ProjectDb, id: string) =>
  read(db, (c) =>
    c.query<Message, [string]>(`SELECT ${MESSAGE_COLS} FROM messages WHERE id=?1`).get(id),
  );

describe("retention", () => {
  test("defaults, the shortest level, and updates that keep the other field", () => {
    const db = pdb();
    expect(projectRetention(db)).toEqual({ messages: null, attachments: DEFAULT_ATTACHMENTS });
    expect([shortest(null, 5), shortest(7, null), shortest(7, 5), shortest(null, null)]).toEqual([
      5,
      7,
      5,
      null,
    ]);
    setChatRetention(db, "group", "all", { messages_ms: 30 * DAY, attachments_ms: null }, "A", 2);
    expect(effectiveRetention(db, "group", "all")).toEqual({
      messages: 30 * DAY,
      attachments: DEFAULT_ATTACHMENTS,
    });
    expect(updateProjectRetention(db, { messages: 10 * DAY }, () => true)).toEqual({
      messages: 10 * DAY,
      attachments: DEFAULT_ATTACHMENTS,
    });
    expect(effectiveRetention(db, "group", "all").messages).toBe(10 * DAY);
    expect(thrown(() => updateProjectRetention(db, {}, () => false)).kind).toBe("forbidden");
    updateChatRetention(db, "group", "all", { attachments: DAY }, "A", 3, (_c, project, own) => {
      expect(project.messages).toBe(10 * DAY);
      expect(own).toEqual({ messages_ms: 30 * DAY, attachments_ms: DAY });
    });
    expect(effectiveRetention(db, "group", "all").attachments).toBe(DAY);
    expect(read(db, (c) => maySetChatNow(c, "A", "group", "all", true))).toBe(true);
    expect(read(db, (c) => maySetChatNow(c, "NOBODY", "group", "all", true))).toBe(false);
  });
});

describe("what is seen now", () => {
  test("a ttl, the chat's retention and a pin", () => {
    const db = pdb();
    let now = 1_000;
    setClock(db, () => now);
    write(db, (c) => {
      message(c, "M1", 1, 100);
      message(c, "M2", 2, 100, 500);
    });
    const m1 = row(db, "M1");
    const m2 = row(db, "M2");
    if (m1 === null || m2 === null) throw new Error("rows");
    expect([messageGoneAt(db, m1), messageGoneAt(db, m2)]).toEqual([null, 500]);
    expect(settle(db, m2)).toMatchObject({ body: null, deleted_at: 500, deleted_by: "retention" });
    expect(read(db, (c) => [liveNow(c, "M1", now), liveNow(c, "M2", now)])).toEqual([true, false]);
    expect(expiredMessages(db, now, 10)).toEqual(["M2"]);
    expect(wouldExpire(db, "group", "all", now)).toBe(1);
    // A chat retention of 1 day: M1 goes after it, unless pinned.
    setChatRetention(db, "group", "all", { messages_ms: DAY, attachments_ms: null }, "A", 2);
    now = 100 + DAY;
    expect(expiredMessages(db, now, 10)).toEqual(["M1", "M2"]);
    write(db, (c) =>
      c
        .query(
          "INSERT INTO pins(chat_kind, chat_id, message_id, pinned_by, pinned_at) VALUES ('group','all','M1','A',3)",
        )
        .run(),
    );
    expect(expiredMessages(db, now, 10)).toEqual(["M2"]);
    expect(filesReadable(db, m1)).toBe(true);
  });

  test("files expire by their own retention, with one event per message", () => {
    const db = pdb();
    write(db, (c) => message(c, "M1", 1, 100));
    expect(expireAttachments(db, 100 + NINETY_DAYS - 1, 10)).toBe(0);
    expect(expireAttachments(db, 100 + NINETY_DAYS, 10)).toBe(1);
    expect(eventsAfter(db, 0, 10).map((e) => [e.kind, e.audience, e.payload])).toEqual([
      ["message.updated", "group:all", '{"message_id":"M1","attachments":"expired"}'],
    ]);
    expect(expireAttachments(db, 100 + NINETY_DAYS + 1, 10)).toBe(0);
  });
});
