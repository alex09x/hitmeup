/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The report of a train's release Run and a person's retry (no Rust
// counterpart). Only the attempt that holds the train reports; any other
// report changes nothing. An interrupted report keeps the train `releasing`
// and free, steps kept. A failure leaves it `waiting_for_person` with the
// reason and the merged steps. A success must carry the version, the tag and
// the CHANGELOG section: the tag matches the version and the section names
// every member Request; otherwise it is refused (work rule), nothing changes
// and the same attempt may report again. An accepted success ends the train at
// once (`done`, `released_at`), and every member group gets the same tag, the
// train's repository and `released_at`: the tag's CI only publishes later.

import type { Database } from "bun:sqlite";
import type { groups } from "@hitmeup/proto";
import { write } from "../conn.ts";
import { StoreError } from "../error.ts";
import { immediate } from "../tx.ts";
import { now, type ProjectDb } from "./index.ts";
import { INTERRUPTED_NOTE, mergeSteps } from "./request-groups-release-interrupt.ts";
import { trainCode } from "./request-groups-train-block.ts";
import { missingCodes, tagMatchesVersion } from "./request-groups-train-check.ts";
import type { TrainApplied } from "./request-groups-train-jobs.ts";
import {
  membersTx,
  type TrainRow,
  type TrainView,
  trainRowTx,
  viewTx,
} from "./request-groups-train-view.ts";
import { atRev } from "./work.ts";
import { rule } from "./work-sender.ts";
import { adminTx } from "./work-setup.ts";

const names = (steps: groups.ReleaseStep[]) => steps.map((s) => s.name).join(", ");

/** The steps recorded on `t` with those of `report`. */
const stepsOf = (t: TrainRow, report: groups.ReleaseReport) =>
  mergeSteps(JSON.parse(t.steps) as groups.ReleaseStep[], report.steps);

/** An interrupted report: see request-groups-release-interrupt.ts, for a train. */
function interruptedTx(tx: Database, t: TrainRow, report: groups.ReleaseReport, at: number) {
  const none = { applied: false, state: t.state };
  if (t.state !== "releasing") return none;
  const held = t.started_at !== null;
  if (held ? report.attempt !== t.attempts : report.attempt !== t.attempts + 1) return none;
  tx.query(
    `UPDATE release_trains SET started_at=NULL, attempts=?2, steps=?3, end_note=?4,
            rev=rev+1, updated_at=?5 WHERE id=?1`,
  ).run(t.id, report.attempt, JSON.stringify(stepsOf(t, report)), INTERRUPTED_NOTE, at);
  return { applied: true, state: "releasing" };
}

/** The version, tag and CHANGELOG section of an acceptable success, or the work rule error. */
function checkedSuccess(
  tx: Database,
  t: TrainRow,
  report: groups.ReleaseReport,
): { version: string; tag: string; changelog: string } {
  const { version, tag, changelog } = report;
  if (version === undefined || tag === undefined || changelog === undefined)
    throw rule("A successful release of a train reports its version, tag and changelog.");
  if (!tagMatchesVersion(tag, version))
    throw rule(`The tag ${tag} does not match the version ${version}.`);
  const codes = membersTx(tx, t.id).flatMap((g) => g.requests.map((r) => r.code));
  const missing = missingCodes(changelog, codes);
  if (missing.length > 0)
    throw rule(`The CHANGELOG section does not name the Requests ${missing.join(", ")}.`);
  return { version, tag, changelog };
}

/** The release Run of train `code` reports: see the file's comment. */
export function trainReport(
  db: ProjectDb,
  code: string,
  report: groups.ReleaseReport,
): TrainApplied {
  return write(db, (c) =>
    immediate(c, (tx) => {
      const at = now(db);
      const t = trainRowTx(tx, code);
      if (t === null) throw new StoreError({ kind: "not_found" });
      if (report.interrupted === true) return interruptedTx(tx, t, report, at);
      if (t.state !== "releasing" || t.started_at === null || t.attempts !== report.attempt)
        return { applied: false, state: t.state };
      const steps = stepsOf(t, report);
      if (!report.ok) {
        const done =
          steps.length === 0
            ? ""
            : ` Steps already done (a retry does not repeat them): ${names(steps)}.`;
        const note = `The release failed: ${report.why}${done} A person retries it.`;
        tx.query(
          `UPDATE release_trains SET state='waiting_for_person', steps=?2, started_at=NULL,
                  failed_at=?3, end_note=?4, rev=rev+1, updated_at=?3 WHERE id=?1`,
        ).run(t.id, JSON.stringify(steps), at, note.slice(0, 4_000));
        return { applied: true, state: "waiting_for_person" };
      }
      const ok = checkedSuccess(tx, t, report);
      const note = `Released ${ok.tag}${steps.length === 0 ? "" : `: ${names(steps)}`}.`;
      tx.query(
        `UPDATE release_trains SET state='done', steps=?2, started_at=NULL, released_at=?3,
                failed_at=NULL, version=?4, run_url=CASE WHEN tag IS ?5 THEN run_url ELSE NULL END, tag=?5, changelog=?6,
                workflow_why=NULL, end_note=?7, rev=rev+1, updated_at=?3 WHERE id=?1`,
      ).run(
        t.id,
        JSON.stringify(steps),
        at,
        ok.version,
        ok.tag,
        ok.changelog,
        note.slice(0, 4_000),
      );
      tx.query(
        `UPDATE request_groups SET release_tag=?2, release_repo=?3, released_at=?4,
                release_run_url=CASE WHEN release_tag IS ?2 THEN release_run_url ELSE NULL END,
                release_workflow_why=NULL, rev=rev+1, updated_at=?4
          WHERE train_id=?1`,
      ).run(t.id, ok.tag, t.release_repo, at);
      return { applied: true, state: "done" };
    }),
  );
}

/**
 * A person who owns or administers the project retries train `key` (code or
 * id, at `ifRev` when given): a train that waits for a person is `releasing`
 * again, not held, with its steps kept; anything else is refused.
 */
export function retryTrain(
  db: ProjectDb,
  key: string,
  ifRev: number | null,
  by: string,
): TrainView {
  return write(db, (c) =>
    immediate(c, (tx) => {
      adminTx(tx, by);
      const t = trainRowTx(tx, key);
      if (t === null) throw rule(`There is no release train ${key}.`);
      if (ifRev !== null) atRev(t.rev, ifRev);
      if (t.state !== "waiting_for_person")
        throw rule(
          `The release train ${trainCode(t.seq)} does not wait for a person (${t.state}).`,
        );
      tx.query(
        `UPDATE release_trains SET state='releasing', started_at=NULL, failed_at=NULL,
                end_note=NULL, workflow_why=NULL, rev=rev+1, updated_at=?2
          WHERE id=?1`,
      ).run(t.id, now(db));
      return viewTx(tx, trainRowTx(tx, t.id) as TrainRow);
    }),
  );
}
