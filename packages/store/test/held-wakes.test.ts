/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Held imported wakes (project/held_wakes.rs; Rust tests them through
// replicas, which come later: here they are held and promoted directly) and
// the style settings (tests/project.rs).

import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { write } from "../src/conn.ts";
import { delivery, markDelivery } from "../src/project/deliveries.ts";
import { eventsAfter, lastEventSeq } from "../src/project/events.ts";
import { holdFullWakesTx, NO_IMPORT_LIMITS, promoteHeldWakes } from "../src/project/held-wakes.ts";
import { createProject, type ProjectDb, setClock } from "../src/project/index.ts";
import { type NewMessage, sendMessage } from "../src/project/messages.ts";
import { insertPrincipal, type Principal } from "../src/project/principals.ts";
import { styleSettings, updateStyle } from "../src/project/style.ts";
import { tempDir, thrown } from "./support.ts";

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

const msg = (id: string, priority = "normal"): NewMessage => ({
  id,
  chat_kind: "group",
  chat_id: "G1",
  thread_id: id,
  reply_to: null,
  sender_id: "A",
  kind: "text",
  body: id,
  selectors: "{}",
  refs: null,
  hops: 0,
  priority,
  deliver_by: null,
  created_at: 10,
  session_id: null,
  attachments: [],
  expires_at: null,
  collect_until: null,
  remote_targets: [],
  directory: null,
  authority: null,
});

const ONE = { inbox_wake: 1, urgent_reserve: 1 };

function pdb(): ProjectDb {
  const db = createProject(join(tempDir(), "project.db"), "P1");
  insertPrincipal(db, person("A"));
  insertPrincipal(db, person("B"));
  setClock(db, () => 100);
  return db;
}

/** Send `id` waking B, then hold it as an import would under `limits`. */
function imported(db: ProjectDb, id: string, priority = "normal", limits = ONE): void {
  sendMessage(
    db,
    msg(id, priority),
    [],
    [{ principal_id: "B", attention: "wake", reason: "mention" }],
  );
  write(db, (c) => holdFullWakesTx(c, id, priority === "urgent", limits, 100));
}

describe("held wakes", () => {
  test("a wake past a full inbox is held, then promoted in order when room frees", () => {
    const db = pdb();
    imported(db, "W1");
    imported(db, "W2");
    imported(db, "W3");
    expect(delivery(db, "W1", "B")?.attention).toBe("wake");
    expect([delivery(db, "W2", "B")?.attention, delivery(db, "W2", "B")?.reason]).toEqual([
      "passive",
      null,
    ]);
    expect(promoteHeldWakes(db, ONE, 110)).toBe(0);
    const before = lastEventSeq(db);
    markDelivery(db, "W1", "B", "acked", null, 120);
    // One slot: only the older held wake comes back, with its reason.
    expect(promoteHeldWakes(db, ONE, 130)).toBe(1);
    expect([delivery(db, "W2", "B")?.attention, delivery(db, "W2", "B")?.reason]).toEqual([
      "wake",
      "mention",
    ]);
    expect(delivery(db, "W3", "B")?.attention).toBe("passive");
    const kinds = eventsAfter(db, before, 10).map((e) => e.kind);
    expect(kinds).toContain("delivery.updated");
    expect(kinds).toContain("delivery.available");
  });

  test("an urgent wake gets the reserve, but never passes one already held", () => {
    const db = pdb();
    imported(db, "W1");
    imported(db, "W2");
    // The reserve has room, but W2 is queued for B: U waits behind it.
    imported(db, "U", "urgent");
    expect(delivery(db, "U", "B")?.attention).toBe("passive");
    // Even with no limit, a wake never passes the ones queued for B.
    imported(db, "FREE", "normal", NO_IMPORT_LIMITS);
    expect(delivery(db, "FREE", "B")?.attention).toBe("passive");
    const fresh = pdb();
    imported(fresh, "W1");
    imported(fresh, "U", "urgent");
    expect(delivery(fresh, "U", "B")?.attention).toBe("wake");
  });
});

describe("style settings", () => {
  test("they change together or not at all", () => {
    const db = pdb();
    expect(styleSettings(db)).toEqual({ mode: null, max_words: null, locale: null });
    const set = { mode: "ste-strict", max_words: "20", locale: "en" };
    expect(updateStyle(db, set, () => true)).toEqual(set);
    // Refused by the check inside the transaction: nothing changes.
    expect(
      thrown(() => updateStyle(db, { mode: "off", max_words: "50", locale: "es" }, () => false))
        .kind,
    ).toBe("forbidden");
    expect(styleSettings(db)).toEqual(set);
    // Absent fields stay; an empty locale clears it.
    expect(updateStyle(db, { locale: "" }, () => true)).toEqual({ ...set, locale: null });
  });
});
