/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What a delegation allows the board's Runs and moves (hitmeup-store
// project/work_delegate/runner.rs): the peer's ref, the guards of a claim
// and a live Run, what a Run's end tells the origin, and how a revoked link
// ends its delegations.

import type { Database } from "bun:sqlite";
import { delegation } from "@hitmeup/proto";
import { read } from "../conn.ts";
import { StoreError } from "../error.ts";
import type { ProjectDb } from "./index.ts";
import { type By, type Post, personMayAct, type Ticket, ticketTx } from "./work.ts";
import { holdRefusal } from "./work-ask.ts";
import { revokeAsks } from "./work-ask-end.ts";
import {
  COLS,
  carriesProof,
  type Delegation,
  enqueue,
  inbound,
  outActive,
  outbound,
} from "./work-delegate.ts";
import { cancelNotice, reason, retirePeer } from "./work-delegate-delivery.ts";
import { cancelOrigin } from "./work-delegate-outbound.ts";
import { advance } from "./work-delegate-parts.ts";
import { candidateTx } from "./work-review.ts";
import type { Run } from "./work-runs.ts";
import { rule } from "./work-sender.ts";

const gone = () => new StoreError({ kind: "run_gone" });

/** The ref a peer's Run `id` of Request `r` publishes to, when `r` came by a delegation. */
export function peerRef(c: Database, r: string, id: string): string | null {
  const d = inbound(c, r);
  return d === null
    ? null
    : `refs/heads/hmu/delegation/${d.id.toLowerCase()}/${d.generation}/${id.toLowerCase()}`;
}

export function claimGuard(c: Database, t: Ticket, purpose: string): void {
  if (inbound(c, t.request_id) !== null) throw rule(delegation.CONSENT_REQUIRED);
  // A Ticket that waits for its ask to another project is taken by no Runner.
  const held = holdRefusal(c, t.id);
  if (held !== null) throw held;
  const d = outbound(c, t.id);
  if (d !== null) {
    if (carriesProof(d) && (purpose === "verify" || purpose === "review"))
      throw rule(delegation.CONSENT_REQUIRED);
    if (outActive(d)) throw rule("The Ticket waits for its delegated result.");
  }
  if (purpose === "verify") throw gone();
}

export function liveGuard(c: Database, r: Run, t: Ticket): void {
  if (inbound(c, t.request_id) !== null) throw gone();
  if (r.purpose === "verify" || r.purpose === "review") {
    const d = outbound(c, t.id);
    if (d !== null && carriesProof(d)) throw gone();
  }
}

/** An origin check attests the exact returned head and the pinned base. */
export function verifyHead(c: Database, r: Run, t: Ticket, base: string, head: string): void {
  if (r.purpose !== "verify") return;
  const d = outbound(c, t.id);
  if (d === null || d.state !== "returned" || d.artifact === null) throw gone();
  const exact = c
    .query<{ x: number | null }, [string, string]>("SELECT json_extract(?1,'$.head')=?2 AS x")
    .get(d.artifact, head)?.x;
  if (exact !== 1 || d.expected_base !== base) {
    throw rule("An origin check must attest the exact returned head and pinned base.");
  }
}

/** A peer's first claim of Ticket `ticket` of Request `r`: the delegation is building. */
export function peerClaimed(c: Database, r: string, ticket: string, now: number): void {
  const d = inbound(c, r);
  if (d === null || (d.state !== "admitted" && d.state !== "blocked")) return;
  c.query(
    `UPDATE work_delegations SET state='building',local_ticket=?3,updated_at=?4,peer_reason=NULL
            WHERE link_id=?1 AND id=?2 AND direction='in'`,
  ).run(d.link_id, d.id, ticket, now);
  enqueue(c, d, '{"kind":"status","state":"building"}', now);
}

/** What a Run's end on a peer's Ticket tells the origin: its status, the next part, or the result. */
export function finishRun(
  db: ProjectDb,
  tx: Database,
  t: Ticket,
  r: Run,
  green: boolean,
  blocked: boolean,
  by: By,
  post: Post | null,
): void {
  const now = by.now;
  const d = inbound(tx, t.request_id);
  if (d === null || (d.state !== "admitted" && d.state !== "building")) return;
  if (!green) {
    const failed =
      tx
        .query<{ tail: string | null }, [string | null]>(
          `SELECT json_extract(value,'$.tail') AS tail FROM json_each(?1,'$.checks')
            WHERE json_extract(value,'$.exit') IS NOT 0 AND coalesce(json_extract(value,'$.skipped'),0)=0 LIMIT 1`,
        )
        .get(r.facts)?.tail ?? null;
    const said = [r.why, failed].find((s) => s !== null && s.trim() !== "");
    const why = reason(said ?? "The peer's checks did not pass.");
    const state = blocked ? "blocked" : "building";
    tx.query(
      `UPDATE work_delegations SET state=?3,peer_reason=?4,updated_at=?5
            WHERE link_id=?1 AND id=?2 AND direction='in'`,
    ).run(d.link_id, d.id, state, why, now);
    const event =
      tx
        .query<{ j: string }, [string, string]>(
          "SELECT json_object('kind','status','state',?1,'reason',?2) AS j",
        )
        .get(state, why)?.j ?? "";
    enqueue(tx, d, event, now);
    return;
  }
  if (!advance(db, tx, d, t, r, by, post)) return;
  if (r.head_sha === null || r.ref_name === null) throw gone();
  const report =
    r.report === null
      ? null
      : [...r.report]
          .filter((ch) => ch !== "\u{0}")
          .slice(0, 500)
          .join("");
  const artifact =
    tx
      .query<{ j: string }, [string, string, string | null]>(
        "SELECT json_object('head',?1,'ref',?2,'report',?3) AS j",
      )
      .get(r.head_sha, r.ref_name, report)?.j ?? "";
  const event =
    tx
      .query<{ j: string }, [string]>(
        "SELECT json_object('kind','result','artifact',json(?1)) AS j",
      )
      .get(artifact)?.j ?? "";
  tx.query(
    "UPDATE work_delegations SET state='returned',artifact=?3,updated_at=?4 WHERE id=?1 AND link_id=?2 AND direction='in'",
  ).run(d.id, d.link_id, artifact, now);
  enqueue(tx, d, event, now);
}

/** Inside the revoke of link `link`: every open delegation over it ends. */
export function revokeTx(db: ProjectDb, tx: Database, link: string, now: number): void {
  revokeAsks(db, tx, link, now);
  const items = tx
    .query<Delegation, [string]>(
      `SELECT ${COLS} FROM work_delegations WHERE link_id=?1 AND state NOT IN ('cancelled','revoked','accepted','refused')`,
    )
    .all(link);
  for (const d of items) {
    if (d.direction === "in") {
      retirePeer(tx, d, now);
      tx.query(
        "UPDATE work_delegations SET state='revoked',updated_at=?3 WHERE id=?1 AND link_id=?2 AND direction='in'",
      ).run(d.id, d.link_id, now);
      continue;
    }
    const t = d.local_ticket === null ? null : ticketTx(tx, d.local_ticket);
    if (t !== null && !["done", "cancelled", "superseded", "queue", "accepted"].includes(t.state)) {
      cancelOrigin(db, tx, d, t, { actor: d.actor, role: null, now }, null, "revoked", null);
    }
  }
}

/** What a local move of a delegated Ticket `t` to `to` does to its delegation out. */
export function originMove(c: Database, t: Ticket, to: string, by: By): void {
  const d = outbound(c, t.id);
  if (d === null || !outActive(d)) return;
  let state: string;
  if (to === "ready" && t.state === "ready" && personMayAct(t.waits) && d.state === "returned")
    return;
  if (to === "accepted" && t.state === "review" && d.state === "returned") {
    const human = c
      .query<{ x: number }, [string]>("SELECT kind='human' AS x FROM principals WHERE id=?1")
      .get(by.actor);
    if (human === null) throw new StoreError({ kind: "sqlite", message: "Query returned no rows" });
    if (
      human.x !== 1 ||
      (t.waits !== "person" && t.waits !== "no_runner") ||
      checkedCandidate(c, t) === null
    ) {
      throw rule("A person may accept only after a green origin check and the review step.");
    }
    state = "accepted";
  } else if (to === "cancelled" || to === "superseded") {
    cancelNotice(c, d, by.now);
    state = "cancelled";
  } else throw rule("Use the delegation cancel or return command to move this Ticket.");
  c.query(
    "UPDATE work_delegations SET state=?3,updated_at=?4 WHERE link_id=?1 AND id=?2 AND direction='out'",
  ).run(d.link_id, d.id, state, by.now);
}

/** The Ticket's candidate when it is a green origin check. */
function checkedCandidate(c: Database, t: Ticket): string | null {
  const r = candidateTx(c, t);
  if (r === null || r.purpose !== "verify") return null;
  const green = c
    .query<{ x: number }, [string | null]>(
      `SELECT coalesce(json_array_length(?1,'$.checks')>0,0)
        AND NOT EXISTS(SELECT 1 FROM json_each(?1,'$.checks')
            WHERE json_extract(value,'$.left') IS NOT 1
              AND (json_extract(value,'$.exit') IS NOT 0 OR json_extract(value,'$.skipped') IS 1)) AS x`,
    )
    .get(r.facts)?.x;
  return green === 1 ? r.id : null;
}

/** The green origin check of `t` and the reviewer whose verdict is on it; null when there is no such check. */
export function workDelegationCheck(db: ProjectDb, t: Ticket): { reviewer: string | null } | null {
  return read(db, (c) => {
    const verified = checkedCandidate(c, t);
    if (verified === null) return null;
    const reviewer =
      c
        .query<{ agent_id: string }, [string, string]>(
          `SELECT agent_id FROM work_runs
                WHERE ticket_id=?1 AND candidate_id=?2 AND purpose='review' AND state='done' AND verdict IS NOT NULL
                ORDER BY ended_at DESC,id DESC LIMIT 1`,
        )
        .get(t.id, verified)?.agent_id ?? null;
    return { reviewer };
  });
}

/** A retry of a Ticket whose delegated result came back checks it at the origin. */
export function retryPurpose(c: Database, t: Ticket, fallback: string): string {
  return outbound(c, t.id)?.state === "returned" ? "verify" : fallback;
}

export function peerWriting(c: Database, req: string): void {
  const d = inbound(c, req);
  if (d !== null && d.state !== "admitted" && d.state !== "building") {
    throw rule("Admit the current delegation before writing work.");
  }
}

/** A delegation takes one peer Ticket: `fresh` more would not exceed it. */
export function peerOne(c: Database, req: string, fresh: number): void {
  peerWriting(c, req);
  if (inbound(c, req) === null) return;
  const count =
    c
      .query<{ n: number }, [string]>(
        "SELECT count(*) AS n FROM work_tickets WHERE request_id=?1 AND state NOT IN ('superseded','cancelled')",
      )
      .get(req)?.n ?? 0;
  if (count + fresh > 1) throw rule("This delegation takes one peer Ticket.");
}

export function peerProfile(c: Database, req: string, profile: string | null): void {
  const d = inbound(c, req);
  if (d !== null && d.profile !== profile) throw rule("Use the local profile chosen at admission.");
}
