/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A queue device's claim of the next entry on its repository base
// (hitmeup-store project/queue_claim.rs). A claim is keyed: a repeat
// answers with the same entry while the device still holds that fence.

import type { Database } from "bun:sqlite";
import { delegation } from "@hitmeup/proto";
import { write } from "../conn.ts";
import { StoreError } from "../error.ts";
import { record } from "../ops.ts";
import { immediate } from "../tx.ts";
import { now as clock, type ProjectDb } from "./index.ts";
import { projectPauseTx } from "./pause.ts";
import {
  type Caller,
  COLUMNS,
  type Entry,
  entry,
  intent,
  type Key,
  keyRecord,
  LEASE_MS,
  note,
  OPEN,
  pick,
  queueRow,
  report,
} from "./queue.ts";
import { allows } from "./queue-policy.ts";
import { type By, type Post, ticketTx } from "./work.ts";
import { needsConsent } from "./work-delegate.ts";
import { lineTx } from "./work-run-end.ts";
import { deviceTx, runTx } from "./work-runs.ts";
import { senderTx } from "./work-sender.ts";

interface ClaimScope {
  device: string;
  repo: string;
  url: string;
  branch: string;
}

const endpoint = (s: ClaimScope) => `queue:claim:${s.repo}`;
const gone = () => new StoreError({ kind: "run_gone" });

/** An enrollment reports its policy for a new claim. A replay is read-only and must still hold its lease. */
export function queueBeginClaim(
  db: ProjectDb,
  caller: Caller,
  repo: string,
  key: string,
  policy: string,
): Entry | null {
  return queueBeginClaimMode(db, caller, repo, key, policy, false);
}

export function queueBeginClaimMode(
  db: ProjectDb,
  caller: Caller,
  repo: string,
  key: string,
  policy: string,
  replayOnly: boolean,
): Entry | null {
  return write(db, (c) =>
    immediate(c, (tx) => {
      const now = clock(db);
      const s = scope(tx, caller, repo, now);
      const again = replayClaim(db, tx, caller, s, key, policy, now);
      if (again !== null || replayOnly || projectPauseTx(tx) !== null) return again;
      tx.query(
        "UPDATE work_queue_devices SET allowed=?2 WHERE device_id=?1 AND allowed IS NOT ?2",
      ).run(s.device, policy);
      return null;
    }),
  );
}

/** Claim the next entry of `repo` for the caller's device. `post`: the line for that entry (its id and the line). */
export function queueClaim(
  db: ProjectDb,
  caller: Caller,
  repo: string,
  key: Key,
  policy: string,
  post: readonly [number, Post] | null,
  max: number,
): Entry | null {
  return write(db, (c) =>
    immediate(c, (tx) => {
      const now = clock(db);
      const s = scope(tx, caller, repo, now);
      const again = replayClaim(db, tx, caller, s, key.key, policy, now);
      if (again !== null || projectPauseTx(tx) !== null) return again;
      const rows = tx
        .query<Parameters<typeof queueRow>[0], [string, string]>(
          `SELECT ${COLUMNS} FROM work_queue WHERE url=?1 AND branch=?2
                AND phase IN (${OPEN}) ORDER BY (phase='waiting'),id`,
        )
        .all(s.url, s.branch)
        .map(queueRow);
      const q = pick(tx, rows, s.repo, now);
      if (q === null) return null;
      const t = ticketTx(tx, q.ticket);
      if (t === null) throw new StoreError({ kind: "not_found" });
      const by: By = { actor: caller.agent, role: null, now };
      const mine = post !== null && post[0] === q.id ? post[1] : null;
      if (!intent(q)) {
        if (mine === null) return null;
        senderTx(tx, db.projectId, t.chat_id, by, Math.min(t.request_seq, t.created_seq));
        permit(tx, q, policy);
      }
      const phase = intent(q) ? "unknown" : "checking";
      tx.query(
        "UPDATE work_queue SET phase=?2,device_id=?3,fence=fence+1,lease_until=?4 WHERE id=?1",
      ).run(q.id, phase, s.device, now + LEASE_MS);
      record(tx, keyRecord(key, s.device, endpoint(s), `${q.id}:${q.fence + 1}`));
      const body =
        phase === "unknown"
          ? "Landing, result unknown. The Queue is reading the remote."
          : "The Queue is checking the candidate.";
      const line = mine === null ? null : lineTx(db, tx, mine, note(t, body), max);
      report(tx, t, by, "queue_claimed", "queue", line);
      return entry(tx, q.id);
    }),
  );
}

const integer = (s: string) => (/^[+-]?\d+$/.test(s) ? Number(s) : null);

/** The entry a repeated claim `key` got, while the device still holds it. */
function replayClaim(
  db: ProjectDb,
  c: Database,
  caller: Caller,
  s: ClaimScope,
  key: string,
  policy: string,
  now: number,
): Entry | null {
  const saved = c
    .query<{ response: string }, [string, string, string, number]>(
      "SELECT response FROM operations WHERE principal=?1 AND endpoint=?2 AND key=?3 AND expires_at>?4",
    )
    .get(s.device, endpoint(s), key, now)?.response;
  if (saved === undefined) return null;
  const at = saved.indexOf(":");
  if (at < 0) throw gone();
  const id = integer(saved.slice(0, at));
  if (id === null) throw gone();
  const q = entry(c, id);
  if (
    q === null ||
    q.fence !== integer(saved.slice(at + 1)) ||
    q.device !== s.device ||
    q.until === null ||
    q.until <= now ||
    !["checking", "landing", "unknown"].includes(q.phase)
  ) {
    throw gone();
  }
  // The landing intent must be reconciled even if the group's seat ends.
  // Its hand-off contains only the landing data.
  if (!intent(q)) {
    const t = ticketTx(c, q.ticket);
    if (t === null) throw gone();
    senderTx(
      c,
      db.projectId,
      t.chat_id,
      { actor: caller.agent, role: null, now },
      Math.min(t.request_seq, t.created_seq),
    );
    permit(c, q, policy);
  }
  return q;
}

function scope(c: Database, caller: Caller, repo: string, now: number): ClaimScope {
  const device = deviceTx(c, caller.agent, caller.session, now);
  if (device === null) throw new StoreError({ kind: "forbidden" });
  const r = c
    .query<{ repo: string; url: string; branch: string }, [string, string, string]>(
      `SELECT repo,url,branch FROM work_queue_devices
         WHERE device_id=?1 AND agent_id=?2 AND repo=?3 AND revoked_at IS NULL`,
    )
    .get(device, caller.agent, repo);
  if (r === null) throw new StoreError({ kind: "forbidden" });
  return { ...r, device };
}

function permit(c: Database, q: Entry, policy: string): void {
  const ticket = ticketTx(c, q.ticket);
  if (ticket === null) throw new StoreError({ kind: "not_found" });
  if (needsConsent(c, ticket))
    throw new StoreError({ kind: "work_rule", message: delegation.CONSENT_REQUIRED });
  const build = runTx(c, q.candidate);
  if (build === null) throw new StoreError({ kind: "not_found" });
  if (!allows(c, policy, build)) throw new StoreError({ kind: "queue_policy_unavailable" });
}
