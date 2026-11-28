/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Send rules shared by native posts and posts through a link (hitmeup-store
// tests/send_rules.rs): one rate counter for an agent's messages and
// proposals, whichever comes first; an imported copy from a proven local
// agent wakes by the recipient's policy as a native send would (its owner's
// sponsor seat counts); an agent recipient whose owner left the group after
// the send was resolved is not sent to.

import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { editAgent } from "../src/project/agent-admin.ts";
import { createAgent } from "../src/project/agents.ts";
import { delivery } from "../src/project/deliveries.ts";
import { groupByName, putGroupMember, removeGroupMember } from "../src/project/groups.ts";
import { createProject, type ProjectDb } from "../src/project/index.ts";
import { insertLink } from "../src/project/links.ts";
import { message } from "../src/project/message-reads.ts";
import type { Recipient } from "../src/project/message-types.ts";
import { sendMessageOnce } from "../src/project/messages.ts";
import { insertPrincipal } from "../src/project/principals.ts";
import { settleProposal } from "../src/project/proposal-sends.ts";
import { propose } from "../src/project/proposals.ts";
import { applyPage } from "../src/project/replica-apply.ts";
import { full, G, link, ME, messageOf, ops, person } from "./replica-support.ts";
import { tempDir, thrown } from "./support.ts";

function setup(): { db: ProjectDb; local: string } {
  const path = join(tempDir(), "projects/ME/project.db");
  const db = createProject(path, ME);
  insertPrincipal(db, person("ALEX"));
  insertLink(db, link(ops(), "ALEX"));
  const c = new Database(path);
  c.run("INSERT INTO groups(id, name, created_by, created_at) VALUES ('CI','ci','ALEX',1)");
  c.close();
  return { db, local: groupByName(db, "acme-ops")?.id ?? "" };
}

const agent = (db: ProjectDb, id: string) =>
  createAgent(db, { ...person(id, "agent"), account_id: null }, "acc-ALEX", "ALEX", 7);

function native(
  db: ProjectDb,
  id: string,
  sender: string,
  recipients: Recipient[],
  rate: number | null,
): void {
  const m = {
    id,
    chat_kind: "group",
    chat_id: "CI",
    thread_id: id,
    reply_to: null,
    sender_id: sender,
    kind: "text",
    body: "native",
    selectors: "{}",
    refs: null,
    hops: 0,
    priority: "normal",
    deliver_by: null,
    created_at: 100,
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
    recipients,
    { fanout: 10, inbox_wake: 10, urgent_reserve: 0, sender_rate: rate },
    null,
    () => "",
  );
}

const proposeAs = (
  db: ProjectDb,
  local: string,
  sender: string,
  op: string,
  request: object,
  rate: number | null,
  at = 100,
) =>
  propose(
    db,
    op,
    local,
    { sender, session: null, reply_to: null, rate },
    JSON.stringify(request),
    at,
    null,
    () => "",
  );

const op = (x: string) => `01JP0P0000000000000000000${x}`;

describe("send rules", () => {
  test("one rate counts an agent's messages and proposals, whichever comes first", () => {
    const a = setup();
    agent(a.db, "AG1");
    const req = (body: string) => ({ sender: "AG1", grant_epoch: 1, body });
    proposeAs(a.db, a.local, "AG1", op("A"), req(op("A")), 2);
    proposeAs(a.db, a.local, "AG1", op("B"), req(op("B")), 2);
    expect(thrown(() => native(a.db, "N1", "AG1", [], 2)).kind).toBe("rate_limited");
    const b = setup();
    agent(b.db, "AG1");
    native(b.db, "N1", "AG1", [], 2);
    native(b.db, "N2", "AG1", [], 2);
    expect(thrown(() => proposeAs(b.db, b.local, "AG1", op("C"), req(op("C")), 2)).kind).toBe(
      "rate_limited",
    );
  });

  test("a proven local agent wakes by its owner's sponsor seat, as natively", () => {
    const { db, local } = setup();
    agent(db, "AGS");
    agent(db, "AGR");
    // AGS posts in #ci, where its owner alex is only a sponsor; AGR wakes
    // only for #ci's posters.
    putGroupMember(db, "CI", "ALEX", "sponsor", "ALEX", 8);
    putGroupMember(db, "CI", "AGS", "member", "ALEX", 8);
    putGroupMember(db, local, "AGR", "member", "ALEX", 8);
    editAgent(db, "ALEX", "AGR", { wake_from: ["#ci"] }, null, null, 9);
    proposeAs(
      db,
      local,
      "AGS",
      op("A"),
      { sender: "AGS", grant_epoch: 1, kind: "text", body: "go" },
      null,
      10,
    );
    const m = "01JMSG0000000000000000000A";
    settleProposal(db, op("A"), "L1", { accepted: { message_id: m, gseq: 1 } }, 11);
    const body = {
      kind: "message.created",
      message: { ...messageOf(m, [ME, "AGS"], "go", { proposal: op("A") }), sender_kind: "agent" },
      mentions: [],
      files: [],
      targets: [
        {
          principal: { project_id: ME, principal_id: "AGR" },
          attention: "wake",
          reason: "mentioned",
        },
      ],
    };
    applyPage(db, "L1", G, 1, [full(1, "message.created", m, body)], 20);
    expect(delivery(db, m, "AGR")?.attention).toBe("wake");
  });

  test("an agent whose owner left after resolution is not sent to", () => {
    const { db } = setup();
    agent(db, "AG");
    putGroupMember(db, "CI", "ALEX", "sponsor", "ALEX", 8);
    putGroupMember(db, "CI", "AG", "member", "ALEX", 8);
    const toAg = (): Recipient[] => [
      { principal_id: "AG", attention: "wake", reason: "mentioned" },
    ];
    native(db, "N1", "ALEX", toAg(), null);
    // Resolved while alex sponsored #ci; alex leaves before the send commits.
    removeGroupMember(db, "CI", "ALEX", "ALEX", 9);
    expect(thrown(() => native(db, "N2", "ALEX", toAg(), null)).kind).toBe("directory_changed");
    expect(message(db, "N2")).toBeNull();
  });
});
