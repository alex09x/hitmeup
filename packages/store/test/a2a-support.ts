/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Shared fixtures of the A2A tests: ALEX (owner) issued peers `acme` and
// `beta`; BOB's agent AG is exposed to both.

import { Database } from "bun:sqlite";
import { join } from "node:path";
import { createA2aPeer, exposeToA2a } from "../src/project/a2a.ts";
import type { A2aPost } from "../src/project/a2a-tasks.ts";
import { createAgent } from "../src/project/agents.ts";
import type { Authority } from "../src/project/fed-authority.ts";
import { createProject, type ProjectDb } from "../src/project/index.ts";
import type { Recipient } from "../src/project/message-types.ts";
import { type NewMessage, sendMessageOnce } from "../src/project/messages.ts";
import { insertPrincipal } from "../src/project/principals.ts";
import { ME, person } from "./replica-support.ts";
import { tempDir } from "./support.ts";

export const human = (id: string, role: string) => ({ ...person(id), role });

export interface Fx {
  db: ProjectDb;
  path: string;
  peer: string;
  other: string;
  sql: (q: string) => void;
}

export function setup(): Fx {
  const path = join(tempDir(), "projects/ME/project.db");
  const db = createProject(path, ME);
  insertPrincipal(db, human("ALEX", "owner"));
  insertPrincipal(db, human("BOB", "member"));
  createAgent(
    db,
    { ...human("AG", "member"), kind: "agent", account_id: null },
    "acc-BOB",
    "BOB",
    2,
  );
  const peer = createA2aPeer(db, "acme", "ALEX", new Uint8Array(32).fill(7), null, 10);
  const other = createA2aPeer(db, "beta", "ALEX", new Uint8Array(32).fill(8), null, 10);
  exposeToA2a(db, "AG", peer, "BOB", 11);
  exposeToA2a(db, "AG", other, "BOB", 11);
  const sql = (q: string) => {
    const c = new Database(path);
    c.run(q);
    c.close();
  };
  return { db, path, peer, other, sql };
}

/** A request by `peer` (credential byte `cred`) to AG. */
export function post(
  [peer, cred]: readonly [string, number],
  task: string,
  newTask: boolean,
  ctx: string,
  newContext: boolean,
  key: string,
): A2aPost {
  return {
    peer_id: peer,
    agent_id: "AG",
    task_id: task,
    new_task: newTask,
    context_id: ctx,
    new_context: newContext,
    a2a_message_id: key,
    digest: new TextEncoder().encode(key),
    credential: new Uint8Array(32).fill(cred),
  };
}

/** Where a message goes: its id, thread, DM and sender. */
export type Where = readonly [id: string, thread: string, chat: string, sender: string];

/** Send a message into a DM under `authority`, waking `to`. */
export function sendAs(
  db: ProjectDb,
  [id, thread, chat, sender]: Where,
  authority: Authority,
  to: readonly Recipient[],
  over: Partial<NewMessage> = {},
): void {
  const m: NewMessage = {
    id,
    chat_kind: "dm",
    chat_id: chat,
    thread_id: thread,
    reply_to: null,
    sender_id: sender,
    kind: "text",
    body: `body of ${id}`,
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
    authority,
    ...over,
  };
  sendMessageOnce(
    db,
    m,
    [],
    to,
    { fanout: 10, inbox_wake: 10, urgent_reserve: 1, sender_rate: 100 },
    null,
    () => "",
  );
}

/** A peer's request into its DM with AG, waking AG. */
export const request = (db: ProjectDb, where: Where, p: A2aPost) =>
  sendAs(db, where, { kind: "a2a", post: p }, [
    { principal_id: "AG", attention: "wake", reason: "dm" },
  ]);

/** Whether `f` was refused because what allowed it no longer holds. */
export function lost(f: () => void): boolean {
  try {
    f();
    return false;
  } catch (e) {
    return (e as { kind?: string }).kind === "authority_lost";
  }
}
