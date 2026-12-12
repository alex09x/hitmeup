/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The release Run of a train: its job and its claim (no Rust counterpart).
// The listing first gives up a held train whose Run did not report within the
// release time limit and the grace (it waits for a person, steps kept), then
// starts the train that is due, then lists at most one job: the oldest train
// that is `releasing` and not held, and only while no other train is held and
// no open legacy release blocks its repository. Only one train is held at a
// time, so the Run of an older train that a failed tag workflow reopened and a
// person retried never overlaps the Run of a newer one. A claim applies under
// the same conditions and is fenced by its attempt as a group's claim is.

import type { Database } from "bun:sqlite";
import type { groups } from "@hitmeup/proto";
import { read, write } from "../conn.ts";
import { StoreError } from "../error.ts";
import { immediate } from "../tx.ts";
import { now, type ProjectDb } from "./index.ts";
import { staleBefore } from "./request-groups-release.ts";
import { INTERRUPTED_NOTE } from "./request-groups-release-interrupt.ts";
import { anyHeldTx, legacyBlocksTx, trainCode } from "./request-groups-train-block.ts";
import { startDueTrain } from "./request-groups-train-start.ts";
import { membersTx, type TrainRow, trainRowTx } from "./request-groups-train-view.ts";
import { repoLinkTx } from "./work-repo-link.ts";

/** What the release Run of a train is given. */
export interface TrainJob {
  kind: "train";
  /** The train's code (`t3`). */
  code: string;
  /** The Run's number (1 for the first; more after an interruption or a retry). */
  attempt: number;
  /** The repository the train releases; null when it cannot be told. */
  repo: string | null;
  /** The GitHub link of that repository, or null. */
  github: string | null;
  /** The member groups, oldest first. */
  groups: {
    code: string;
    branch: string;
    merge_sha: string | null;
    pr_url: string | null;
    requests: { code: string; title: string; issue_number: number | null }[];
  }[];
  /** Every GitHub issue of the members' Requests. */
  issues: number[];
  /** The steps earlier Runs reported as done: not to be repeated. */
  steps: groups.ReleaseStep[];
}

/** The job of train `t` for the attempt `attempt`. */
export function trainJobTx(c: Database, t: TrainRow, attempt: number): TrainJob {
  const members = membersTx(c, t.id).map(({ id: _id, ...g }) => g);
  return {
    kind: "train",
    code: trainCode(t.seq),
    attempt,
    repo: t.release_repo,
    github: t.release_repo === null ? null : (repoLinkTx(c, t.release_repo)?.github ?? null),
    groups: members,
    issues: members.flatMap((g) =>
      g.requests.flatMap((r) => (r.issue_number === null ? [] : [r.issue_number])),
    ),
    steps: JSON.parse(t.steps) as groups.ReleaseStep[],
  };
}

const EXPIRED =
  "The release Run of the train did not report within its time limit. It may have done steps outside that are not recorded: check them, then retry.";

/** A held train whose Run said nothing within its time limit and the grace waits for a person. */
export function expireTrains(db: ProjectDb): number {
  const at = now(db);
  const before = staleBefore(db, at);
  return write(
    db,
    (c) =>
      c
        .query(
          `UPDATE release_trains SET state='waiting_for_person', started_at=NULL, failed_at=?2,
                end_note=?3, rev=rev+1, updated_at=?2
          WHERE state='releasing' AND started_at IS NOT NULL AND started_at < ?1`,
        )
        .run(before, at, EXPIRED).changes,
  );
}

/** Whether train `t` may be listed and claimed now. */
function freeTx(c: Database, t: TrainRow): boolean {
  return (
    t.state === "releasing" &&
    t.started_at === null &&
    !anyHeldTx(c, t.id) &&
    !legacyBlocksTx(c, t.release_repo)
  );
}

/** The oldest train that is releasing and not held. */
const nextTx = (c: Database): TrainRow | null =>
  c
    .query<TrainRow, []>(
      "SELECT * FROM release_trains WHERE state='releasing' AND started_at IS NULL ORDER BY seq LIMIT 1",
    )
    .get();

/** The train job (at most one): see the file's comment. */
export function trainJobs(db: ProjectDb): TrainJob[] {
  expireTrains(db);
  startDueTrain(db);
  return read(db, (c) => {
    const t = nextTx(c);
    return t === null || !freeTx(c, t) ? [] : [trainJobTx(c, t, t.attempts + 1)];
  });
}

/** What a claim or a report of a train did. */
export interface TrainApplied {
  /** False when the call changed nothing (held by another Run, stale, repeated). */
  applied: boolean;
  state: string;
  /** For a claim: the job of the Run that now holds the train. */
  job?: TrainJob;
}

/**
 * A release Run claims train `code`. It applies when the train is the one
 * listed as a job now (the oldest releasing and not held, no other train held,
 * its repository not blocked) and, when `attempt` is given, that is the next
 * attempt.
 */
export function claimTrain(db: ProjectDb, code: string, attempt?: number): TrainApplied {
  expireTrains(db);
  const at = now(db);
  return write(db, (c) =>
    immediate(c, (tx) => {
      const t = trainRowTx(tx, code);
      if (t === null) throw new StoreError({ kind: "not_found" });
      // Only the train the listing gives now: a stale claim of a newer train
      // does not apply while an older one is releasing and not held.
      if (nextTx(tx)?.id !== t.id || !freeTx(tx, t)) return { applied: false, state: t.state };
      if (attempt !== undefined && attempt !== t.attempts + 1)
        return { applied: false, state: t.state };
      tx.query(
        `UPDATE release_trains SET started_at=?2, attempts=attempts+1,
                end_note=CASE WHEN end_note=?3 THEN NULL ELSE end_note END,
                rev=rev+1, updated_at=?2 WHERE id=?1`,
      ).run(t.id, at, INTERRUPTED_NOTE);
      return { applied: true, state: "releasing", job: trainJobTx(tx, t, t.attempts + 1) };
    }),
  );
}
