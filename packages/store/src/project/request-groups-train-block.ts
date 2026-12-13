/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What keeps a release train and an old per-group release apart (no Rust
// counterpart). A legacy release (a group with `for_train` 0 that has its own
// release) is open while the group is `releasing`, or `waiting_for_person`
// with `release_failed_at` set; a `done` group never is. While one is open in
// a repository, no train of that repository starts, is listed or is claimed;
// and while a train of a repository is held (a Run claimed it), the retry of a
// legacy release of that repository is refused. A repository that cannot be
// told (null) blocks on either side.

import type { Database } from "bun:sqlite";
import { releaseRepoTx } from "./request-groups-release-tag.ts";

/** Whether two repository names are the same (both known). */
export const sameRepo = (a: string | null, b: string | null): boolean =>
  a !== null && b !== null && a.toLowerCase() === b.toLowerCase();

/** Whether two repositories may collide: the same, or either cannot be told. */
const collide = (a: string | null, b: string | null): boolean =>
  a === null || b === null || sameRepo(a, b);

/** The code of the train of sequence number `seq` (`t3`). */
export const trainCode = (seq: number): string => `t${seq}`;

/** The repository of group `id`'s own release: its `release_repo`, else the one of its branch. */
export function legacyRepoTx(c: Database, id: string): string | null {
  const g = c
    .query<{ repo: string | null; branch: string | null }, [string]>(
      "SELECT release_repo AS repo, branch FROM request_groups WHERE id=?1",
    )
    .get(id);
  if (g === null) return null;
  return g.repo ?? releaseRepoTx(c, g.branch);
}

/** The ids of the groups whose own (legacy) release is open, oldest first. */
export function openLegacyIdsTx(c: Database): string[] {
  return c
    .query<{ id: string }, []>(
      `SELECT id FROM request_groups
        WHERE for_train=0 AND train_id IS NULL
          AND (state='releasing' OR (state='waiting_for_person' AND release_failed_at IS NOT NULL))
        ORDER BY seq`,
    )
    .all()
    .map((g) => g.id);
}

/** The repositories of the open legacy releases (null: one that cannot be told). */
function openLegacyReposTx(c: Database): (string | null)[] {
  return openLegacyIdsTx(c).map((id) => legacyRepoTx(c, id));
}

/** Whether an open legacy release blocks the trains of repository `repo`. */
export function legacyBlocksTx(c: Database, repo: string | null): boolean {
  return openLegacyReposTx(c).some((r) => collide(r, repo));
}

/** The code of a held train whose repository collides with `repo`, or null. */
export function heldTrainTx(c: Database, repo: string | null): string | null {
  const held = c
    .query<{ seq: number; repo: string | null }, []>(
      `SELECT seq, release_repo AS repo FROM release_trains
        WHERE state='releasing' AND started_at IS NOT NULL ORDER BY seq`,
    )
    .all()
    .find((t) => collide(t.repo, repo));
  return held === undefined ? null : trainCode(held.seq);
}

/** Whether any train is held (a Run claimed it), other than `except`. */
export function anyHeldTx(c: Database, except: string | null = null): boolean {
  return (
    c
      .query<{ id: string }, [string]>(
        `SELECT id FROM release_trains
          WHERE state='releasing' AND started_at IS NOT NULL AND id<>?1 LIMIT 1`,
      )
      .get(except ?? "") !== null
  );
}
