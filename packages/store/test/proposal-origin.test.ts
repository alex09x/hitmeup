/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A post into a replica obeys what a local send obeys, inside the queuing
// transaction (hitmeup-store tests/proposal_origin.rs): an agent session's
// reply takes the parent's delivery (never while another session holds
// it), and the sender's rate counts. Its copy wakes our agents by their own
// sender policy, judged for the proven local sender.

import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { editAgent } from "../src/project/agent-admin.ts";
import { createAgent } from "../src/project/agents.ts";
import { delivery } from "../src/project/deliveries.ts";
import { groupByName, putGroupMember } from "../src/project/groups.ts";
import { createProject, type ProjectDb } from "../src/project/index.ts";
import { insertLink } from "../src/project/links.ts";
import { insertPrincipal } from "../src/project/principals.ts";
import { proposalFailed, queuedProposals, settleProposal } from "../src/project/proposal-sends.ts";
import { type Origin, proposal, propose } from "../src/project/proposals.ts";
import { applyPage } from "../src/project/replica-apply.ts";
import { full, G, link, ME, messageOf, OWNER, ops, person } from "./replica-support.ts";
import { tempDir, thrown } from "./support.ts";

function setup(): { db: ProjectDb; path: string; local: string } {
  const path = join(tempDir(), "projects/ME/project.db");
  const db = createProject(path, ME);
  insertPrincipal(db, person("ALEX"));
  insertLink(db, link(ops(), "ALEX"));
  return { db, path, local: groupByName(db, "acme-ops")?.id ?? "" };
}

const post = (text: string, replyTo: string | null = null, sender = "AG1") =>
  JSON.stringify({
    sender,
    grant_epoch: 1,
    kind: "text",
    body: text,
    priority: "normal",
    reply_to: replyTo,
  });

const op = (i: number) => `01JP0P${String(i).padStart(20, "0")}`;

function agent(db: ProjectDb, local: string, id: string, wakeFrom: string[] | null = null): void {
  createAgent(db, { ...person(id, "agent"), account_id: null }, "acc-ALEX", "ALEX", 7);
  putGroupMember(db, local, id, "member", "ALEX", 8);
  if (wakeFrom !== null) editAgent(db, "ALEX", id, { wake_from: wakeFrom }, null, null, 9);
}

const as = (
  sender: string,
  rate: number | null = null,
  session: string | null = null,
  reply: string | null = null,
): Origin => ({
  sender,
  session,
  reply_to: reply,
  rate,
});

const queue = (
  db: ProjectDb,
  local: string,
  i: number,
  origin: Origin,
  request: string,
  at: number,
) => propose(db, op(i), local, origin, request, at, null, () => "");

describe("proposal origin", () => {
  test("an agent's proposals count against its rate", () => {
    const { db, local } = setup();
    agent(db, local, "AG1");
    for (const i of [0, 1])
      expect("new" in queue(db, local, i, as("AG1", 2), post("x"), 100 + i)).toBe(true);
    expect(thrown(() => queue(db, local, 2, as("AG1", 2), post("x"), 103)).kind).toBe(
      "rate_limited",
    );
    expect(proposal(db, op(2))).toBeNull();
    // A person has no rate.
    queue(db, local, 3, as("ALEX"), post("x"), 104);
  });

  test("an agent session's reply takes the parent's delivery, or is refused", () => {
    const { db, path, local } = setup();
    agent(db, local, "AG1");
    // The parent in the replica, delivered to AG1, leased by session S2 (a
    // fixture: the session's device isn't needed here).
    const c = new Database(path);
    c.run(`PRAGMA foreign_keys=OFF;
           INSERT INTO events(type, object_id, payload, created_at) VALUES ('x','P1','{}',1);
           INSERT INTO messages(id, seq, chat_kind, chat_id, thread_id, sender_id, kind, body, selectors, hops, priority, created_at)
             VALUES ('P1', (SELECT MAX(seq) FROM events), 'group', '${local}', 'P1', 'ALEX', 'text', 'do it', '{}', 0, 'normal', 1);
           INSERT INTO sessions(id, agent_id, device_id, label, token_hash, generation, started_at, token_expires_at)
             VALUES ('S1','AG1','D1','one',x'01',1,1,9999999999999), ('S2','AG1','D1','two',x'02',1,1,9999999999999);
           INSERT INTO deliveries(message_id, recipient_id, attention, reason, state, updated_at, lease_session_id, lease_expires_at)
             VALUES ('P1','AG1','wake','mentioned','delivered',1,'S2',9999999999999);`);
    expect(
      thrown(() => queue(db, local, 1, as("AG1", null, "S1", "P1"), post("done", "P1"), 50)).kind,
    ).toBe("delivery_taken");
    expect(proposal(db, op(1))).toBeNull();
    expect(
      c
        .query<{ s: string }, []>(
          "SELECT lease_session_id AS s FROM deliveries WHERE message_id='P1'",
        )
        .get()?.s,
    ).toBe("S2");
    c.close();
    // The holding session's reply is queued and keeps the delivery.
    expect("new" in queue(db, local, 2, as("AG1", null, "S2", "P1"), post("done", "P1"), 51)).toBe(
      true,
    );
  });

  test("a failing proposal waits longer, and never holds back the others", () => {
    const { db, local } = setup();
    queue(db, local, 1, as("ALEX"), post("x"), 10);
    queue(db, local, 2, as("ALEX"), post("y"), 11);
    proposalFailed(db, op(1), "the owner answered 503", 60_000, 20);
    const due = (at: number, n: number) => queuedProposals(db, n, at).map((p) => p.op_id);
    expect(due(21, 1)).toEqual([op(2)]);
    expect(due(20 + 59_999, 10)).not.toContain(op(1));
    expect(due(20 + 60_000, 10)).toContain(op(1));
    const p = proposal(db, op(1));
    expect([p?.attempts, p?.last_error]).toEqual([1, "the owner answered 503"]);
  });

  test("a proven local sender's copy wakes by our agent's own policy", () => {
    const { db, local } = setup();
    agent(db, local, "AG2", ["owner"]);
    agent(db, local, "AG4", ["@carol"]);
    const request = JSON.stringify({
      sender: "ALEX",
      grant_epoch: 1,
      kind: "text",
      body: "go",
      priority: "normal",
    });
    queue(db, local, 1, as("ALEX"), request, 10);
    const [m1, m2] = ["01JMSG0000000000000000000A", "01JMSG0000000000000000000B"];
    settleProposal(db, op(1), "L1", { accepted: { message_id: m1, gseq: 1 } }, 20);
    const t = (pid: string) => ({
      principal: { project_id: ME, principal_id: pid },
      attention: "wake",
      reason: "mentioned",
    });
    const created = (
      gseq: number,
      id: string,
      sender: readonly [string, string],
      targets: unknown[],
    ) =>
      full(gseq, "message.created", id, {
        kind: "message.created",
        message: messageOf(id, sender, "go"),
        mentions: [],
        files: [],
        targets,
      });
    applyPage(
      db,
      "L1",
      G,
      1,
      [
        created(1, m1, [ME, "ALEX"], [t("AG2"), t("AG4")]),
        created(2, m2, [OWNER, "S1"], [t("AG2")]),
      ],
      30,
    );
    const att = (m: string, pid: string) => delivery(db, m, pid)?.attention;
    expect([att(m1, "AG2"), att(m1, "AG4"), att(m2, "AG2")]).toEqual([
      "wake",
      "passive",
      "passive",
    ]);
  });
});
