/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Collections, `ask --collect` (hitmeup-store tests/collections.rs): frozen
// respondents, one slot each (the latest answer wins), late replies change
// nothing, and a close happens exactly once, also when the database is
// opened again.

import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { closeDueCollections, collection } from "../src/project/collections.ts";
import { delivery, markDelivery } from "../src/project/deliveries.ts";
import { deleteMessage } from "../src/project/edits.ts";
import { closeProject, createProject, openProject, type ProjectDb } from "../src/project/index.ts";
import { message } from "../src/project/message-reads.ts";
import type { Recipient } from "../src/project/message-types.ts";
import { type NewMessage, sendMessage } from "../src/project/messages.ts";
import { insertPrincipal } from "../src/project/principals.ts";
import { person } from "./replica-support.ts";
import { tempDir } from "./support.ts";

const msg = (
  id: string,
  from: string,
  replyTo: string | null,
  at: number,
  over: Partial<NewMessage> = {},
): NewMessage => ({
  id,
  chat_kind: "group",
  chat_id: "G",
  thread_id: "Q",
  reply_to: replyTo,
  sender_id: from,
  kind: "text",
  body: `${id} body`,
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

const to = (id: string, attention: string): Recipient => ({
  principal_id: id,
  attention,
  reason: "mentioned",
});

function pdb(path: string, people: string[]): ProjectDb {
  const db = createProject(path, "P1");
  for (const p of people) insertPrincipal(db, { ...person(p), role: "member" });
  return db;
}

const outcomes = (db: ProjectDb, key: string) =>
  collection(db, key)?.respondents.map((r) => r.outcome);

describe("collections", () => {
  test("a collection closes once, with one slot per respondent", () => {
    const path = join(tempDir(), "project.db");
    const db = pdb(path, ["A", "B", "C", "D", "E"]);
    // B, C, D are woken: the respondents. E only sees it (passive).
    sendMessage(
      db,
      msg("Q", "A", null, 10, { collect_until: 100 }),
      [],
      [to("B", "wake"), to("C", "wake"), to("D", "wake"), to("E", "passive")],
    );
    const back = (id: string) => [to("A", "wake"), to(id, "passive")];
    sendMessage(db, msg("B1", "B", "Q", 20), [], back("B"));
    sendMessage(db, msg("B2", "B", "Q", 30), [], back("B"));
    // E isn't a respondent; C replies too late.
    sendMessage(db, msg("E1", "E", "Q", 40), [], back("E"));
    sendMessage(db, msg("C1", "C", "Q", 100), [], back("C"));
    const col = collection(db, "Q");
    expect(col?.respondents.map((r) => r.principal_id)).toEqual(["B", "C", "D"]);
    expect(col?.respondents[0]?.answer_id).toBe("B2");
    expect(col?.respondents[1]?.answer_id).toBeNull();
    expect(closeDueCollections(db, 99, 10, 1000)).toEqual([]);
    // Opened again (a restart): the due collection still closes, once.
    closeProject(db);
    const again = openProject(path, "P1");
    expect(closeDueCollections(again, 100, 10, 1000)).toEqual([col?.id ?? ""]);
    expect(closeDueCollections(again, 500, 10, 1000)).toEqual([]);
    const closed = collection(again, col?.id ?? "");
    expect(closed?.respondents.map((r) => r.outcome)).toEqual(["answered", "unseen", "unseen"]);
    const digest = message(again, closed?.digest_id ?? "");
    expect([digest?.kind, digest?.body, digest?.reply_to]).toEqual([
      "digest",
      "1 answered, 0 no answer, 2 unseen, 0 not delivered.",
      "Q",
    ]);
    // A reply after the close changes nothing.
    sendMessage(again, msg("D1", "D", "Q", 600), [], back("D"));
    expect(collection(again, "Q")?.respondents[2]?.answer_id).toBeNull();
    closeProject(again);
  });

  test("a closed collection follows its sources and the asker's state", () => {
    const db = pdb(join(tempDir(), "project.db"), ["A", "B", "C"]);
    const asked = (id: string, hops: number, until: number, rs: Recipient[]) =>
      sendMessage(
        db,
        msg(id, "A", null, 10, { thread_id: id, hops, collect_until: until }),
        [],
        rs,
      );
    // A deleted question cancels its collection: no digest.
    asked("Q1", 0, 100, [to("B", "wake")]);
    deleteMessage(db, "Q1", "A", 50);
    closeDueCollections(db, 100, 10, 1000);
    const c1 = collection(db, "Q1");
    expect(c1?.closed_at !== null && c1?.digest_id === null).toBe(true);
    expect(outcomes(db, "Q1")).toEqual(["cancelled"]);
    // A question at hop 3: the digest carries hop 3; B read it, so its
    // silence is a no_answer; C never saw it.
    asked("Q2", 3, 200, [to("B", "wake"), to("C", "wake")]);
    markDelivery(db, "Q2", "B", "read", null, 150);
    // The asker's inbox is full (one slot, taken): the digest comes passive.
    sendMessage(db, msg("W1", "B", null, 20), [], [to("A", "wake")]);
    const id = closeDueCollections(db, 200, 10, 1)[0] ?? "";
    const c2 = collection(db, id);
    const digest = message(db, c2?.digest_id ?? "");
    expect(digest?.hops).toBe(3);
    expect(c2?.respondents.map((r) => r.outcome)).toEqual(["no_answer", "unseen"]);
    const toA = delivery(db, digest?.id ?? "", "A");
    expect([toA?.attention, toA?.reason]).toEqual(["passive", "digest"]);
  });
});
