/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A proposal's copy from the owner's log (hitmeup-store tests/proposals.rs,
// the two tests that apply the log): a copy names our member only for what
// it proposed at the accepted position; an unanswered one that went out is
// reconciled by its copy; the owner's erasure erases the proposal's text.

import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { groupByName } from "../src/project/groups.ts";
import { createProject, type ProjectDb } from "../src/project/index.ts";
import { insertLink } from "../src/project/links.ts";
import { message } from "../src/project/message-reads.ts";
import { insertPrincipal } from "../src/project/principals.ts";
import {
  proposalSending,
  proposalUnsettled,
  settleProposal,
} from "../src/project/proposal-sends.ts";
import { type Origin, proposal, propose } from "../src/project/proposals.ts";
import { applyPage, type Incoming } from "../src/project/replica-apply.ts";
import { full, G, link, ME, messageOf, OWNER, ops, person } from "./replica-support.ts";
import { tempDir } from "./support.ts";

const OP = "01JP0P00000000000000000000";
const MSG = "01JMSG0000000000000000000A";
const ALEX: Origin = { sender: "ALEX", session: null, reply_to: null, rate: null };

function setup(): { db: ProjectDb; local: string } {
  const db = createProject(join(tempDir(), "projects/ME/project.db"), ME);
  insertPrincipal(db, person("ALEX"));
  insertLink(db, link(ops(), "ALEX"));
  return { db, local: groupByName(db, "acme-ops")?.id ?? "" };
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

/** The owner's creation of `id` at `gseq`, sent by `project`'s ALEX saying `text`, naming proposal `op`. */
function named(
  project: string,
  gseq: number,
  id: string,
  text: string,
  op: string | null = null,
): Incoming {
  return full(gseq, "message.created", id, {
    kind: "message.created",
    message: messageOf(id, [project, "ALEX"], text, { proposal: op }),
    mentions: [],
    files: [],
    targets: [],
  });
}

const queue = (db: ProjectDb, local: string, op: string, text: string, at: number) =>
  propose(db, op, local, ALEX, post(text), at, null, () => "");

describe("proposal copies", () => {
  test("a copy names our member only for what it proposed, where it was accepted", () => {
    const { db, local } = setup();
    queue(db, local, OP, "safe", 10);
    settleProposal(db, OP, "L1", { accepted: { message_id: MSG, gseq: 1 } }, 21);
    // Another text, another message or another position under alex: refused.
    expect(() => applyPage(db, "L1", G, 1, [named(ME, 1, MSG, "evil")], 22)).toThrow();
    expect(() =>
      applyPage(db, "L1", G, 1, [named(ME, 1, "01JMSG0000000000000000000B", "safe")], 22),
    ).toThrow();
    const filler = named(OWNER, 1, "01JMSG0000000000000000000C", "x");
    expect(() => applyPage(db, "L1", G, 1, [filler, named(ME, 2, MSG, "safe")], 22)).toThrow();
    // Exactly what was proposed, where it was accepted: alex's own.
    applyPage(db, "L1", G, 1, [named(ME, 1, MSG, "safe")], 23);
    const m = message(db, MSG);
    expect([m?.sender_id, m?.chat_id]).toEqual(["ALEX", local]);
    // The owner can't change what alex said: its edit is not applied.
    const edit = {
      kind: "message.edited",
      message_id: MSG,
      revision: 1,
      body: "evil",
      edited_at: 30,
    };
    applyPage(db, "L1", G, 1, [full(2, "message.edited", MSG, edit)], 31);
    expect(message(db, MSG)?.body).toBe("safe");
    // The owner erases it: the proposal's text goes too, its intent stays.
    const del = { kind: "message.deleted", message_id: MSG, reason: "deleted" };
    applyPage(db, "L1", G, 1, [full(3, "message.deleted", MSG, del)], 32);
    const p = proposal(db, OP);
    expect(p?.request).not.toContain("safe");
    expect(p?.request).toContain("grant_epoch");
  });

  test("an unanswered proposal that went out is reconciled by its copy, a refused one never", () => {
    const { db, local } = setup();
    const [never, sent] = ["01JP0P0000000000000000000N", "01JP0P0000000000000000000S"];
    queue(db, local, never, "a", 10);
    queue(db, local, sent, "b", 11);
    proposalSending(db, sent, 12);
    proposalUnsettled(db, never, "L1", "link gone", 20);
    proposalUnsettled(db, sent, "L1", "link gone", 20);
    // The owner had logged it: its copy (naming it) is alex's, and settles it.
    applyPage(db, "L1", G, 1, [named(ME, 1, MSG, "b", sent)], 30);
    expect(message(db, MSG)?.sender_id).toBe("ALEX");
    const p = proposal(db, sent);
    expect([p?.status, p?.message_id, p?.owner_gseq]).toEqual(["accepted", MSG, 1]);
    // A refused one is never reconciled.
    expect(() =>
      applyPage(db, "L1", G, 1, [named(ME, 2, "01JMSG0000000000000000000X", "a", never)], 31),
    ).toThrow();
  });
});
