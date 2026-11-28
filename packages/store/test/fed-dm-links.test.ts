/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A DM across a link belongs to its link instance (hitmeup-store
// tests/fed_dm_links.rs): a copy queued under one link is never carried by a
// later one; reopening over a new link is a new conversation; a post into a
// DM whose link is gone is refused; an older copy learns its sender's
// expiry, never a later one. And the v43 upgrade of DM outboxes
// (tests/fed_dm_upgrade.rs): an older entry keeps only a link it can be
// proven to belong to.

import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { open } from "../src/conn.ts";
import * as migrate from "../src/migrate.ts";
import { fedDm, recordFedDm } from "../src/project/fed-dm.ts";
import { applyDmCopy } from "../src/project/fed-dm-copy.ts";
import { dmOutboxDropInactive, dmOutboxPending, dmPush } from "../src/project/fed-dm-outbox.ts";
import { NO_IMPORT_LIMITS } from "../src/project/held-wakes.ts";
import { closeProject, createProject, openProject, type ProjectDb } from "../src/project/index.ts";
import { insertLink } from "../src/project/links.ts";
import { message } from "../src/project/message-reads.ts";
import { sendMessageOnce } from "../src/project/messages.ts";
import { insertPrincipal } from "../src/project/principals.ts";
import { PROJECT } from "../src/schema/index.ts";
import { link, ME, person } from "./replica-support.ts";
import { tempDir, thrown } from "./support.ts";

const PEER = "01JPEER0000000000000000000";
const THEM = "01JTHEM0000000000000000000";
const THREAD = "01JTHREAD00000000000000000";

const dmLink = (id: string) =>
  link("[]", "BOB", {
    id,
    peer_project_id: PEER,
    peer_name: "shop",
    peer_url: "https://shop.example",
    allow_dm: true,
    alias: `shop-${id}`.toLowerCase(),
  });

function setup(): { db: ProjectDb; path: string } {
  const path = join(tempDir(), "projects/ME/project.db");
  const db = createProject(path, ME);
  insertPrincipal(db, { ...person("BOB"), account_id: "acc-bob", role: "owner" });
  insertLink(db, dmLink("L1"));
  return { db, path };
}

function send(db: ProjectDb, thread: string, id: string): void {
  const m = {
    id,
    chat_kind: "dm",
    chat_id: thread,
    thread_id: id,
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

function sql(path: string, q: string): void {
  const c = new Database(path);
  c.run(q);
  c.close();
}

const created = (body: string, exp: number | null) =>
  JSON.stringify({
    kind: "created",
    message: {
      id: "M1",
      thread_id: "M1",
      reply_to: null,
      sender: { project_id: PEER, principal_id: THEM },
      kind: "text",
      body,
      priority: "normal",
      hops: 0,
      created_at: 10,
      expires_at: exp,
    },
  });

describe("a DM belongs to its link instance", () => {
  test("a copy queued under one link never goes over the next", () => {
    const { db, path } = setup();
    const old = recordFedDm(db, "L1", "BOB", { id: THEM, name: "alex" }, null, 3);
    send(db, old.thread_id, "M1");
    // L1 revoked, L2 made, and the DM reopened BEFORE the outbox runs.
    sql(path, "UPDATE links SET state='revoked' WHERE id='L1'");
    insertLink(db, dmLink("L2"));
    const fresh = recordFedDm(db, "L2", "BOB", { id: THEM, name: "alex" }, null, 4);
    expect(fresh.thread_id).not.toBe(old.thread_id);
    expect(fedDm(db, old.thread_id)?.link_id).toBe("L1");
    const first = dmOutboxPending(db, 10, 20)[0];
    if (first !== undefined) {
      expect(
        dmPush(db, { ...first, thread_id: old.thread_id, message_id: "M1", kind: "created" }, 20),
      ).toBeNull();
    }
    expect(dmOutboxDropInactive(db, 20)).toBe(1);
    expect(dmOutboxPending(db, 10, 20)).toEqual([]);
    // A post into the old conversation is refused: its copy could never go.
    expect(thrown(() => send(db, old.thread_id, "M2")).kind).toBe("authority_lost");
    // The new one works and is carried over L2.
    send(db, fresh.thread_id, "M3");
    const p = dmOutboxPending(db, 10, 20);
    expect(p.map((e) => e.message_id)).toEqual(["M3"]);
    const e = p[0];
    if (e === undefined) throw new Error("no entry");
    expect(dmPush(db, e, 20)).not.toBeNull();
  });

  test("an older copy learns its expiry, and never a later one", () => {
    const { db } = setup();
    recordFedDm(db, "L1", "BOB", { id: THEM, name: "alex" }, { project: PEER, thread: THREAD }, 3);
    const apply = (pos: number, body: string) =>
      applyDmCopy(db, "L1", PEER, THREAD, pos, body, NO_IMPORT_LIMITS, 20);
    expect(apply(1, created("hey", null))).toBe(true);
    expect(apply(2, created("hey", 500))).toBe(true);
    expect(message(db, "M1")?.expires_at).toBe(500);
    expect(apply(3, created("hey", 900))).toBe(false);
    expect(message(db, "M1")?.expires_at).toBe(500);
  });

  test("a retry at the same position fills a missing expiry only", () => {
    const { db, path } = setup();
    recordFedDm(db, "L1", "BOB", { id: THEM, name: "alex" }, { project: PEER, thread: THREAD }, 3);
    const apply = (pos: number, body: string) =>
      applyDmCopy(db, "L1", PEER, THREAD, pos, body, NO_IMPORT_LIMITS, 20);
    const effects = () => {
      const c = new Database(path, { readonly: true });
      const r = c
        .query<{ d: number; e: number }, []>(
          "SELECT (SELECT COUNT(*) FROM deliveries WHERE message_id='M1') AS d, (SELECT COUNT(*) FROM events) AS e",
        )
        .get();
      c.close();
      return r;
    };
    expect(apply(1, created("hey", null))).toBe(true);
    const before = effects();
    // Altered at the same position: refused, nothing changed.
    expect(() => apply(1, created("something else", 500))).toThrow();
    expect(message(db, "M1")?.expires_at).toBeNull();
    // The same creation again: its expiry, and no other effect.
    expect(apply(1, created("hey", 500))).toBe(true);
    expect(message(db, "M1")?.expires_at).toBe(500);
    expect(effects()).toEqual(before);
    // Never moved; a deletion at an old position does nothing.
    expect(apply(1, created("hey", 900))).toBe(false);
    expect(message(db, "M1")?.expires_at).toBe(500);
    expect(apply(1, JSON.stringify({ kind: "deleted", message_id: "M1" }))).toBe(false);
    expect(effects()).toEqual(before);
  });
});

/** A v42 link row to project `peer`. */
const v42Link = (id: string, peer: string, state: string) =>
  `INSERT INTO links(id, peer_project_id, peer_name, peer_url, peer_keys, share_out, share_in, allow_dm, state, created_at, alias)
         VALUES ('${id}', '${peer}', 'p${peer}', 'https://${peer}.example', '[]', '[]', '[]', 1, '${state}', 1, 'p${peer.toLowerCase()}');`;

/** A DM `thread` (over `link`) with remote member `remote` of `peer`, whose message `msg` waits unsent at `pos`. */
const v42Dm = (
  thread: string,
  linkId: string,
  peer: string,
  remote: string,
  msg: string,
  pos: number,
) =>
  `INSERT INTO principals(id, name, kind, account_id, role, created_at, remote_project_id, remote_principal_id)
             VALUES ('${remote}', '${peer}/x', 'remote', NULL, NULL, 1, '${peer}', 'X');
           INSERT INTO dm_threads(id, participants, created_at) VALUES ('${thread}', '["ALEX","${remote}"]', 1);
           INSERT INTO fed_dms(thread_id, link_id, peer_project_id, authority_project_id, authority_thread_id,
                               local_member, remote_member, remote_name, created_at)
             VALUES ('${thread}', '${linkId}', '${peer}', 'ME', '${thread}', 'ALEX', '${remote}', 'x', 1);
           INSERT INTO events(type, object_id, payload, created_at) VALUES ('message.created', '${msg}', '{}', 5);
           INSERT INTO messages(id, seq, chat_kind, chat_id, thread_id, sender_id, kind, body, selectors, hops, priority, created_at)
             VALUES ('${msg}', (SELECT MAX(seq) FROM events), 'dm', '${thread}', '${msg}', 'ALEX', 'text', 'hi', '{}', 0, 'normal', 5);
           INSERT INTO fed_dm_outbox(id, thread_id, message_id, kind, created_at) VALUES (${pos}, '${thread}', '${msg}', 'created', 5);`;

/**
 * A v42 file. With peer P: L1 (revoked) then L2; the DM T was rebound to L2
 * before its entry M1 (queued under L1) was sent. With peer Q: only L3, its
 * DM U waits with M2. `extra` runs after.
 */
function v42(extra = ""): string {
  const path = join(tempDir(), "projects/ME/project.db");
  mkdirSync(dirname(path), { recursive: true });
  const c = open(path);
  migrate.run(c, path, PROJECT.slice(0, 42));
  c.run(
    [
      "INSERT INTO meta(key, value) VALUES ('project_id', 'ME');",
      "INSERT INTO principals(id, name, kind, account_id, role, created_at) VALUES ('ALEX', 'alex', 'human', 'acc', 'owner', 1);",
      v42Link("L1", "P", "revoked"),
      v42Link("L2", "P", "active"),
      v42Link("L3", "Q", "active"),
      v42Dm("T", "L2", "P", "RP", "M1", 1),
      v42Dm("U", "L3", "Q", "RQ", "M2", 2),
      extra,
    ].join("\n"),
  );
  c.close();
  return path;
}

function onlyProvenEntryGoes(path: string): void {
  const db = openProject(path, "ME");
  // The unproven entry never goes over L2; the proven one goes over L3.
  expect(dmPush(db, { pos: 1, thread_id: "T", message_id: "M1", kind: "created" }, 10)).toBeNull();
  expect(
    dmPush(db, { pos: 2, thread_id: "U", message_id: "M2", kind: "created" }, 10),
  ).not.toBeNull();
  expect(dmOutboxDropInactive(db, 10)).toBe(1);
  expect(dmOutboxPending(db, 10, 10).map((p) => p.pos)).toEqual([2]);
  closeProject(db);
}

describe("the v43 upgrade of DM outboxes", () => {
  test("an older entry keeps only a link it can be proven to belong to", () => {
    onlyProvenEntryGoes(v42());
  });

  test("a file that ran the first v43 no longer pushes a guessed link", () => {
    // The same v42 state, upgraded by the FIRST v43: M1 got the DM's link of
    // that day (L2), not the one it was queued under (L1).
    const path = v42(`ALTER TABLE fed_dm_outbox ADD COLUMN link_id TEXT;
             UPDATE fed_dm_outbox SET link_id = (SELECT link_id FROM fed_dms WHERE fed_dms.thread_id = fed_dm_outbox.thread_id);
             UPDATE meta SET value = '43' WHERE key = 'schema_version';`);
    const c = new Database(path, { readonly: true });
    expect(
      c
        .query<{ l: string }, []>("SELECT link_id AS l FROM fed_dm_outbox WHERE message_id='M1'")
        .get()?.l,
    ).toBe("L2");
    c.close();
    onlyProvenEntryGoes(path);
  });
});
