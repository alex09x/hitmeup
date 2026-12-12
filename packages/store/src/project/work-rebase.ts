/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Rebase Runs: when the Queue refuses a saved candidate because the base moved on and it
// conflicts, the Ticket gets one short fix Run marked `rebase` that only resolves the conflict
// (queue-finish.ts red). It uses no fix round. When that Run fails, or the Queue refuses its
// result for a conflict again, the Ticket goes the old way: a counted fix round, or a person.

import type { Database } from "bun:sqlite";
import type { Ticket } from "./work.ts";
import { limitTx } from "./work-fix-rounds.ts";
import type { Run } from "./work-runs.ts";

/** The conflicted paths a refusal's facts name (none when git could not say). */
export function conflictPaths(facts: string | null): string[] {
  if (facts === null) return [];
  try {
    const f = JSON.parse(facts) as { conflicts?: unknown };
    if (!Array.isArray(f.conflicts)) return [];
    const paths = f.conflicts.flatMap((d: { paths?: unknown }) =>
      Array.isArray(d?.paths) ? d.paths.filter((p): p is string => typeof p === "string") : [],
    );
    return [...new Set(paths)];
  } catch {
    return [];
  }
}

/** `" Conflicted paths: a, b."` or nothing; long lists are cut. */
export function pathsNote(paths: string[]): string {
  if (paths.length === 0) return "";
  const shown = paths.slice(0, 10).join(", ");
  return ` Conflicted paths: ${shown}${paths.length > 10 ? `, and ${paths.length - 10} more` : ""}.`;
}

/**
 * A rebase Run ended without a green result (the Ticket is Ready again, a plain fix Run is
 * open): the rebase did not resolve the conflict, so the next Run is a counted fix round. At the
 * limit a person decides. Returns the words to add to the Run's line.
 */
export function rebaseFailedTx(
  c: Database,
  t: Ticket,
  run: Run,
  now: number,
): [state: string, waits: boolean, note: string] {
  const fresh = c
    .query<{ fix_round: number }, [string]>("SELECT fix_round FROM work_tickets WHERE id=?1")
    .get(t.id);
  const round = (fresh?.fix_round ?? t.fix_round) + 1;
  const left = round <= limitTx(c);
  // The paths the Queue named stay in the note.
  const known = /Conflicted paths: [^\n]*?\.(?= |$)/.exec(t.note ?? "")?.[0];
  const base = `The rebase Run ${run.id.slice(0, 8)} did not resolve the conflict with the base.${
    known === undefined ? "" : ` ${known}`
  }`;
  if (left) {
    const note = `${base} A fix round follows.`;
    c.query("UPDATE work_tickets SET fix_round=?2, note=?3 WHERE id=?1").run(t.id, round, note);
    return ["ready", false, note];
  }
  const note = `${base} The fix round limit was reached. A person decides.`;
  c.query(
    "UPDATE work_dispatch SET state='retired', ended_at=?2 WHERE ticket_id=?1 AND state IN ('open','claimed')",
  ).run(t.id, now);
  c.query("UPDATE work_tickets SET state='review', waits='person', note=?2 WHERE id=?1").run(
    t.id,
    note,
  );
  return ["review", true, note];
}
