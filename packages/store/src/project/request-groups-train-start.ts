/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The start of a release train (no Rust counterpart). One train releases one
// repository: the repository of each waiting group is resolved
// (`releaseRepoTx`), and the train takes the repository of the first waiting
// group (urgent first, then oldest) that no open legacy release blocks, with
// every waiting group of that repository. Groups of other repositories wait
// for a later train; groups whose repository cannot be told form a train with
// no repository. A train starts only while no other train is open
// (`releasing` or `waiting_for_person`). A group merged after the start is not
// in it.

import type { Database } from "bun:sqlite";
import { type groups, ulid } from "@hitmeup/proto";
import { write } from "../conn.ts";
import { immediate } from "../tx.ts";
import { now, type ProjectDb } from "./index.ts";
import { authorizedTx } from "./request-groups-combine.ts";
import { releaseOnTx } from "./request-groups-release.ts";
import { releaseRepoTx } from "./request-groups-release-tag.ts";
import { trainDueTx } from "./request-groups-train.ts";
import { legacyBlocksTx, sameRepo, trainCode } from "./request-groups-train-block.ts";
import { type TrainView, trainRowTx, viewTx } from "./request-groups-train-view.ts";
import { rule } from "./work-sender.ts";

/** The open train (`releasing` or `waiting_for_person`), or null. */
export function openTrainTx(c: Database): { id: string; seq: number } | null {
  return c
    .query<{ id: string; seq: number }, []>(
      "SELECT id, seq FROM release_trains WHERE state IN ('releasing','waiting_for_person') ORDER BY seq LIMIT 1",
    )
    .get();
}

/** The repository a train would take now and its groups' ids, or null when none may go. */
function pickTx(c: Database): { repo: string | null; ids: string[] } | null {
  const waiting = c
    .query<{ id: string; branch: string | null }, []>(
      `SELECT id, branch FROM request_groups
        WHERE state='done' AND for_train=1 AND train_id IS NULL ORDER BY urgent DESC, seq`,
    )
    .all()
    .map((g) => ({ id: g.id, repo: releaseRepoTx(c, g.branch) }));
  const first = waiting.find((g) => !legacyBlocksTx(c, g.repo));
  if (first === undefined) return null;
  const same = (r: string | null) => (first.repo === null ? r === null : sameRepo(r, first.repo));
  return { repo: first.repo, ids: waiting.filter((g) => same(g.repo)).map((g) => g.id) };
}

/** Start a train for `due` at `at` when one may start; its id, or null. */
function startTx(c: Database, due: groups.TrainDue, at: number): string | null {
  if (openTrainTx(c) !== null) return null;
  const pick = pickTx(c);
  if (pick === null) return null;
  const id = ulid();
  const seq =
    (c.query<{ n: number | null }, []>("SELECT max(seq) AS n FROM release_trains").get()?.n ?? 0) +
    1;
  c.query(
    `INSERT INTO release_trains(id, seq, state, reason, due_at, release_repo, created_at, updated_at)
     VALUES (?1, ?2, 'releasing', ?3, ?4, ?5, ?6, ?6)`,
  ).run(id, seq, due.reason, due.at, pick.repo, at);
  const take = c.query(
    "UPDATE request_groups SET train_id=?2, rev=rev+1, updated_at=?3 WHERE id=?1",
  );
  for (const g of pick.ids) take.run(g, id, at);
  return id;
}

/**
 * Start the train that is due (in the job listing): the setting is on, the
 * due time has come, no train is open and some repository may go. Its id, or
 * null when none started.
 */
export function startDueTrain(db: ProjectDb): string | null {
  return write(db, (c) =>
    immediate(c, (tx) => {
      if (!releaseOnTx(tx)) return null;
      const at = now(db);
      const due = trainDueTx(tx, at);
      if (due === null || due.at > at) return null;
      return startTx(tx, due, at);
    }),
  );
}

/**
 * A person who owns or administers the project starts a train now (reason
 * `asked`), without waiting for the due time. Refused when no group waits, a
 * train is open, or an open legacy release blocks every waiting repository.
 */
export function startTrainNow(db: ProjectDb, by: string): TrainView {
  return write(db, (c) =>
    immediate(c, (tx) => {
      authorizedTx(tx, by);
      const at = now(db);
      if (trainDueTx(tx, at) === null) throw rule("No merged group waits for a release.");
      const open = openTrainTx(tx);
      if (open !== null)
        throw rule(`The release train ${trainCode(open.seq)} is open: it ends first.`);
      const id = startTx(tx, { at, reason: "asked" }, at);
      if (id === null)
        throw rule(
          "An open release of a single group holds the repository of every waiting group: it ends first.",
        );
      return viewTx(tx, trainRowTx(tx, id) as NonNullable<ReturnType<typeof trainRowTx>>);
    }),
  );
}
