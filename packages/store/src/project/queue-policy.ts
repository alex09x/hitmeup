/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Which queue device may land a candidate (hitmeup-store
// project/queue_policy.rs): a device's reported policy of profiles, and the
// roster of live devices that can act in the Ticket's group.

import type { Database } from "bun:sqlite";
import { delegation, type OwnerSeatReason, REBUILD } from "@hitmeup/proto";
import { read } from "../conn.ts";
import { StoreError } from "../error.ts";
import { now as clock, type ProjectDb } from "./index.ts";
import { ownerSeatReason } from "./owner-seat.ts";
import { type Caller, eligible, group } from "./queue.ts";
import { type Ticket, ticketTx } from "./work.ts";
import { alreadyDone } from "./work-already-done.ts";
import { needsConsent } from "./work-delegate.ts";
import { pinned } from "./work-git-authors.ts";
import { deviceTx, type Run, runTx } from "./work-runs.ts";

/** Whether some accepted candidate of `repo` waits because the caller's device policy rules it out. */
export function queueProfileWaits(db: ProjectDb, caller: Caller, repo: string): boolean {
  return read(db, (c) => {
    const now = clock(db);
    const device = deviceTx(c, caller.agent, caller.session, now);
    if (device === null) throw new StoreError({ kind: "forbidden" });
    const rows = c
      .query<{ id: string; build: string }, [string]>(
        `SELECT t.id AS id,b.id AS build FROM work_tickets t
                JOIN work_runs b ON b.id=t.accepted_candidate_id
                WHERE t.state='accepted' AND t.queue_hold=0 AND b.repo=?1`,
      )
      .all(repo);
    for (const { id, build } of rows) {
      const t = ticketTx(c, id);
      const b = runTx(c, build);
      if (t === null || b === null) throw new StoreError({ kind: "not_found" });
      if (group(c, db.projectId, t, caller.agent, now) && capability(c, device, b) === false)
        return true;
    }
    return false;
  });
}

/** Whether device `device`'s reported policy allows build `b`; null while it reported none. */
export function capability(c: Database, device: string, b: Run): boolean | null {
  const row = c
    .query<{ allowed: string | null }, [string]>(
      "SELECT allowed FROM work_queue_devices WHERE device_id=?1",
    )
    .get(device);
  if (row === null) throw new StoreError({ kind: "sqlite", message: "Query returned no rows" });
  return row.allowed === null ? null : allows(c, row.allowed, b);
}

export function allows(c: Database, policy: string, b: Run): boolean {
  return (
    c
      .query<{ x: number }, [string, string, number, string, string, string]>(
        `SELECT EXISTS(SELECT 1 FROM json_each(?1) j JOIN work_profiles p
             ON p.name=?2 AND p.rev=?3
           WHERE j.value->>'profile'=p.name COLLATE BINARY AND j.value->>'rev'=p.rev
             AND j.value->>'sha256'=p.sha256 AND j.value->>'repo'=?4
             AND j.value->>'url'=?5 AND j.value->>'base'=?6) AS x`,
      )
      .get(policy, b.profile, b.profile_rev, b.repo, b.repo_url, b.base)?.x === 1
  );
}

/** The agent of a device that may land `b` of `t`, or why none may. */
export type Roster = { agent: string } | { why: string; seat?: OwnerSeatReason };

/**
 * Only devices that can act in the group can rule out a candidate. An
 * unreported policy leaves the entry eligible until the device polls.
 */
export function roster(c: Database, project: string, t: Ticket, b: Run, now: number): Roster {
  if (needsConsent(c, t)) return { why: delegation.CONSENT_REQUIRED };
  // An already-done candidate makes no commit: it needs no author.
  if (pinned(c, b.id) === null && !alreadyDone(b)) return { why: REBUILD };
  let anyLive = false;
  let anyGroup = false;
  let unknown: string | null = null;
  let seat: OwnerSeatReason | null = null;
  const allowed = eligible(c, b.repo, b.repo_url, b.base, (a, d) => {
    anyLive = true;
    if (!group(c, project, t, a, now)) {
      seat ??= ownerSeatReason(c, a, t.chat_id);
      return false;
    }
    anyGroup = true;
    const value = capability(c, d, b);
    if (value !== null) return value;
    unknown ??= a;
    return false;
  });
  if (allowed !== null) return { agent: allowed };
  if (!anyLive) return { why: "no_device" };
  if (!anyGroup)
    return seat === null ? { why: "no_group_device" } : { why: "no_group_device", seat };
  return unknown !== null ? { agent: unknown } : { why: "no_profile" };
}
