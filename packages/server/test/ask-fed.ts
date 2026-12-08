/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Two linked projects on two servers for the ask tests: `shop` (A, with
// Ticket site#1 Ready) and `shopb` (B, with its group #ops). Delivery runs as
// federation passes that the tests drive, as for delegation.

import { read, write } from "@hitmeup/store/src/conn.ts";
import { enqueueAsk } from "@hitmeup/store/src/project/work-ask-outbox.ts";
import { fedPass } from "../src/fed/pass.ts";
import { getProjectDb } from "../src/projects.ts";
import { accept, fedTeam, invite, linkOf } from "./fed-support.ts";
import { ready } from "./runs.ts";
import { call, type Json, ok, type Team } from "./team.ts";

export type Peer = Team & { url: string };

export const T1 = "/requests/site/tickets/1";
export const SEND = { title: "Need an API", text: "Add /v1/x please." };

/** A path of team `t`'s project API. */
export const path = (t: Team, rest: string) => `/v1/projects/${t.name}${rest}`;
export const get = (t: Team, who: string, rest: string) =>
  ok(call(t.srv, "GET", path(t, rest), who));
export const post = (t: Team, who: string, rest: string, body: unknown) =>
  call(t.srv, "POST", path(t, rest), who, body);

/** Project `shop` (A, Ticket site#1 Ready) linked to project `shopb` (B). */
export async function linkedPair(): Promise<[Peer, Peer]> {
  const a = await fedTeam("shop");
  const b = await fedTeam("shopb");
  await ok(accept(b, { code: await invite(a, a.alex) }));
  await ready(a);
  return [a, b];
}

/** Federation passes on every server, a few times over, so what one sends the other answers. */
export async function passes(teams: readonly Team[], rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i++) for (const t of teams) await fedPass(t.srv.state);
}

/** Move every manual clock on by `ms`, so a retry that waits comes due. */
export function later(ms: number, ...teams: Team[]): void {
  for (const t of teams) t.srv.clock.advance(ms);
}

/** The rows of `sql` (one number `n`) in `t`'s project database, opened as it is now. */
export const count = (t: Team, sql: string): number =>
  read(
    getProjectDb(t.srv.state.projects, t.pid),
    (c) => c.query<{ n: number }, []>(sql).get()?.n ?? 0,
  );

/** What `t` has in its ask outbox and has not sent. */
export const unsent = (t: Team): number =>
  count(
    t,
    "SELECT count(*) AS n FROM work_ask_outbox WHERE sent_at IS NULL AND abandoned_at IS NULL",
  );

/** Run `sql` on `t`'s project database (a test sets a state that the API would not). */
export function exec(t: Team, sql: string): void {
  write(getProjectDb(t.srv.state.projects, t.pid), (c) => c.run(sql));
}

/** A sends the ask from site#1 to B; the Ticket as it shows it. */
export function sendAsk(a: Team, b: Team, key = "k1"): Promise<Json> {
  return ok(post(a, a.alex, `${T1}/ask`, { ...SEND, project: b.pid, idempotency_key: key }));
}

/** B's Request code of the one Request in its Inbox. */
export async function inboxCode(b: Team): Promise<string> {
  const items = (await get(b, b.alex, "/requests?state=inbox")).items ?? [];
  if (items.length !== 1) throw new Error(`${items.length} Requests in Inbox`);
  return String(items[0]?.code);
}

/** B tells A, through its outbox, what its Request is now (the asked project's word). */
export function tell(b: Team, ask: unknown, u: Record<string, unknown>): void {
  const db = getProjectDb(b.srv.state.projects, b.pid);
  write(db, (c) =>
    enqueueAsk(
      c,
      linkOf(b).id,
      String(ask),
      "in",
      { kind: "update", request: null, state: null, outcome: null, data: null, ...u },
      b.srv.clock.nowMs(),
    ),
  );
}

/** The thread of the Ticket as A shows it: what was said, by whom, from where, and where it stands. */
export const said = (v: unknown): unknown[] =>
  ((v as Json).messages as Json[]).map((m) => [
    m.body,
    (m.author as Json).name,
    (m.author as Json).project,
    m.pos,
  ]);
