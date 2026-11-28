/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Deliveries (hitmeup-store project/deliveries.rs): the inbox and its
// filters, marks that only move forward with an event each, and an ack of
// history. The lease rules need agent sessions: they come with agents.

import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { write } from "../src/conn.ts";
import {
  deliveriesOf,
  delivery,
  type InboxFilter,
  inbox,
  markDelivery,
} from "../src/project/deliveries.ts";
import { eventsAfter, lastEventSeq } from "../src/project/events.ts";
import { createProject, type ProjectDb, setClock } from "../src/project/index.ts";
import type { NewMessage } from "../src/project/messages.ts";
import { sendMessage } from "../src/project/messages.ts";
import { insertPrincipal, type Principal } from "../src/project/principals.ts";
import { tempDir, thrown } from "./support.ts";

const person = (id: string): Principal => ({
  id,
  name: id.toLowerCase(),
  kind: "human",
  account_id: `acc-${id}`,
  role: id === "A" ? "owner" : "member",
  audit: false,
  about: null,
  created_at: 1,
  paused_at: null,
  removed_at: null,
  roles: [],
});

const msg = (id: string, at: number, ttl: number | null = null): NewMessage => ({
  id,
  chat_kind: "group",
  chat_id: "P1",
  thread_id: id,
  reply_to: null,
  sender_id: "A",
  kind: "text",
  body: id,
  selectors: "{}",
  refs: null,
  hops: 0,
  priority: "normal",
  deliver_by: null,
  created_at: at,
  session_id: null,
  attachments: [],
  expires_at: ttl,
  collect_until: null,
  remote_targets: [],
  directory: null,
  authority: null,
});

function setup(): ProjectDb {
  const db = createProject(join(tempDir(), "projects/P1/project.db"), "P1");
  insertPrincipal(db, person("A"));
  insertPrincipal(db, person("B"));
  setClock(db, () => 100);
  sendMessage(db, msg("M1", 10), [], [{ principal_id: "B", attention: "wake", reason: "dm" }]);
  sendMessage(
    db,
    msg("M2", 11, 50),
    [],
    [{ principal_id: "B", attention: "passive", reason: null }],
  );
  sendMessage(
    db,
    msg("M3", 12),
    [],
    [{ principal_id: "B", attention: "wake", reason: "mentioned" }],
  );
  return db;
}

const all: InboxFilter = {
  unacked: false,
  attention: null,
  limit: 10,
  before: null,
  active_at: null,
};
const ids = (db: ProjectDb, f = all) => inbox(db, "B", f).map((d) => d.message_id);

describe("the inbox", () => {
  test("newest first, by attention, paged, and only what is actionable", () => {
    const db = setup();
    expect(ids(db)).toEqual(["M3", "M2", "M1"]);
    expect(ids(db, { ...all, attention: "wake" })).toEqual(["M3", "M1"]);
    expect(ids(db, { ...all, limit: 1 })).toEqual(["M3"]);
    expect(ids(db, { ...all, before: 3 })).toEqual(["M2", "M1"]);
    // M2's ttl passed: it is no work any more.
    expect(ids(db, { ...all, active_at: 100 })).toEqual(["M3", "M1"]);
    expect(deliveriesOf(db, "M1").map((d) => [d.recipient_id, d.state, d.seq])).toEqual([
      ["B", "pending", 1],
    ]);
  });
});

describe("marks", () => {
  test("they only move forward, each one an event", () => {
    const db = setup();
    const before = lastEventSeq(db);
    expect(markDelivery(db, "M1", "B", "read", null, 20)).toMatchObject({
      state: "read",
      read_at: 20,
    });
    expect(markDelivery(db, "M1", "B", "acked", null, 21)).toMatchObject({
      state: "acked",
      acked_at: 21,
    });
    // An acked delivery is done: a read changes nothing.
    expect(markDelivery(db, "M1", "B", "read", null, 22).state).toBe("acked");
    const events = eventsAfter(db, before, 10).map((e) => [e.kind, e.audience, e.payload]);
    expect(events).toEqual([
      ["delivery.updated", "principal:B", '{"message_id":"M1","recipient":"B","state":"read"}'],
      ["delivery.updated", "principal:B", '{"message_id":"M1","recipient":"B","state":"acked"}'],
    ]);
    expect(thrown(() => markDelivery(db, "M1", "A", "read", null, 23)).kind).toBe("not_found");
    expect(ids(db, { ...all, unacked: true })).toEqual(["M3", "M2"]);
  });

  test("an ack of history needs no lease and records no handler", () => {
    const db = setup();
    // M2 is past its ttl: history; a session acks it without any lease.
    const d = markDelivery(db, "M2", "B", "acked", "S1", 60);
    expect([d.state, d.handled_by, d.taken_by]).toEqual(["acked", null, null]);
    write(db, (c) =>
      c
        .query(
          "UPDATE deliveries SET retired_at=1, retired_reason='access_revoked' WHERE message_id='M3'",
        )
        .run(),
    );
    expect(markDelivery(db, "M3", "B", "acked", "S1", 31).handled_by).toBeNull();
    expect(delivery(db, "M3", "B")?.retired).toBe("access_revoked");
  });
});
