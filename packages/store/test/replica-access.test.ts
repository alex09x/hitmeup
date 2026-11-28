/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A replica turned from_join takes its members' history away, and the work
// they had there retires with it (hitmeup-store tests/replica_access.rs);
// links from before the group log get their logs and distinct aliases on
// upgrade (tests/share_backfill.rs).

import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { open } from "../src/conn.ts";
import * as migrate from "../src/migrate.ts";
import { createAgent } from "../src/project/agents.ts";
import { delivery } from "../src/project/deliveries.ts";
import { fedOutboxPending, groupEvents, sharedGroup } from "../src/project/group-log.ts";
import { groupByName, putGroupMember } from "../src/project/groups.ts";
import { closeProject, createProject, openProject } from "../src/project/index.ts";
import { activeLink, activeLinkBy, insertLink, normalizeAliases } from "../src/project/links.ts";
import { sendMessageOnce } from "../src/project/messages.ts";
import { insertPrincipal } from "../src/project/principals.ts";
import { noteOwnerHistory } from "../src/project/replica-admission.ts";
import { applyPage } from "../src/project/replica-apply.ts";
import { PROJECT } from "../src/schema/index.ts";
import { created, G, link, ME, OG, OWNER, person } from "./replica-support.ts";
import { tempDir } from "./support.ts";

/** A file migrated to `version`, with `sql` run in it, at `rel`. */
function older(rel: string, version: number, sql: string): string {
  const path = join(tempDir(), rel);
  mkdirSync(dirname(path), { recursive: true });
  const c = open(path);
  migrate.run(c, path, PROJECT.slice(0, version));
  c.run(sql);
  c.close();
  return path;
}

describe("replica access", () => {
  test("turning from_join retires the work its members lost", () => {
    const db = createProject(join(tempDir(), "projects/ME/project.db"), ME);
    insertPrincipal(db, person("ALEX"));
    insertLink(db, link(`[{"id":"${OG}","name":"sec","history":"all"}]`, "ALEX"));
    const local = groupByName(db, "acme-sec")?.id ?? "";
    // An agent of alex, seated too.
    createAgent(db, { ...person("AG", "agent"), account_id: null }, "acc-ALEX", "ALEX", 7);
    putGroupMember(db, local, "AG", "member", "ALEX", 8);
    const page = [
      created(1, "M1", [
        ["ALEX", "wake"],
        ["AG", "wake"],
      ]),
      created(2, "M2", [["ALEX", "wake"]]),
    ];
    applyPage(db, "L1", G, 1, page, 20);
    const retired = (m: string, p: string) => delivery(db, m, p)?.retired ?? null;
    expect(retired("M1", "ALEX")).toBeNull();
    // The owner's rule turns from_join: the history and its work go.
    expect(noteOwnerHistory(db, "L1", G, "from_join", 30)).toBe(true);
    for (const [m, p] of [
      ["M1", "ALEX"],
      ["M1", "AG"],
      ["M2", "ALEX"],
    ] as const) {
      expect(retired(m, p)).toBe("access_revoked");
    }
    // Access opening again shows history, never that work again.
    expect(noteOwnerHistory(db, "L1", G, "all", 40)).toBe(true);
    expect(retired("M1", "ALEX")).toBe("access_revoked");
  });

  test("an older file closed from_join settles its lost work on upgrade", () => {
    // A v38 file: a from_join replica whose member waits for a fence, with
    // live wake work from before.
    const path = older(
      "projects/ME/project.db",
      38,
      `INSERT INTO meta(key, value) VALUES ('project_id', 'ME');
       INSERT INTO principals(id, name, kind, account_id, role, created_at) VALUES ('ALEX', 'alex', 'human', 'acc', 'owner', 1);
       INSERT INTO links(id, peer_project_id, peer_name, peer_url, peer_keys, share_out, share_in,
         allow_dm, state, created_by, created_at, peer_link_id, alias)
       VALUES ('L1', '${OWNER}', 'acme', 'https://a', '[]', '[]', '[{"id":"${OG}","name":"sec"}]', 0, 'active', 'ALEX', 5, 'X', 'acme');
       INSERT INTO groups(id, name, history, pins, created_by, created_at) VALUES ('LG', 'acme-sec', 'from_join', 'members', 'ALEX', 5);
       INSERT INTO replica_groups(owner_project_id, group_id, link_id, local_group_id) VALUES ('${OWNER}', '${OG}', 'L1', 'LG');
       INSERT INTO group_members(group_id, principal_id, role, joined_at, joined_seq, admission)
         VALUES ('LG', 'ALEX', 'admin', 5, 9223372036854775807, 'pending');
       INSERT INTO events(type, object_id, payload, created_at) VALUES ('message.created', 'M1', '{}', 6);
       INSERT INTO messages(id, seq, chat_kind, chat_id, thread_id, sender_id, kind, body, selectors, hops, priority, created_at)
         VALUES ('M1', (SELECT MAX(seq) FROM events), 'group', 'LG', 'M1', 'ALEX', 'text', 'old', '{}', 0, 'normal', 6);
       INSERT INTO deliveries(message_id, recipient_id, attention, reason, state, updated_at)
         VALUES ('M1', 'ALEX', 'wake', 'mentioned', 'pending', 6);`,
    );
    const db = openProject(path, "ME");
    expect(delivery(db, "M1", "ALEX")?.retired).toBe("access_revoked");
    closeProject(db);
  });
});

describe("share backfill", () => {
  test("an upgraded link logs its shared groups", () => {
    // A real v24 file (before the backfill) whose link already shares G1 and
    // whose shared_groups is empty, as a file from before the log.
    const path = older(
      "projects/P1/project.db",
      24,
      `INSERT INTO meta(key, value) VALUES ('project_id', 'P1');
       INSERT INTO principals(id, name, kind, account_id, role, created_at)
         VALUES ('OWN', 'own', 'human', 'acc-own', 'owner', 1);
       INSERT INTO groups(id, name, history, pins, created_by, created_at)
         VALUES ('G1', 'ops', 'all', 'members', 'OWN', 10);
       INSERT INTO group_members(group_id, principal_id, role, joined_at, joined_seq)
         VALUES ('G1', 'OWN', 'admin', 10, 0);
       INSERT INTO links(id, peer_project_id, peer_name, peer_url, peer_keys, share_out,
         share_in, allow_dm, state, created_by, created_at, peer_link_id)
         VALUES ('L1', '01JPEER0000000000000000000', 'home', 'https://home.example', '[]',
           '[{"id":"G1","name":"ops"}]', '[]', 0, 'active', 'OWN', 20,
           '01JB1NK0000000000000000000');`,
    );
    const db = openProject(path, "P1");
    expect(sharedGroup(db, "G1")).toEqual({ epoch: 1, head: 0 });
    const send = (id: string, at: number) =>
      sendMessageOnce(
        db,
        {
          id,
          chat_kind: "group",
          chat_id: "G1",
          thread_id: id,
          reply_to: null,
          sender_id: "OWN",
          kind: "text",
          body: "hello",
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
        },
        [],
        [],
        { fanout: 10, inbox_wake: 10, urgent_reserve: 0, sender_rate: null },
        null,
        () => "",
      );
    send("M1", 50);
    // The group's directory first (the one the message was addressed
    // against), then the message.
    const log = groupEvents(db, "G1", 0, 10);
    expect(log.map((e) => [e.kind, e.gseq])).toEqual([
      ["directory.changed", 1],
      ["message.created", 2],
    ]);
    const dir = JSON.parse(log[0]?.body ?? "null");
    expect([dir.members[0].principal.principal_id, dir.members[0].kind]).toEqual(["OWN", "human"]);
    expect(fedOutboxPending(db, 10)).toEqual([
      { link_id: "L1", group_id: "G1", gseq: 1 },
      { link_id: "L1", group_id: "G1", gseq: 2 },
    ]);
    // Nothing changed: the next message logs no directory.
    send("M2", 60);
    expect(groupEvents(db, "G1", 2, 10).map((e) => e.kind)).toEqual(["message.created"]);
    closeProject(db);
  });

  test("upgraded links get distinct aliases", () => {
    // A v29 file: two peers called "Home"; one called like the suffixed name
    // an older rule would make; one with spaces; one id-shaped; one called
    // like this server's other project.
    const path = older(
      "projects/P1/project.db",
      29,
      `INSERT INTO meta(key, value) VALUES ('project_id', 'P1');
       INSERT INTO links(id, peer_project_id, peer_name, peer_url, peer_keys, share_out,
         share_in, allow_dm, state, created_by, created_at, peer_link_id)
       VALUES ('01JLINK000000000000000AAAA', 'P2', 'Home', 'https://a', '[]', '[]', '[]', 0, 'active', NULL, 20, 'X1'),
              ('01JLINK000000000000000BBBB', 'P3', 'home', 'https://b', '[]', '[]', '[]', 0, 'active', NULL, 21, 'X2'),
              ('01JLINK000000000000000CCCC', 'P4', 'home-00bbbb', 'https://c', '[]', '[]', '[]', 0, 'active', NULL, 22, 'X3'),
              ('01JLINK000000000000000DDDD', 'P5', 'My Home!', 'https://d', '[]', '[]', '[]', 0, 'active', NULL, 23, 'X4'),
              ('01JLINK000000000000000EEEE', 'P6', '01JPEER0000000000000000000', 'https://e', '[]', '[]', '[]', 0, 'active', NULL, 24, 'X5'),
              ('01JLINK000000000000000FFFF', 'P7', 'shop', 'https://f', '[]', '[]', '[]', 0, 'active', NULL, 25, 'X6');`,
    );
    const db = openProject(path, "P1");
    const alias = (peer: string) => activeLink(db, peer)?.alias;
    expect(["P2", "P3", "P4", "P5", "P6", "P7"].map(alias)).toEqual([
      "home",
      "home-2",
      "home-00bbbb",
      "my-home",
      "peer",
      "shop",
    ]);
    // The server then reserves its project names: only the clash moves.
    expect(normalizeAliases(db, ["Shop"])).toBe(1);
    expect(alias("P7")).toBe("shop-2");
    expect(normalizeAliases(db, ["shop"])).toBe(0);
    expect(activeLinkBy(db, "home-2")?.peer_project_id).toBe("P3");
    closeProject(db);
  });
});
