/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Proposals at the replica (hitmeup-store tests/proposals.rs): settled once
// over their own link; a keyed retry is looked up in the queuing
// transaction (six racing threads become six calls in turn); an unanswered
// one ends refused (never sent) or unknown (sent); failures wait longer
// each time. The parts that apply the owner's log come with the replicas.

import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { OpRecord } from "../src/ops.ts";
import { groupByName } from "../src/project/groups.ts";
import { createProject, openProject, type ProjectDb } from "../src/project/index.ts";
import { insertLink } from "../src/project/links.ts";
import { insertPrincipal } from "../src/project/principals.ts";
import {
  expireProposals,
  proposalFailed,
  proposalSending,
  proposalUnsettled,
  queuedProposals,
  retryWait,
  settleProposal,
} from "../src/project/proposal-sends.ts";
import {
  type Origin,
  type Proposal,
  proposal,
  propose,
  type Queued,
} from "../src/project/proposals.ts";
import { tempDir, thrown } from "./support.ts";

const OWNER = "01J0WNER000000000000000000";
const OG = "01JGR0VP000000000000000000";
const OP = "01JP0P00000000000000000000";
const MSG = "01JMSG0000000000000000000A";
const ALEX: Origin = { sender: "ALEX", session: null, reply_to: null, rate: null };

function setup(): { db: ProjectDb; path: string; local: string } {
  const path = join(tempDir(), "projects/ME/project.db");
  const db = createProject(path, "01JME00000000000000000000A");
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
  const local = groupByName(db, "acme-ops")?.id ?? "";
  return { db, path, local };
}

const post = (text: string) =>
  JSON.stringify({
    sender: "ALEX",
    grant_epoch: 1,
    kind: "text",
    body: text,
    priority: "normal",
    reply_to: null,
  });

function fresh(q: Queued): Proposal {
  if (!("new" in q)) throw new Error("not new");
  return q.new;
}

const none = () => "";

describe("proposals", () => {
  test("a proposal is settled once over its own link", () => {
    const { db, path, local } = setup();
    const p = fresh(propose(db, OP, local, ALEX, post("hi"), 10, null, none));
    expect([p.status, p.owner_project_id, p.group_id]).toEqual(["queued", OWNER, OG]);
    expect(queuedProposals(db, 10, 10)).toHaveLength(1);
    // Only into a replica.
    const c = new Database(path);
    c.run("INSERT INTO groups(id, name, created_by, created_at) VALUES ('G9','ours','ALEX',1)");
    c.close();
    expect(
      thrown(() => propose(db, "01JP0P00000000000000000001", "G9", ALEX, "{}", 11, null, none))
        .kind,
    ).toBe("not_found");
    const ok = { accepted: { message_id: MSG, gseq: 3 } };
    expect(settleProposal(db, OP, "L9", ok, 20)).toBe(false);
    expect(settleProposal(db, OP, "L1", ok, 21)).toBe(true);
    expect(settleProposal(db, OP, "L1", { refused: "late" }, 22)).toBe(false);
    const s = proposal(db, OP);
    expect([s?.status, s?.message_id, s?.owner_gseq]).toEqual(["accepted", MSG, 3]);
    expect(queuedProposals(db, 10, 30)).toEqual([]);
  });

  test("a keyed retry is looked up in the queuing transaction", () => {
    const { path, local } = setup();
    const op = (digest: string): OpRecord => ({
      principal: "ALEX",
      endpoint: "POST /v1/projects/p/messages",
      key: "k1",
      digest: new TextEncoder().encode(digest),
      status: 202,
      response: "",
      expires_at: 1_000_000,
    });
    // Six tries with the same key and request, each on its own connection:
    // one proposal, one reply.
    const replies = [0, 1, 2, 3, 4, 5].map((i) => {
      const db = openProject(path, "01JME00000000000000000000A");
      const q = propose(
        db,
        `01JP0P0000000000000000000${i}`,
        local,
        ALEX,
        post("once"),
        10,
        op("same"),
        (p) => p.op_id,
      );
      if ("new" in q) return q.new.op_id;
      expect(q.replayed.status).toBe(202);
      return q.replayed.response;
    });
    expect(new Set(replies).size).toBe(1);
    const db = openProject(path, "01JME00000000000000000000A");
    expect(queuedProposals(db, 100, 100)).toHaveLength(1);
    // The same key for another request never commits a second one.
    expect(
      thrown(() =>
        propose(
          db,
          "01JP0P0000000000000000000X",
          local,
          ALEX,
          post("other"),
          11,
          op("diff"),
          (p) => p.op_id,
        ),
      ).kind,
    ).toBe("idempotency_key_reused");
    expect(queuedProposals(db, 100, 100)).toHaveLength(1);
  });

  test("an unanswered proposal ends refused if never sent, else unknown", () => {
    const { db, local } = setup();
    const [never, sent] = ["01JP0P0000000000000000000N", "01JP0P0000000000000000000S"];
    fresh(propose(db, never, local, ALEX, post("a"), 10, null, none));
    fresh(propose(db, sent, local, ALEX, post("b"), 11, null, none));
    proposalSending(db, sent, 12);
    expect(proposalUnsettled(db, never, "L1", "link gone", 20)).toBe(true);
    expect(proposalUnsettled(db, sent, "L1", "link gone", 20)).toBe(true);
    expect(proposal(db, never)?.status).toBe("refused");
    expect(proposal(db, sent)?.status).toBe("unknown");
    // Expiry: the same rule for what is still queued too long.
    const [late, lateSent] = ["01JP0P0000000000000000000L", "01JP0P0000000000000000000M"];
    fresh(propose(db, late, local, ALEX, post("c"), 40, null, none));
    fresh(propose(db, lateSent, local, ALEX, post("d"), 40, null, none));
    proposalSending(db, lateSent, 41);
    expect(expireProposals(db, 50, 60)).toBe(2);
    expect(proposal(db, late)?.status).toBe("refused");
    expect(proposal(db, lateSent)?.status).toBe("unknown");
  });

  test("a failed attempt is retried later, and at least when the owner asked", () => {
    expect(retryWait(0, null)).toBe(5_000);
    expect(retryWait(3, null)).toBe(40_000);
    expect(retryWait(40, null)).toBe(3_600_000);
    expect(retryWait(0, 60_000)).toBe(60_000);
    expect(retryWait(0, Number.MAX_SAFE_INTEGER)).toBe(3_600_000);
    const { db, local } = setup();
    fresh(propose(db, OP, local, ALEX, post("hi"), 10, null, none));
    proposalFailed(db, OP, "503", null, 100);
    proposalFailed(db, OP, "503", 60_000, 200);
    const p = proposal(db, OP);
    expect([p?.attempts, p?.last_error]).toEqual([2, "503"]);
    expect(queuedProposals(db, 10, 200 + 59_999)).toEqual([]);
    expect(queuedProposals(db, 10, 200 + 60_000)).toHaveLength(1);
    expect(thrown(() => proposalFailed(db, "NOPE", "x", null, 1)).kind).toBe("sqlite");
  });
});
