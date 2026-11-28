/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A legacy FULL creation whose proposal the owner recovered from its
// receipts (hitmeup-server tests/legacy_full_export.rs): the owner's export
// names the op beside the frozen body (fullEntry), the puller keeps it
// (fullIncoming), and the proposer's unsettled proposal settles by it. A
// name that disagrees with the body's own, or a malformed one, is refused.

import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { open } from "@hitmeup/store/src/conn.ts";
import * as migrate from "@hitmeup/store/src/migrate.ts";
import { groupEvents } from "@hitmeup/store/src/project/group-log.ts";
import { groupByName } from "@hitmeup/store/src/project/groups.ts";
import { createProject, openProject, type ProjectDb } from "@hitmeup/store/src/project/index.ts";
import { insertLink } from "@hitmeup/store/src/project/links.ts";
import { message } from "@hitmeup/store/src/project/message-reads.ts";
import { insertPrincipal } from "@hitmeup/store/src/project/principals.ts";
import { proposalSending, proposalUnsettled } from "@hitmeup/store/src/project/proposal-sends.ts";
import { proposal, propose } from "@hitmeup/store/src/project/proposals.ts";
import { applyPage } from "@hitmeup/store/src/project/replica-apply.ts";
import { PROJECT } from "@hitmeup/store/src/schema/index.ts";
import { fullIncoming } from "../src/fed/replica.ts";
import { fullEntry } from "../src/routes/fed-groups.ts";
import { tempDir } from "./support.ts";

const OWNER = "01J0WNER000000000000000000";
const OG = "01JGR0VP000000000000000000";
const OP = "01JP0P0000000000000000000X";
const M1 = "01JMSG0000000000000000000A";
const ME = "01JME00000000000000000000A";
const G = { owner: OWNER, gid: OG };
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

/** The proposer: ALEX, linked to OWNER, which shares OG with it; its local copy of OG. */
function proposer(): { db: ProjectDb; local: string } {
  const db = createProject(join(tempDir(), "projects/ME/project.db"), ME);
  insertPrincipal(db, {
    id: "ALEX",
    name: "alex",
    kind: "human",
    account_id: "acc-ALEX",
    role: "owner",
    audit: false,
    about: null,
    created_at: 1,
    paused_at: null,
    removed_at: null,
    roles: [],
  });
  insertLink(db, {
    id: "L1",
    peer_project_id: OWNER,
    peer_name: "acme",
    peer_url: "https://acme.example",
    peer_keys: "[]",
    share_out: "[]",
    share_in: `[{"id":"${OG}","name":"ops","history":"all"}]`,
    allow_dm: false,
    state: "active",
    created_by: "ALEX",
    created_at: 5,
    revoked_at: null,
    peer_link_id: "01JB1NK0000000000000000000",
    alias: "acme",
  });
  return { db, local: groupByName(db, "acme-ops")?.id ?? "" };
}

/** The owner's legacy FULL body of M1 by the proposer's ALEX: no `$.message.proposal` in it. */
const legacyBody = (me: string) =>
  JSON.stringify({
    kind: "message.created",
    message: {
      id: M1,
      thread_id: M1,
      reply_to: null,
      sender: { project_id: me, principal_id: "ALEX" },
      sender_kind: "human",
      kind: "text",
      body: "ship it",
      priority: "normal",
      hops: 0,
      selectors: {},
      refs: null,
      created_at: 10,
      expires_at: null,
    },
    mentions: [],
    files: [],
    targets: [],
  });

/** An owner upgraded from v43: the creation logged FULL, its receipt retained; the op is recovered into the log. */
function owner(body: string): ProjectDb {
  const path = join(tempDir(), "projects/OWNER/project.db");
  mkdirSync(dirname(path), { recursive: true });
  const c = open(path);
  migrate.run(c, path, PROJECT.slice(0, 43));
  c.run(`INSERT INTO meta(key, value) VALUES ('project_id', '${OWNER}');
    INSERT INTO principals(id, name, kind, account_id, role, created_at) VALUES ('BOB', 'bob', 'human', 'acc', 'owner', 1);
    INSERT INTO principals(id, name, kind, account_id, role, created_at, remote_project_id, remote_principal_id)
      VALUES ('R', 'me/alex', 'remote', NULL, NULL, 1, 'ME', 'ALEX');
    INSERT INTO groups(id, name, history, pins, created_by, created_at) VALUES ('${OG}', 'ops', 'all', 'members', 'BOB', 1);
    INSERT INTO shared_groups(group_id, shared_at) VALUES ('${OG}', 1);
    INSERT INTO events(type, object_id, payload, created_at) VALUES ('message.created', '${M1}', '{}', 10);
    INSERT INTO messages(id, seq, chat_kind, chat_id, thread_id, sender_id, kind, body, selectors, hops, priority, created_at)
      VALUES ('${M1}', (SELECT MAX(seq) FROM events), 'group', '${OG}', '${M1}', 'R', 'text', 'ship it', '{}', 0, 'normal', 10);
    INSERT INTO group_events(group_id, gseq, epoch, event_id, kind, message_id, body, original_digest, at)
      VALUES ('${OG}', 1, 1, 'E1', 'message.created', '${M1}', json('${body}'), '${sha(body)}', 10);
    INSERT INTO operations(principal, endpoint, key, request_digest, status, response, expires_at)
      VALUES ('R', 'fed propose L1', '${OP}', x'00', 201, '{"message_id":"${M1}"}', 9999999999999);`);
  c.close();
  return openProject(path);
}

test("a recovered op travels beside a legacy FULL body and settles the proposal", () => {
  const { db: me, local } = proposer();
  const body = legacyBody(ME);
  const o = owner(body);
  // The proposer's post: sent, then unknown (the answer and the link were lost).
  const post = JSON.stringify({
    sender: "ALEX",
    grant_epoch: 1,
    kind: "text",
    body: "ship it",
    priority: "normal",
  });
  const alex = { sender: "ALEX", session: null, reply_to: null, rate: null };
  expect("new" in propose(me, OP, local, alex, post, 10, null, () => "")).toBe(true);
  proposalSending(me, OP, 11);
  proposalUnsettled(me, OP, "L1", "link gone", 15);
  // The owner's export: the frozen body, the recovered op beside it.
  const e = groupEvents(o, OG, 0, 10)[0];
  if (e === undefined || e.body === null) throw new Error("the owner's FULL entry");
  // The body stays as it was digested.
  expect(e.body).not.toContain(OP);
  const exported = fullEntry(e, e.body);
  expect(exported.proposal).toBe(OP);
  // The puller and the import: the proposal settles by it.
  const incoming = fullIncoming(exported, 1);
  expect(incoming.proposal).toBe(OP);
  applyPage(me, "L1", G, 1, [incoming], 20);
  const p = proposal(me, OP);
  expect([p?.status, p?.message_id]).toEqual(["accepted", M1]);
  expect(message(me, M1)?.sender_id).toBe("ALEX");
});

test("a named op must agree with the body and be well formed", () => {
  const { db: me } = proposer();
  // A body naming one op, an entry naming another: refused.
  const v = JSON.parse(legacyBody(ME)) as { message: Record<string, unknown> };
  v.message.proposal = "01JP0P0000000000000000000Y";
  const body = JSON.stringify(v);
  const entry: Record<string, unknown> = {
    gseq: 1,
    epoch: 1,
    event_id: "E1",
    kind: "message.created",
    message_id: M1,
    creation_gseq: null,
    original_digest: sha(body),
    at: 10,
    body,
    proposal: OP,
  };
  expect(() => applyPage(me, "L1", G, 1, [fullIncoming(entry, 1)], 20)).toThrow();
  expect(message(me, M1)).toBeNull();
  // A malformed op refuses the page at the puller.
  expect(() => fullIncoming({ ...entry, proposal: "not an id" }, 1)).toThrow();
  expect(() => fullIncoming({ ...entry, proposal: 7 }, 1)).toThrow();
});
