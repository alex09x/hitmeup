/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A problem the group review or the CI found goes back as a fix to the Ticket
// whose landed changes it concerns (no Rust counterpart). The Queue read, for
// each Ticket, the files its landing commits touched; a problem that names a
// file belongs to the last Ticket that touched it. A problem that names no
// file, or a file no Ticket touched, cannot be attributed: it becomes a fix of
// the last landed Ticket of the group and the group's note tells a person.
// The Ticket is reopened as a fix (the way a refused landing reopens it), its
// Request goes back to Building, and the group is in work again; it takes its
// end steps up again when every fix has landed (request-groups-end.ts).
// The reopening begins a new cycle of the Ticket (work-reopen.ts). Group
// review may reopen one Ticket at most `group_reopens_max` times; past that
// the Ticket stays done and a person decides. The CI's returns are not counted.

import type { Database } from "bun:sqlite";
import type { groups } from "@hitmeup/proto";
import { read } from "../conn.ts";
import type { ProjectDb } from "./index.ts";
import { routeReviewCapTx } from "./lead-route.ts";
import { landingPathsTx } from "./review-landed.ts";
import { effectiveTx } from "./settings.ts";
import { ticketTx } from "./work.ts";
import { reopenDoneTx } from "./work-reopen.ts";
import { reviewRoundsMaxTx } from "./work-review-cap.ts";

/** One thing wrong: in `file` when it is about a file. */
export interface Problem {
  file?: string | undefined;
  why: string;
}

interface TicketRow {
  id: string;
  request_id: string;
  state: string;
  rev: number;
  name: string;
  /** How many times group review reopened it. */
  group_reopens: number;
}

const NAME = `r.code || '#' || t.n`;

/** The Ticket named `request#n` (any case), with its Request's code in the name. */
export const ticketNamed = (c: Database, name: string): TicketRow | null =>
  c
    .query<TicketRow, [string]>(
      `SELECT t.id AS id, t.request_id AS request_id, t.state AS state, t.rev AS rev, ${NAME} AS name,
              t.group_reopens AS group_reopens
         FROM work_tickets t JOIN work_requests r ON r.id=t.request_id
        WHERE ${NAME} = ?1 COLLATE NOCASE`,
    )
    .get(name);

/** The Ticket among `landed` (landing order) that touched `file` last; null when none did. */
export function attribute(landed: groups.LandedTicket[], file: string | undefined): string | null {
  if (file === undefined) return null;
  const want = file.replace(/^\.?\//, "");
  for (let i = landed.length - 1; i >= 0; i--) {
    const t = landed[i];
    if (t?.files.some((f) => f === want)) return t.ticket;
  }
  return null;
}

/**
 * Whether the Ticket `ticketId` is a fix that group review sent back from Done
 * with the result of Run `sourceId`: the newest journal entry that put the
 * Ticket into Ready is a send-back (`group_fix`) and the Run was made before
 * it. The fix source changes with every later candidate (a review verdict, an
 * escalation, a resubmission), so while it is still `sourceId` the send-back
 * stands, also after a failed fix put the Ticket back to Ready with a newer
 * journal entry.
 */
export function returnedFromDone(db: ProjectDb, ticketId: string, sourceId: string): boolean {
  return read(db, (c) => {
    const row = c
      .query<{ n: number }, [string, string]>(
        `SELECT count(*) AS n FROM work_log l JOIN work_runs r ON r.id=?2 AND r.ticket_id=?1
          WHERE l.item_kind='ticket' AND l.item_id=?1 AND l.op='group_fix'
            AND l.to_state='ready' AND r.ticket_rev < l.rev`,
      )
      .get(ticketId, sourceId);
    return (row?.n ?? 0) > 0;
  });
}

/** The last Ticket of the group that is done: where a problem of no known owner goes. */
export function lastLandedTicket(
  c: Database,
  groupId: string,
  landed: groups.LandedTicket[],
): string | null {
  const last = landed.at(-1);
  if (last !== undefined) return last.ticket;
  return (
    c
      .query<{ name: string }, [string]>(
        `SELECT ${NAME} AS name FROM request_group_items i
           JOIN work_requests r ON r.id=i.request_id JOIN work_tickets t ON t.request_id=r.id
          WHERE i.group_id=?1 AND t.state='done'
          ORDER BY i.position DESC, t.n DESC LIMIT 1`,
      )
      .get(groupId)?.name ?? null
  );
}

/** The most group-review reopenings of one Ticket in the project of `c` (`group_reopens_max`). */
export const groupReopensMaxTx = (c: Database): number => effectiveTx(c, "group_reopens_max");

/** Why group review may not reopen Ticket `name` again: it used `count` of `max` reopenings. */
export const reopenLimitText = (name: string, count: number, max: number, why: string): string =>
  `The group review found problems in ${name} again, but group review has reopened it ${count} of ${max} times (group_reopens_max is ${max}): it stays done and a person decides. Found: ${why.slice(0, 500)}`;

/**
 * Send `problems` of group `group` (found by `source` on `head`) back to the
 * Tickets they concern. `landed` is what the Queue read of each Ticket's landing.
 * The group is in work again with a note that names the Tickets. Returns the
 * names of the Tickets sent back (one fix each, however many problems).
 */
export function sendBackTx(
  c: Database,
  group: { id: string; code: string },
  source: "review" | "ci",
  head: string,
  problems: Problem[],
  landed: groups.LandedTicket[],
  actor: string,
  at: number,
): string[] {
  const last = lastLandedTicket(c, group.id, landed);
  const byTicket = new Map<string, { why: string[]; attributed: boolean }>();
  for (const p of problems) {
    const own = attribute(landed, p.file);
    const name = own ?? last;
    if (name === null) continue;
    const text = p.file === undefined ? p.why : `${p.file}: ${p.why}`;
    const entry = byTicket.get(name) ?? { why: [], attributed: own !== null };
    if (own === null) entry.attributed = false;
    if (!entry.why.includes(text)) entry.why.push(text);
    byTicket.set(name, entry);
  }
  const sent: string[] = [];
  const unattributed: string[] = [];
  // Tickets group review may not reopen any more (group_reopens_max): they stay done.
  const refused: string[] = [];
  const max = groupReopensMaxTx(c);
  for (const [name, { why, attributed }] of byTicket) {
    const t = ticketNamed(c, name);
    if (t === null) continue;
    if (source === "review" && t.state === "done") {
      const ticket = ticketTx(c, t.id);
      const limit = reviewRoundsMaxTx(c);
      if (ticket !== null && ticket.review_rounds >= limit) {
        const detail = `${ticket.code}#${ticket.n} has a critical finding from group ${group.code} at ${ticket.review_rounds} of ${limit} review rounds. Found: ${why.join(" | ").slice(0, 2_000)}`;
        let note: string;
        if (ticket.waits !== "lead") {
          note = routeReviewCapTx(c, ticket, { actor, role: null, now: at }, false, detail);
        } else {
          note = `${detail} A person decides after the lead's recommendation.`;
          c.query(
            "UPDATE work_tickets SET note=coalesce(note || char(10), '') || ?2 WHERE id=?1",
          ).run(ticket.id, note);
        }
        refused.push(note);
        continue;
      }
    }
    // Only group review counts against the limit; the CI's returns always reopen.
    if (source === "review" && t.state === "done" && t.group_reopens >= max) {
      refused.push(reopenLimitText(t.name, t.group_reopens, max, why.join(" | ")));
      continue;
    }
    const label = source === "review" ? "The group review" : "The CI of the group's PR";
    const note = `${label} of group ${group.code} found: ${why.join(" | ")}`.slice(0, 2_000);
    // The files the Ticket's landing touched, as the Queue read them: kept only when they are
    // exactly one landing's, with that landing's commit; else they are unknown.
    const files = landingPathsTx(
      c,
      group.id,
      t.id,
      landed.find((l) => l.ticket.toLowerCase() === t.name.toLowerCase())?.files,
    );
    c.query(
      `INSERT INTO request_group_fixes(group_id, ticket_id, source, head, why, attributed, created_at, paths, paths_head)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)`,
    ).run(
      group.id,
      t.id,
      source,
      head,
      note,
      attributed ? 1 : 0,
      at,
      files === null ? null : JSON.stringify(files.paths),
      files?.head ?? null,
    );
    const old = reopenDoneTx(c, t.id, { reason: note, op: "group_fix", actor, at });
    if (old !== null && source === "review") {
      c.query("UPDATE work_tickets SET group_reopens=group_reopens+1 WHERE id=?1").run(t.id);
    }
    sent.push(t.name);
    if (!attributed) unattributed.push(t.name);
  }
  const refusal = refused.length === 0 ? null : refused.join(" ");
  if (sent.length === 0) {
    // Nothing to send it to (no Ticket is done in the group, or group review may
    // not reopen any of them again): a person decides.
    c.query(
      `UPDATE request_groups SET state='waiting_for_person', end_note=?2,
              wait_reason=NULL, pending_reopen_refusal=NULL, rev=rev+1, updated_at=?3
        WHERE id=?1`,
    ).run(
      group.id,
      refusal ??
        `The ${source === "review" ? "group review" : "CI"} found problems, but no Ticket of the group can take them. A person decides.`,
      at,
    );
    return [];
  }
  const told =
    unattributed.length === 0
      ? `Problems found by the ${source === "review" ? "group review" : "CI"} were sent back to ${sent.join(", ")}.`
      : `A problem found by the ${source === "review" ? "group review" : "CI"} could not be attributed to a Ticket by its files; it was sent to ${unattributed.join(", ")}. A person should look at it.`;
  c.query(
    `UPDATE request_groups SET state='working', review_head=NULL, review_diff=NULL,
            review_files=NULL, review_passed_at=NULL, ci_green_at=NULL, end_note=?2,
            pending_reopen_refusal=?3, rev=rev+1, updated_at=?4 WHERE id=?1`,
  ).run(group.id, refusal === null ? told : `${told} ${refusal}`, refusal, at);
  return sent;
}
