/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Our member's proposal is matched by its exact op id, which the owner's
// entry names (in a redacted header too), never by another proposal that
// says the same (hitmeup-store tests/proposal_identity.rs); a full copy of a
// proposal whose intent can't be known is refused; an upgraded file gets the
// intents its requests still hold and treats a legacy queued proposal as
// possibly sent.

import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { open } from "../src/conn.ts";
import * as migrate from "../src/migrate.ts";
import { groupEvents } from "../src/project/group-log.ts";
import { groupByName } from "../src/project/groups.ts";
import { closeProject, createProject, openProject, type ProjectDb } from "../src/project/index.ts";
import { insertLink } from "../src/project/links.ts";
import { message } from "../src/project/message-reads.ts";
import { insertPrincipal, principal } from "../src/project/principals.ts";
import { proposalSending, proposalUnsettled } from "../src/project/proposal-sends.ts";
import { proposal, propose } from "../src/project/proposals.ts";
import { applyPage, type Incoming } from "../src/project/replica-apply.ts";
import { PROJECT } from "../src/schema/index.ts";
import { digest, full, G, link, ME, messageOf, OG, OWNER, ops, person } from "./replica-support.ts";
import { tempDir } from "./support.ts";

const ALEX = { sender: "ALEX", session: null, reply_to: null, rate: null };
const Q1 = "01JP0P0000000000000000000A";
const Q2 = "01JP0P0000000000000000000B";
const M = "01JMSG0000000000000000000A";

function setup(): { db: ProjectDb; local: string } {
  const db = createProject(join(tempDir(), "projects/ME/project.db"), ME);
  insertPrincipal(db, person("ALEX"));
  insertLink(db, link(ops(), "ALEX"));
  return { db, local: groupByName(db, "acme-ops")?.id ?? "" };
}

/** The owner's creation of `id` at `gseq` by `me`'s ALEX, saying `text`, naming proposal `op`. */
const copy = (me: string, gseq: number, id: string, text: string, op: string | null): Incoming =>
  full(gseq, "message.created", id, {
    kind: "message.created",
    message: messageOf(id, [me, "ALEX"], text, { proposal: op }),
    mentions: [],
    files: [],
    targets: [],
  });

/** The same creation, already redacted by the owner: its header only. */
const header = (me: string, gseq: number, id: string, op: string | null): Incoming => ({
  gseq,
  event_id: `E${gseq}`,
  kind: "message.created",
  message_id: id,
  original_digest: digest("gone"),
  body: null,
  sender: [me, "ALEX"],
  message_created_at: 10,
  redaction_reason: "deleted",
  proposal: op,
});

const post = (text: string) =>
  JSON.stringify({ sender: "ALEX", grant_epoch: 1, kind: "text", body: text, priority: "normal" });

/** Queue `op` saying `text`, and send it. */
function queue(db: ProjectDb, local: string, op: string, text: string): void {
  expect("new" in propose(db, op, local, ALEX, post(text), 10, null, () => "")).toBe(true);
  proposalSending(db, op, 11);
}

/** A file migrated to `version`, with `sql` run in it. */
function older(version: number, sql: string): string {
  const path = join(tempDir(), "projects/ME/project.db");
  mkdirSync(dirname(path), { recursive: true });
  const c = open(path);
  migrate.run(c, path, PROJECT.slice(0, version));
  c.run(sql);
  c.close();
  return path;
}

describe("proposal identity", () => {
  test("the exact op settles its proposal, never another saying the same", () => {
    const { db, local } = setup();
    queue(db, local, Q1, "same");
    queue(db, local, Q2, "same");
    // Q2 committed at the owner (its answer lost): the copy names Q2.
    applyPage(db, "L1", G, 1, [copy(ME, 1, M, "same", Q2)], 20);
    const [p1, p2] = [proposal(db, Q1), proposal(db, Q2)];
    expect([p1?.status, p1?.message_id]).toEqual(["queued", null]);
    expect([p2?.status, p2?.message_id]).toEqual(["accepted", M]);
    // Without an op id, an unsettled proposal is never matched by content.
    expect(() =>
      applyPage(db, "L1", G, 1, [copy(ME, 2, "01JMSG0000000000000000000B", "same", null)], 21),
    ).toThrow();
    // An op id saying something else: refused.
    expect(() =>
      applyPage(db, "L1", G, 1, [copy(ME, 2, "01JMSG0000000000000000000C", "evil", Q1)], 22),
    ).toThrow();
  });

  test("a redacted creation settles its proposal and erases its text", () => {
    const { db, local } = setup();
    queue(db, local, Q1, "secret");
    proposalUnsettled(db, Q1, "L1", "link gone", 15);
    expect(proposal(db, Q1)?.status).toBe("unknown");
    // The owner had logged it, then deleted it before we caught up.
    applyPage(db, "L1", G, 1, [header(ME, 1, M, Q1)], 20);
    const p = proposal(db, Q1);
    expect([p?.status, p?.message_id, p?.owner_gseq]).toEqual(["accepted", M, 1]);
    expect(p?.request).not.toContain("secret");
    const m = message(db, M);
    expect([m?.sender_id, m?.body]).toEqual(["ALEX", null]);
  });

  test("an upgraded file backfills intents and treats old queued work as maybe sent", () => {
    // A v37 file: accepted proposals (one still holding its text, one
    // erased) not yet copied back, and one queued never failed.
    const path = older(
      37,
      `INSERT INTO meta(key, value) VALUES ('project_id', 'ME');
       INSERT INTO principals(id, name, kind, account_id, role, created_at) VALUES ('ALEX', 'alex', 'human', 'acc', 'owner', 1);
       INSERT INTO links(id, peer_project_id, peer_name, peer_url, peer_keys, share_out, share_in,
         allow_dm, state, created_by, created_at, peer_link_id, alias)
       VALUES ('L1', '${OWNER}', 'acme', 'https://a', '[]', '[]', '[{"id":"${OG}","name":"ops","history":"all"}]', 0, 'active', 'ALEX', 5, 'X', 'acme');
       INSERT INTO groups(id, name, history, pins, created_by, created_at) VALUES ('LG', 'acme-ops', 'all', 'members', 'ALEX', 5);
       INSERT INTO replica_groups(owner_project_id, group_id, link_id, local_group_id) VALUES ('${OWNER}', '${OG}', 'L1', 'LG');
       INSERT INTO fed_proposals(op_id, owner_project_id, group_id, link_id, sender_id, request, status,
         message_id, owner_gseq, created_at, updated_at, chat) VALUES
         ('${Q1}', '${OWNER}', '${OG}', 'L1', 'ALEX', '{"kind":"text","body":"safe"}', 'accepted', 'MA', 1, 10, 10, 'group'),
         ('${Q2}', '${OWNER}', '${OG}', 'L1', 'ALEX', '{"kind":"text"}', 'accepted', 'MB', 2, 10, 10, 'group'),
         ('01JP0P0000000000000000000C', '${OWNER}', '${OG}', 'L1', 'ALEX', '{"body":"q"}', 'queued', NULL, NULL, 10, 12, 'group');`,
    );
    const db = openProject(path, "ME");
    // The intent kept in its request: "evil" under its id is refused, "safe" is alex's.
    expect(() => applyPage(db, "L1", G, 1, [copy("ME", 1, "MA", "evil", null)], 20)).toThrow();
    applyPage(db, "L1", G, 1, [copy("ME", 1, "MA", "safe", null)], 20);
    expect(message(db, "MA")?.sender_id).toBe("ALEX");
    // No text to know its intent: a full copy is refused, a redacted one is fine.
    expect(() => applyPage(db, "L1", G, 1, [copy("ME", 2, "MB", "anything", null)], 21)).toThrow();
    applyPage(db, "L1", G, 1, [header("ME", 2, "MB", null)], 21);
    // The legacy queued one may have been sent: its link gone, it is unknown.
    proposalUnsettled(db, "01JP0P0000000000000000000C", "L1", "link gone", 30);
    expect(proposal(db, "01JP0P0000000000000000000C")?.status).toBe("unknown");
    closeProject(db);
  });

  test("an op id never settles a proposal that was not sent", () => {
    const { db, local } = setup();
    expect("new" in propose(db, Q1, local, ALEX, post("not yet"), 10, null, () => "")).toBe(true);
    // A signed header naming Q1, which never left this project: refused.
    expect(() => applyPage(db, "L1", G, 1, [header(ME, 1, M, Q1)], 20)).toThrow();
    const p = proposal(db, Q1);
    expect([p?.status, p?.message_id]).toEqual(["queued", null]);
    expect(p?.request).toContain("not yet");
  });

  test("an erased legacy creation nothing proves goes on under a placeholder", () => {
    const { db } = setup();
    // From before entries named their proposal: our member, erased, no op.
    applyPage(db, "L1", G, 1, [header(ME, 1, M, null)], 20);
    const m = message(db, M);
    expect(m?.sender_id).not.toBe("ALEX");
    expect(principal(db, m?.sender_id ?? "")?.kind).toBe("remote");
    // The log goes on.
    applyPage(
      db,
      "L1",
      G,
      1,
      [
        full(2, "message.created", "01JMSG0000000000000000000B", {
          kind: "message.created",
          message: messageOf("01JMSG0000000000000000000B", [OWNER, "ALEX"], "next"),
          mentions: [],
          files: [],
          targets: [],
        }),
      ],
      21,
    );
  });

  test("an upgraded owner names the proposals its receipts still hold", () => {
    // A v43 owner: a linked member's post logged, its receipt retained.
    const path = older(
      43,
      `INSERT INTO meta(key, value) VALUES ('project_id', 'ME');
       INSERT INTO principals(id, name, kind, account_id, role, created_at) VALUES ('ALEX', 'alex', 'human', 'acc', 'owner', 1);
       INSERT INTO principals(id, name, kind, account_id, role, created_at, remote_project_id, remote_principal_id)
         VALUES ('R', 'P/X', 'remote', NULL, NULL, 1, 'P', 'X');
       INSERT INTO groups(id, name, history, pins, created_by, created_at) VALUES ('G', 'ops', 'all', 'members', 'ALEX', 1);
       INSERT INTO shared_groups(group_id, shared_at) VALUES ('G', 1);
       INSERT INTO events(type, object_id, payload, created_at) VALUES ('message.created', 'M1', '{}', 5);
       INSERT INTO messages(id, seq, chat_kind, chat_id, thread_id, sender_id, kind, body, selectors, hops, priority, created_at)
         VALUES ('M1', (SELECT MAX(seq) FROM events), 'group', 'G', 'M1', 'R', 'text', 'hi', '{}', 0, 'normal', 5);
       INSERT INTO group_events(group_id, gseq, epoch, event_id, kind, message_id, body, original_digest, at)
         VALUES ('G', 1, 1, 'E1', 'message.created', 'M1', '{}', 'd', 5);
       INSERT INTO operations(principal, endpoint, key, request_digest, status, response, expires_at)
         VALUES ('R', 'fed propose L1', 'OPX', x'00', 201, '{"message_id":"M1"}', 9999999999999);`,
    );
    const db = openProject(path, "ME");
    const e = groupEvents(db, "G", 0, 10)[0];
    expect([e?.proposal, e?.body, e?.original_digest]).toEqual(["OPX", "{}", "d"]);
    closeProject(db);
  });
});
