/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Webhooks (hitmeup-store tests/webhooks.rs and the webhook test of
// tests/project.rs): creating one is one transaction with its grant and
// audit entry; it starts at the end of the log and moves only from its
// cursor.

import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { eventsAfter } from "../src/project/events.ts";
import { createProject, type ProjectDb, setSetting } from "../src/project/index.ts";
import { insertPrincipal, type Principal } from "../src/project/principals.ts";
import {
  deleteWebhook,
  insertWebhook,
  mayExport,
  type Webhook,
  webhook,
  webhookAdvance,
  webhookFailed,
  webhookResume,
  webhookStop,
  webhooks,
} from "../src/project/webhooks.ts";
import { tempDir, thrown } from "./support.ts";

const human = (id: string, role: string): Principal => ({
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

const hook = (id: string, by: string, over: Partial<Webhook> = {}): Webhook => ({
  id,
  name: "ci",
  url: "https://example.com/hook",
  secret: "s",
  chat_kind: "group",
  chat_id: "G1",
  events: "message.created",
  cursor: 0,
  attempts: 0,
  next_at: 0,
  last_error: null,
  delivered: 0,
  created_by: by,
  created_at: 5,
  state: "active",
  failing_since: null,
  ...over,
});

function pdb(): { db: ProjectDb; path: string } {
  const path = join(tempDir(), "projects/P1/project.db");
  const db = createProject(path, "P1");
  insertPrincipal(db, human("OWN", "owner"));
  insertPrincipal(db, human("MEM", "member"));
  return { db, path };
}

describe("webhooks", () => {
  test("a failing audit leaves no webhook", () => {
    const { db, path } = pdb();
    const c = new Database(path);
    c.run(`CREATE TRIGGER no_audit BEFORE INSERT ON audit_log
             WHEN NEW.action = 'create_webhook'
             BEGIN SELECT RAISE(ABORT, 'audit refused'); END;`);
    c.close();
    expect(() => insertWebhook(db, hook("W1", "OWN"))).toThrow();
    expect(webhook(db, "W1")).toBeNull();
    expect(webhooks(db)).toEqual([]);
  });

  test("only a current owner or admin may create one", () => {
    const { db } = pdb();
    expect(thrown(() => insertWebhook(db, hook("W1", "MEM"))).kind).toBe("forbidden");
    expect(thrown(() => insertWebhook(db, hook("W2", "NOBODY"))).kind).toBe("forbidden");
    expect(webhooks(db)).toEqual([]);
    expect(insertWebhook(db, hook("W3", "OWN")).state).toBe("active");
    expect(mayExport(db, "OWN")).toBe(true);
    expect(mayExport(db, "MEM")).toBe(false);
  });

  test("it starts at the end of the log and moves only from its cursor", () => {
    const { db } = pdb();
    setSetting(db, "display_name", "Shop");
    const stale = {
      cursor: 99,
      attempts: 3,
      next_at: 5,
      last_error: "x",
      delivered: 7,
      state: "dead",
    };
    const w = insertWebhook(db, hook("W1", "OWN", { ...stale, created_at: 1, failing_since: 4 }));
    expect([w.state, w.failing_since]).toEqual(["active", null]);
    const end = eventsAfter(db, 0, 1000).at(-1)?.seq ?? 0;
    expect([w.cursor, w.attempts, w.delivered, w.last_error]).toEqual([end, 0, 0, null]);
    const backoff = (a: number) => 1_000 * 2 ** a;
    const f = webhookFailed(db, "W1", 500, backoff, "500");
    expect([f?.attempts, f?.next_at, f?.cursor, f?.failing_since]).toEqual([1, 1_500, end, 500]);
    // The backoff grows from the stored attempts; failing_since stays.
    const g = webhookFailed(db, "W1", 2_000, backoff, "500");
    expect([g?.attempts, g?.next_at, g?.failing_since]).toEqual([2, 4_000, 500]);
    // Paused: no advance moves it until it is resumed.
    webhookStop(db, "W1", "paused", "401");
    expect(webhookAdvance(db, "W1", end, end + 1, true)).toBe(false);
    expect(webhookResume(db, "W1", "OWN", 3)).toBe(true);
    const r = webhook(db, "W1");
    expect([r?.state, r?.attempts, r?.next_at]).toEqual(["active", 0, 0]);
    expect(webhookAdvance(db, "W1", end, end + 5, true)).toBe(true);
    expect(webhookAdvance(db, "W1", end, end + 9, true)).toBe(false);
    const a = webhook(db, "W1");
    expect([a?.cursor, a?.attempts, a?.delivered, a?.last_error]).toEqual([end + 5, 0, 1, null]);
    expect(deleteWebhook(db, "W1", "OWN", 2)).toBe(true);
    expect(deleteWebhook(db, "W1", "OWN", 3)).toBe(false);
    expect(webhook(db, "W1")).toBeNull();
    expect(webhookFailed(db, "W1", 4, backoff, "x")).toBeNull();
    expect(webhooks(db)).toEqual([]);
  });
});
