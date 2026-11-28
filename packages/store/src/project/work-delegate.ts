/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Durable delegation fences, local repository mappings and signed outbox
// data (hitmeup-store project/work_delegate.rs). A Ticket delegated over a
// link is `out` here and `in` at the peer; the submodules are
// work-delegate-{parts,delivery,inbound,outbound,runner}.ts.

import type { Database } from "bun:sqlite";
import { read, write } from "../conn.ts";
import { StoreError } from "../error.ts";
import { immediate } from "../tx.ts";
import type { ProjectDb } from "./index.ts";
import { type By, changedTx, logTx, type Ticket } from "./work.ts";
import { senderTx } from "./work-sender.ts";
import { adminTx, repoTx } from "./work-setup.ts";

export { cancelPeer, endEdited } from "./work-delegate-delivery.ts";
export * from "./work-delegate-inbound.ts";
export * from "./work-delegate-outbound.ts";
export { editGuard, freeze, moveGuard, order, part, workPeerPart } from "./work-delegate-parts.ts";
export {
  claimGuard,
  finishRun,
  liveGuard,
  originMove,
  peerClaimed,
  peerOne,
  peerProfile,
  peerRef,
  peerWriting,
  retryPurpose,
  revokeTx,
  verifyHead,
} from "./work-delegate-runner.ts";

export interface Mapping {
  link_id: string;
  name: string;
  repo: string;
  url: string;
  branch: string;
  chat_id: string;
  owner: string;
  rev: number;
}

export interface Delegation {
  id: string;
  link_id: string;
  direction: string;
  generation: number;
  ticket_id: string;
  ticket_rev: number;
  request_id: string | null;
  local_ticket: string | null;
  mapping: string;
  repo: string;
  url: string;
  branch: string;
  expected_base: string;
  profile: string | null;
  actor: string;
  state: string;
  brief: string;
  artifact: string | null;
  map_rev: number;
  offer_rev: number | null;
  peer_reason: string | null;
}

/** The commit a delegation starts from: the previous head it carries, or its expected base. */
export function openingCommit(c: Database, d: Delegation): string {
  const r = c
    .query<{ s: string }, [string, string]>(
      "SELECT coalesce(json_extract(?1,'$.previous.head'),?2) AS s",
    )
    .get(d.brief, d.expected_base);
  if (r === null) throw new StoreError({ kind: "sqlite", message: "Query returned no rows" });
  return r.s;
}

export const COLS = `id,link_id,direction,generation,ticket_id,ticket_rev,request_id,local_ticket,
 mapping,repo,url,branch,expected_base,profile,actor,state,brief,artifact,map_rev,offer_rev,peer_reason`;

export function getDelegation(
  c: Database,
  link: string,
  id: string,
  direction: string,
): Delegation | null {
  return c
    .query<Delegation, [string, string, string]>(
      `SELECT ${COLS} FROM work_delegations WHERE link_id=?1 AND id=?2 AND direction=?3`,
    )
    .get(link, id, direction);
}

/** Ticket `ticket`'s newest delegation out that is not cancelled or revoked. */
export function outbound(c: Database, ticket: string): Delegation | null {
  return c
    .query<Delegation, [string]>(
      `SELECT ${COLS} FROM work_delegations WHERE local_ticket=?1 AND direction='out'
        AND state NOT IN ('cancelled','revoked') ORDER BY ticket_rev DESC, id DESC LIMIT 1`,
    )
    .get(ticket);
}

/** The delegation Request `request` came in by, if it did. */
export function inbound(c: Database, request: string): Delegation | null {
  return c
    .query<Delegation, [string]>(
      `SELECT ${COLS} FROM work_delegations WHERE request_id=?1 AND direction='in'`,
    )
    .get(request);
}

export const outActive = (d: Delegation) =>
  !["cancelled", "revoked", "accepted", "refused"].includes(d.state);

/** Whether a change of Ticket `t` needs the peer's consent. */
export function needsConsent(c: Database, t: Ticket): boolean {
  if (inbound(c, t.request_id) !== null) return true;
  const d = outbound(c, t.id);
  return d !== null && carriesProof(d);
}

export const carriesProof = (d: Delegation) => d.state === "returned" || d.state === "accepted";

export function linkActive(c: Database, link: string): boolean {
  return (
    c
      .query<{ x: number }, [string]>(
        "SELECT EXISTS(SELECT 1 FROM links WHERE id=?1 AND state='active' AND peer_link_id IS NOT NULL) AS x",
      )
      .get(link)?.x === 1
  );
}

export function peerMap(c: Database, link: string, name: string): Mapping | null {
  return c
    .query<Mapping, [string, string]>(
      `SELECT link_id,name,repo,url,branch,chat_id,owner,rev FROM work_peer_maps
        WHERE link_id=?1 AND name=?2`,
    )
    .get(link, name);
}

/** Whether `repo` is still configured with this url and base branch. */
export function current(c: Database, repo: string, url: string, branch: string): boolean {
  const r = repoTx(c, repo);
  return r !== null && r.url === url && r.base === branch;
}

export const mappingCurrent = (c: Database, m: Mapping) =>
  linkActive(c, m.link_id) && current(c, m.repo, m.url, m.branch);

/** Queue `event` (JSON) of delegation `d` for its peer. */
export function enqueue(c: Database, d: Delegation, event: string, now: number): void {
  c.query(
    `INSERT INTO work_peer_outbox(link_id,delegation_id,direction,generation,event,next_at)
        VALUES(?1,?2,?3,?4,json_object('id',?2,'generation',?4,'ticket_id',?5,'ticket_rev',?6,
             'mapping',?7,'expected_base',?8,'event',json(?9)),?10)`,
  ).run(
    d.link_id,
    d.id,
    d.direction,
    d.generation,
    d.ticket_id,
    d.ticket_rev,
    d.mapping,
    d.expected_base,
    event,
    now,
  );
}

/** Journal Ticket `t`'s move to `to` as `op`, and tell the streams. */
export function changed(
  c: Database,
  t: Ticket,
  to: string,
  by: By,
  op: string,
  note: string | null,
  line: string | null,
): void {
  logTx(c, "ticket", t.id, t.rev + 1, op, by.actor, [t.state, to], note, line, by.now);
  changedTx(c, "ticket", t.id, t.chat_id, to, t.rev + 1, by.now);
}

/** A refusal is current until the next local change of this Ticket. */
export function workRefusalIsCurrent(db: ProjectDb, t: Ticket): boolean {
  return read(
    db,
    (c) =>
      c
        .query<{ x: number }, [string, number]>(
          `SELECT EXISTS(SELECT 1 FROM work_log WHERE item_kind='ticket'
            AND item_id=?1 AND rev=?2 AND op='delegation_refused') AS x`,
        )
        .get(t.id, t.rev)?.x === 1,
  );
}

export const workPeerMapping = (db: ProjectDb, link: string, name: string) =>
  read(db, (c) => peerMap(c, link, name));

/** Map name `name` of link `link` to repository `repo`, filed in chat `chat`. */
export function workSetPeerMapping(
  db: ProjectDb,
  link: string,
  name: string,
  repo: string,
  chat: string,
  by: By,
): void {
  write(db, (c) =>
    immediate(c, (tx) => {
      adminTx(tx, by.actor);
      senderTx(tx, db.projectId, chat, by, null);
      if (!linkActive(tx, link)) throw new StoreError({ kind: "not_found" });
      const r = repoTx(tx, repo);
      if (r === null) throw new StoreError({ kind: "not_found" });
      tx.query(
        `INSERT INTO work_peer_maps(link_id,name,repo,url,branch,chat_id,owner)
                VALUES(?1,?2,?3,?4,?5,?6,?7) ON CONFLICT(link_id,name) DO UPDATE
                SET repo=excluded.repo,url=excluded.url,branch=excluded.branch,chat_id=excluded.chat_id,owner=excluded.owner,
                    rev=work_peer_maps.rev+1
                WHERE (work_peer_maps.repo,work_peer_maps.url,work_peer_maps.branch,work_peer_maps.chat_id,work_peer_maps.owner)
                    IS NOT (excluded.repo,excluded.url,excluded.branch,excluded.chat_id,excluded.owner)`,
      ).run(link, name, r.name, r.url, r.base, chat, by.actor);
    }),
  );
}

export const workOutbound = (db: ProjectDb, ticket: string) => read(db, (c) => outbound(c, ticket));
export const workOutboundDelegation = (db: ProjectDb, link: string, id: string) =>
  read(db, (c) => getDelegation(c, link, id, "out"));
export const workInbound = (db: ProjectDb, request: string) => read(db, (c) => inbound(c, request));
export const workPeerDelegation = (db: ProjectDb, link: string, id: string) =>
  read(db, (c) => getDelegation(c, link, id, "in"));
