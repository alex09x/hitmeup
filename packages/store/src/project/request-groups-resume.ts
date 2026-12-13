/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A person resumes a group that waits on its branch (no Rust counterpart).
// The server has no git: whether the branch is ready comes from the Queue's
// last measurement of it (request-groups-branch.ts). The group leaves
// `waiting_for_person` only on a measurement made against the current base
// head, younger than GROUP_BRANCH_RECHECK_MS, that says 0 behind:
// - such a measurement: the merge reason and the wait are lifted, the group
//   goes on in the phase it stood in (working, or merging), and its conflict
//   Tickets go back to the Queue;
// - a stale or unknown one, or one taken at an older base head: nothing is
//   lifted; the measurement is invalidated so the Queue measures again, and
//   its 0-behind report at the current head then lifts the wait by itself;
// - a current one that says behind > 0: refused, nothing changes.
// A Ticket that waits for a person keeps the group waiting: resume refuses.
// The person's note goes to the group journal in every accepted case.

import { GROUP_BRANCH_RECHECK_MS } from "@hitmeup/proto";
import { write } from "../conn.ts";
import { immediate } from "../tx.ts";
import { now, type ProjectDb } from "./index.ts";
import { upToDateTx } from "./queue-group-conflict.ts";
import { groupTx, type RequestGroup } from "./request-groups.ts";
import { groupRepoTx } from "./request-groups-branch.ts";
import { journalTx } from "./request-groups-journal.ts";
import { baseHead } from "./request-groups-refusal.ts";
import { alignWaitTx, waitingOf } from "./request-groups-wait.ts";
import { atRev } from "./work.ts";
import { rule } from "./work-sender.ts";
import { adminTx } from "./work-setup.ts";

/** The longest note of a resume, in characters. */
export const RESUME_NOTE_MAX = 4_000;

/** What a resume did. */
export interface Resumed {
  group: RequestGroup;
  /** true: the wait stands until the Queue's new measurement; false: the group went on. */
  pending: boolean;
}

interface Row {
  id: string;
  code: string;
  state: string;
  wait_reason: string | null;
  end_note: string | null;
  behind: number | null;
  behind_at: number | null;
  behind_commit: string | null;
}

const minutes = (ms: number) => Math.round(ms / 60_000);

/**
 * Person `by` (an owner or admin) resumes group `key` (at `ifRev` when given) with `note`.
 * Refused, with nothing changed: a stale `ifRev`, a group that does not wait on its branch, a
 * Ticket of the group that waits for a person, or a current measurement behind the base.
 */
export function resumeGroup(
  db: ProjectDb,
  key: string,
  ifRev: number | null,
  note: string | null,
  by: string,
): Resumed {
  const said = note === null || note.trim() === "" ? null : note.trim();
  if (said !== null && said.length > RESUME_NOTE_MAX)
    throw rule(`A resume note is at most ${RESUME_NOTE_MAX} characters.`);
  return write(db, (c) =>
    immediate(c, (tx) => {
      adminTx(tx, by);
      const at = now(db);
      const g0 = groupTx(tx, key);
      if (g0 === null) throw rule(`There is no group ${key}.`);
      if (ifRev !== null) atRev(g0.rev, ifRev);
      const g = tx
        .query<Row, [string]>(
          `SELECT id, code, state, wait_reason, end_note, behind, behind_at, behind_commit
             FROM request_groups WHERE id=?1`,
        )
        .get(g0.id) as Row;
      if (g.state !== "waiting_for_person")
        throw rule(`Group ${g.code} is not waiting (${g.state}); there is nothing to resume.`);
      if (g.wait_reason === null)
        throw rule(
          `Group ${g.code} waits for another cause, which resume does not lift${g.end_note === null ? "" : `: ${g.end_note}`}`,
        );
      const [person] = waitingOf(tx, g.id);
      if (person !== undefined)
        throw rule(
          `Group ${g.code} waits for a person on Ticket ${person.name}; resume does not lift that wait. Answer the Ticket first.`,
        );
      const repo = groupRepoTx(tx, g.id);
      const head = repo === null ? null : baseHead(tx, repo);
      const current =
        g.behind !== null &&
        head !== null &&
        g.behind_commit === head &&
        g.behind_at !== null &&
        at - g.behind_at < GROUP_BRANCH_RECHECK_MS;
      if (current && g.behind !== null && g.behind > 0)
        throw rule(
          `The branch of group ${g.code} is ${g.behind} commit(s) behind its base, measured at the current base head. Bring it up to date or resolve the conflict; the branch is measured again every ${minutes(GROUP_BRANCH_RECHECK_MS)} minutes and after a push, so resume again after that.`,
        );
      const entry = { group: g.code, by, note: said, behind: g.behind, commit: g.behind_commit };
      if (current) {
        const up = upToDateTx(tx, g.id, at);
        alignWaitTx(tx, g.id, at);
        const after = groupTx(tx, g.id) as RequestGroup;
        journalTx(
          tx,
          g.id,
          "group_resumed",
          null,
          { ...entry, outcome: "resumed", freed: up.freed, state: after.state },
          at,
        );
        if (after.rev === g0.rev)
          tx.query("UPDATE request_groups SET rev=rev+1, updated_at=?2 WHERE id=?1").run(g.id, at);
        return { group: groupTx(tx, g.id) as RequestGroup, pending: false };
      }
      // Stale, unknown or taken at an older head: the Queue measures again; nothing is lifted.
      tx.query(
        "UPDATE request_groups SET behind_commit=NULL, rev=rev+1, updated_at=?2 WHERE id=?1",
      ).run(g.id, at);
      let why = "stale";
      if (g.behind === null || g.behind_commit === null) why = "unknown";
      else if (head === null) why = "base head unknown";
      else if (g.behind_commit !== head) why = "older base head";
      journalTx(
        tx,
        g.id,
        "group_resumed",
        null,
        { ...entry, outcome: "measure_requested", head, measured_at: g.behind_at, why },
        at,
      );
      return { group: groupTx(tx, g.id) as RequestGroup, pending: true };
    }),
  );
}
