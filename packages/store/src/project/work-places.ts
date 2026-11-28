/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What the board page reads besides its items (hitmeup-store
// project/work_places.rs): where a Ticket landed, whether a Request is being
// shaped now, and the places a person may file work in.

import { read } from "../conn.ts";
import { isKind } from "../error.ts";
import type { ProjectDb } from "./index.ts";
import { liveTicket } from "./queue.ts";
import type { By } from "./work.ts";
import { localGroup, senderTx } from "./work-sender.ts";
import { coordinatorCandidates, coordinatorFrom } from "./work-shape.ts";
import { bound } from "./work-shape-attempts.ts";

export interface WorkPlace {
  name: string;
  writable: boolean;
  coordinator: boolean;
}

export function workBoardQueueBranch(db: ProjectDb, ticket: string): string | null {
  return read(db, (c) => liveTicket(c, ticket)?.branch ?? null);
}

/** Where each of the `visible` Tickets landed: its branch and head, the last landing winning. */
export function workBoardLandings(
  db: ProjectDb,
  visible: readonly string[],
): Map<string, [string, string]> {
  const out = new Map<string, [string, string]>();
  if (visible.length === 0) return out;
  read(db, (c) => {
    const rows = c
      .query<{ ticket_id: string; branch: string; head_sha: string }, [string]>(
        `SELECT ticket_id,branch,head_sha FROM work_queue WHERE phase='done'
                AND head_sha IS NOT NULL AND ticket_id IN (SELECT value FROM json_each(?1)) ORDER BY id`,
      )
      .all(JSON.stringify(visible));
    for (const r of rows) out.set(r.ticket_id, [r.branch, r.head_sha]);
  });
  return out;
}

export function workBoardLanding(db: ProjectDb, ticket: string): [string, string] | null {
  return read(db, (c) => {
    const r = c
      .query<{ branch: string; head_sha: string }, [string]>(
        `SELECT branch,head_sha FROM work_queue
            WHERE ticket_id=?1 AND phase='done' AND head_sha IS NOT NULL ORDER BY id DESC LIMIT 1`,
      )
      .get(ticket);
    return r === null ? null : [r.branch, r.head_sha];
  });
}

/** Whether Request `request` has a live Shape Run at `now` whose binding still holds. */
export function workBoardShapeRunning(db: ProjectDb, request: string, now: number): boolean {
  return read(db, (c) => {
    const b = c
      .query<
        { repo: string; url: string; base: string; profiles: string; local: number },
        [string, number]
      >(
        `SELECT s.repo AS repo,s.url AS url,s.base AS base,s.profiles AS profiles,r.origin IS NULL AS local
              FROM work_shape_runs s JOIN work_requests r ON r.id=s.request_id
              WHERE s.request_id=?1 AND s.state='running' AND s.lease_until>?2
              AND s.request_rev=r.rev AND r.state='shaping' AND r.cancel_pending=0`,
      )
      .get(request, now);
    return b !== null && bound(c, b, b.local === 1);
  });
}

/**
 * The project group directory lists active group names to its members.
 * Check the person's write grant and the planner's rights separately;
 * listing the name gives no access to threads in that group.
 */
export function workWebDirectory(db: ProjectDb, project: string, by: By): WorkPlace[] {
  return read(db, (c) => {
    const candidates = coordinatorCandidates(c);
    const groups = c
      .query<{ id: string; name: string }, []>(
        "SELECT id,name FROM groups WHERE archived_at IS NULL ORDER BY name",
      )
      .all();
    const items: WorkPlace[] = [];
    for (const { id, name } of [{ id: project, name: "all" }, ...groups]) {
      if (id !== project && !localGroup(c, id)) continue;
      let writable = true;
      try {
        senderTx(c, project, id, by, null);
      } catch (e) {
        if (!isKind(e, "forbidden") && !isKind(e, "work_rule")) throw e;
        writable = false;
      }
      items.push({ name, writable, coordinator: coordinatorFrom(db, c, candidates, id, null) });
    }
    return items;
  });
}

/** Which of `requests` (id, chat, message seq) some Coordinator may shape. */
export function existingPlanners(
  db: ProjectDb,
  requests: readonly (readonly [string, string, number])[],
): Set<string> {
  return read(db, (c) => {
    const candidates = coordinatorCandidates(c);
    return new Set(
      requests
        .filter(([, chat, seq]) => coordinatorFrom(db, c, candidates, chat, seq))
        .map(([id]) => id),
    );
  });
}

export function workWebPlaces(db: ProjectDb, project: string, by: By): string[] {
  return workWebDirectory(db, project, by)
    .filter((p) => p.writable)
    .map((p) => p.name);
}
