/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Two linked projects for the ask commands: A (acme) has a Ticket site#1 in
// Ready, B (home) has the group #ops. Delivery between the two is the
// federation's; here B hears the offer, and each side hears the other's
// messages and words, through the store, as the signed path will carry them.

import { expect } from "bun:test";
import { ulid } from "@hitmeup/proto";
import { getProjectDb } from "@hitmeup/server/src/projects.ts";
import type { ProjectDb } from "@hitmeup/store/src/project/index.ts";
import { type Link, links } from "@hitmeup/store/src/project/links.ts";
import { workRequest } from "@hitmeup/store/src/project/work.ts";
import {
  workReceiveAsk,
  workReceiveAskUpdate,
} from "@hitmeup/store/src/project/work-ask-receive.ts";
import { EXIT_OK } from "../src/index.ts";
import type { Harness } from "./harness.ts";
import { webProfile } from "./hosting.ts";
import { linkedPair, ok } from "./linked-support.ts";
import { projectId } from "./messaging-support.ts";

export type Json = Record<string, unknown>;

export const S = ["-p", "shop"];

export interface Pair {
  a: Harness;
  b: Harness;
  dbA: ProjectDb;
  dbB: ProjectDb;
  /** The link in A to B, and the link in B to A. */
  linkA: Link;
  linkB: Link;
}

/** A with Ticket site#1 Ready, B with #ops and a seed Request, linked. */
export async function askPair(): Promise<Pair> {
  const [a, b] = await linkedPair();
  // B is not answering on its own here: do not wait for its Request code.
  a.vars.HMU_ASK_WAIT_MS = "0";
  for (const h of [a, b]) {
    expect(await h.login()).toBe(EXIT_OK);
    await ok(h, ["project", "new", "shop"]);
    await webProfile(h);
  }
  await ok(a, [...S, "group", "new", "review"]);
  const out = await ok(a, [...S, "link", "invite", "--share", "#review"]);
  const code = out.split("\n").find((l) => l.startsWith("hmu-link:"));
  if (code === undefined) throw new Error(out);
  await ok(b, [...S, "link", "accept", code]);
  await ok(a, [...S, "group", "new", "dev"]);
  await ok(b, [...S, "group", "new", "ops"]);
  await ok(b, [...S, "request", "new", "#ops", "Seed", "--code", "seed"]);
  await ok(a, [...S, "request", "new", "#dev", "Site", "--text", "One page."]);
  await ok(a, [...S, "request", "move", "site", "shaping"]);
  await ok(a, [...S, "request", "spec", "site", "Goal: one page."]);
  await ok(a, [...S, "request", "move", "site", "building", "--if-rev", "3"]);
  await ok(a, [...S, "ticket", "new", "site", "Write", "the", "page", "-c", "it opens"]);
  const dbA = getProjectDb(a.srv.state.projects, projectId(a, "shop"));
  const dbB = getProjectDb(b.srv.state.projects, projectId(b, "shop"));
  const linkA = links(dbA)[0];
  const linkB = links(dbB)[0];
  if (linkA === undefined || linkB === undefined) throw new Error("no link");
  return { a, b, dbA, dbB, linkA, linkB };
}

/** B hears the offer of ask `id`: a Request in its Inbox; its code. */
export function offered(p: Pair, id: string, title: string, text: string): string {
  const seed = workRequest(p.dbB, "seed");
  if (seed === null) throw new Error("no seed");
  const mid = ulid();
  const r = workReceiveAsk(
    p.dbB,
    {
      link: p.linkB.id,
      id,
      origin_project: "shop",
      ticket_name: "site#1",
      ticket_title: "Write the page",
      title,
      text,
      asker: "alex",
    },
    { actor: seed.created_by, role: null, now: Date.now() },
    {
      msg: {
        id: mid,
        chat_kind: "group",
        chat_id: seed.chat_id,
        thread_id: mid,
        reply_to: null,
        sender_id: seed.created_by,
        kind: "event",
        body: "Request from shop",
        selectors: "{}",
        refs: null,
        hops: 0,
        priority: "normal",
        deliver_by: null,
        created_at: Date.now(),
        session_id: null,
        attachments: [],
        expires_at: null,
        collect_until: null,
        remote_targets: [],
        directory: null,
        authority: null,
      },
      recipients: [],
      limits: { fanout: 100, inbox_wake: 100, urgent_reserve: 0, sender_rate: null },
    },
  );
  return r.code;
}

/** A hears B's word about ask `id`. */
export function heard(
  p: Pair,
  id: string,
  u: { request?: string; state?: string; outcome?: string; data?: string },
): boolean {
  return workReceiveAskUpdate(
    p.dbA,
    {
      link: p.linkA.id,
      id,
      request: u.request ?? null,
      state: u.state ?? null,
      outcome: u.outcome ?? null,
      data: u.data ?? null,
    },
    null,
    Date.now(),
  );
}
