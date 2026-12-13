/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The release train, read side and the urgent flag (no Rust counterpart). A
// group that ended `done` as merged after the migration of the train carries
// `for_train` and waits for a train until one takes it (`train_id`); a group
// that was `done`, `releasing` or `waiting_for_person` for a release before has
// `for_train` 0 and keeps its own release: it never waits for a train. The
// train is due by the first of three rules: a group is urgent (at once), the
// settings' number of groups wait (at once), or the settings' hours have
// passed since the last release.

import type { Database } from "bun:sqlite";
import type { groups } from "@hitmeup/proto";
import { read, write } from "../conn.ts";
import { immediate } from "../tx.ts";
import { now, type ProjectDb } from "./index.ts";
import { groupTx, type RequestGroup } from "./request-groups.ts";
import { authorizedTx } from "./request-groups-combine.ts";
import { touchTx } from "./request-groups-write.ts";
import { effectiveTx } from "./settings.ts";
import { atRev } from "./work.ts";
import { rule } from "./work-sender.ts";

const HOUR_MS = 3_600_000;

/** The merged groups that wait for a train, oldest first. */
export function waitingGroupsTx(c: Database): RequestGroup[] {
  return c
    .query<{ id: string }, []>(
      `SELECT id FROM request_groups
        WHERE state='done' AND for_train=1 AND train_id IS NULL ORDER BY seq`,
    )
    .all()
    .map((g) => groupTx(c, g.id) as RequestGroup);
}

/** The merged groups that wait for the next release, oldest first. */
export const groupsWaitingForTrain = (db: ProjectDb): RequestGroup[] => read(db, waitingGroupsTx);

/**
 * When the newest release finished (unix ms), or null when none did: a train
 * that released, or an old release of one group (`released_at`). A group that
 * only ended as merged is no release.
 */
export function lastReleaseAtTx(c: Database): number | null {
  return (
    c
      .query<{ at: number | null }, []>(
        `SELECT max(at) AS at FROM (
           SELECT max(released_at) AS at FROM release_trains
           UNION ALL SELECT max(released_at) AS at FROM request_groups)`,
      )
      .get()?.at ?? null
  );
}

/** When the newest release finished, or null when none did. */
export const lastReleaseAt = (db: ProjectDb): number | null => read(db, lastReleaseAtTx);

/**
 * When the next train is due and by which rule, or null when no group waits.
 * The urgent rule and the groups rule give `at` (now); the hours rule gives the
 * last release plus the hours, which may be past. With no release yet, the
 * hours count from the oldest waiting group's merge.
 */
export function trainDueTx(c: Database, at: number): groups.TrainDue | null {
  const waiting = waitingGroupsTx(c);
  if (waiting.length === 0) return null;
  if (waiting.some((g) => g.urgent)) return { at, reason: "urgent" };
  const since = lastReleaseAtTx(c) ?? Math.min(...waiting.map((g) => g.merged_at ?? g.updated_at));
  const byHours = since + effectiveTx(c, "release_train_hours") * HOUR_MS;
  const enough = waiting.length >= effectiveTx(c, "release_train_groups");
  // Enough groups wait: due now, also when the hours deadline already passed (the groups rule
  // is the one that holds at this moment); otherwise the hours deadline.
  return enough ? { at, reason: "groups" } : { at: byHours, reason: "hours" };
}

/** When the next train is due (`at`, by default now) and why; null when no group waits. */
export const trainDue = (db: ProjectDb, at: number = now(db)): groups.TrainDue | null =>
  read(db, (c) => trainDueTx(c, at));

/** Why group `g` may not be marked urgent, or null when it may. */
function notMarkable(g: RequestGroup, c: Database): string | null {
  const row = c
    .query<{ for_train: number; train_id: string | null }, [string]>(
      "SELECT for_train, train_id FROM request_groups WHERE id=?1",
    )
    .get(g.id) as { for_train: number; train_id: string | null };
  if (row.train_id !== null) return `Group ${g.code} is already in a release train.`;
  // `done` with no train flag, `releasing` and a merged group that waits for a person are the
  // old per-group release: urgency means nothing there.
  const own =
    g.released_at !== null ||
    g.release_failed_at !== null ||
    g.state === "releasing" ||
    (g.state === "done" && row.for_train === 0) ||
    (g.state === "waiting_for_person" && g.merged_at !== null);
  return own
    ? `Group ${g.code} is already released (${g.state}): it cannot be marked urgent.`
    : null;
}

/**
 * Mark group `key` (id or code) as urgent (a hotfix: the train is due at once and
 * takes it along) or clear the mark, as a person who owns or administers the
 * project. An open group or one merged and waiting for a train may be marked; a
 * group already in a train or released is refused. `ifRev` is the revision the
 * caller saw. Setting the mark a group already has changes nothing.
 */
export function setGroupUrgent(
  db: ProjectDb,
  key: string,
  urgent: boolean,
  ifRev: number | null,
  by: string,
): RequestGroup {
  return write(db, (c) =>
    immediate(c, (tx) => {
      authorizedTx(tx, by);
      const g = groupTx(tx, key);
      if (g === null) throw rule(`There is no group ${key}.`);
      if (ifRev !== null) atRev(g.rev, ifRev);
      const why = notMarkable(g, tx);
      if (why !== null) throw rule(why);
      if (g.urgent === urgent) return g;
      tx.query("UPDATE request_groups SET urgent=?2 WHERE id=?1").run(g.id, urgent ? 1 : 0);
      touchTx(tx, g.id, now(db));
      return groupTx(tx, g.id) as RequestGroup;
    }),
  );
}
