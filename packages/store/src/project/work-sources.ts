/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Where each Run came from (hitmeup-store project/work_sources.rs): the
// agent, device, machine and provider that did it; the polls that show a
// Runner waiting; and the reads of a team's work.

import type { Database } from "bun:sqlite";
import type { Provider } from "@hitmeup/proto";
import { read, write } from "../conn.ts";
import { StoreError } from "../error.ts";
import { immediate } from "../tx.ts";
import { now as clock, type ProjectDb } from "./index.ts";
import { deviceTx } from "./work-runs.ts";
import { runnerTx } from "./work-setup.ts";

/** A Run's source, as it is saved. */
export interface Source {
  run: string;
  kind: string;
  item: string;
  agent: string;
  device: string;
  machine: string | null;
  mode: string;
  family: string | null;
  provider: Provider | null;
  at: number;
}

/** Save a Run's source. */
export function saveSource(c: Database, s: Source): void {
  c.query(
    `INSERT INTO work_sources(run_id,item_kind,item_id,agent_id,device_id,machine,mode,family,tool,model,created_at)
           VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)`,
  ).run(
    s.run,
    s.kind,
    s.item,
    s.agent,
    s.device,
    s.machine,
    s.mode,
    s.family,
    s.provider?.tool ?? null,
    s.provider?.model ?? null,
    s.at,
  );
}

/**
 * Name Run `run` in item `item`'s journal entry at revision `rev`: called in
 * the same transaction right after writing it (the revision and item identify
 * that entry even when clocks tie).
 */
export function journal(c: Database, item: string, rev: number, run: string): void {
  c.query(
    `UPDATE work_log SET run_id=?3 WHERE seq=(SELECT max(seq) FROM work_log
      WHERE item_id=?1 AND rev=?2)`,
  ).run(item, rev, run);
}

const FIELDS = `s.run_id AS id, s.item_kind AS kind, s.item_id AS item, s.agent_id AS agent_id, p.name AS agent,
 s.device_id AS device, s.machine AS machine, s.mode AS mode, s.family AS family, s.tool AS tool, s.model AS model,
 s.created_at AS at, COALESCE(t.purpose,'shape') AS purpose, COALESCE(t.state,h.state) AS state,
 COALESCE(t.lease_until,h.lease_until) AS until, COALESCE(t.head_sha,h.base_sha) AS head`;
const JOINS = ` FROM work_sources s JOIN principals p ON p.id=s.agent_id
 LEFT JOIN work_runs t ON t.id=s.run_id LEFT JOIN work_shape_runs h ON h.id=s.run_id`;

/** A Run's source, as read. */
export interface RunSource {
  id: string;
  kind: string;
  item: string;
  agent_id: string;
  agent: string;
  device: string;
  machine: string | null;
  mode: string;
  family: string | null;
  provider: Provider | null;
  at: number;
  purpose: string;
  state: string;
  until: number | null;
  head: string | null;
}

type SourceRow = Omit<RunSource, "provider"> & { tool: string | null; model: string | null };

const row = ({ tool, model, ...r }: SourceRow): RunSource => ({
  ...r,
  provider: tool !== null && model !== null ? { tool, model } : null,
});

/** A Runner seen polling: its machine and provider. */
export interface WorkerSeen {
  machine: string | null;
  provider: Provider | null;
}

/**
 * A recent authenticated poll is evidence of a waiting Runner. Never infer
 * that from enrollment alone; ignore a session that has ended.
 */
export function workRunnerPoll(
  db: ProjectDb,
  agent: string,
  session: string,
  method: string,
  machine: string | null,
  provider: Provider | null,
): void {
  write(db, (c) =>
    immediate(c, (tx) => {
      const now = clock(db);
      const device = deviceTx(tx, agent, session, now);
      if (device === null || runnerTx(tx, agent, device) === null) return;
      tx.query(
        `INSERT INTO work_reported_devices(agent_id,device_id,method,session_id,machine,tool,model,seen_at)
              VALUES(?1,?2,?3,?4,?5,?6,?7,?8) ON CONFLICT(agent_id,device_id,method) DO UPDATE SET
              session_id=excluded.session_id,machine=excluded.machine,tool=excluded.tool,model=excluded.model,seen_at=excluded.seen_at
              WHERE seen_at<excluded.seen_at-10000 OR session_id<>excluded.session_id OR machine IS NOT excluded.machine
              OR tool IS NOT excluded.tool OR model IS NOT excluded.model`,
      ).run(
        agent,
        device,
        method,
        session,
        machine,
        provider?.tool ?? null,
        provider?.model ?? null,
        now,
      );
    }),
  );
}

/** The Runner `agent`'s `device` seen polling for `method` in the last 90 s, by a session still on that device. */
export function workRunnerSeen(
  db: ProjectDb,
  agent: string,
  device: string,
  method: string,
  now: number,
): WorkerSeen | null {
  return read(db, (c) => {
    const d = c
      .query<
        { session_id: string; machine: string | null; tool: string | null; model: string | null },
        [string, string, string, number]
      >(
        "SELECT session_id,machine,tool,model FROM work_reported_devices WHERE agent_id=?1 AND device_id=?2 AND method=?3 AND seen_at>?4",
      )
      .get(agent, device, method, now - 90_000);
    if (d === null || deviceTx(c, agent, d.session_id, now) !== device) return null;
    return {
      machine: d.machine,
      provider: d.tool !== null && d.model !== null ? { tool: d.tool, model: d.model } : null,
    };
  });
}

/** A team's newest Queue entry on `device` for `repo` among the visible Tickets (JSON list): its Ticket, phase and branch. */
export function workQueueForTeam(
  db: ProjectDb,
  device: string,
  repo: string,
  visible: string,
): { ticket_id: string; phase: string; branch: string } | null {
  const now = clock(db);
  return read(db, (c) =>
    c
      .query<
        { ticket_id: string; phase: string; branch: string },
        [string, string, string, number]
      >(
        `SELECT ticket_id,CASE WHEN phase IN ('checking','landing') AND COALESCE(lease_until,0)<=?4 THEN 'unconfirmed' ELSE phase END AS phase,branch
            FROM work_queue WHERE device_id=?1 AND repo=?2 AND ticket_id IN (SELECT value FROM json_each(?3)) ORDER BY id DESC LIMIT 1`,
      )
      .get(device, repo, visible, now),
  );
}

/** The source of Run `id`. */
export function workSource(db: ProjectDb, id: string): RunSource | null {
  const r = read(db, (c) =>
    c.query<SourceRow, [string]>(`SELECT ${FIELDS}${JOINS} WHERE s.run_id=?1`).get(id),
  );
  return r === null ? null : row(r);
}

/** The sources of item `id`'s Runs, the newest first. */
export function workItemSources(db: ProjectDb, id: string): RunSource[] {
  return read(db, (c) =>
    c
      .query<SourceRow, [string]>(
        `SELECT ${FIELDS}${JOINS} WHERE s.item_id=?1 ORDER BY s.created_at DESC,s.run_id DESC`,
      )
      .all(id)
      .map(row),
  );
}

/**
 * Per agent, device and kind of work, the newest source among the visible
 * items (JSON list), kept apart for active and past work. Partitioned after
 * the visibility filter, so a hidden newer attempt cannot displace a Run
 * this person may see.
 */
export function workTeamSources(db: ProjectDb, visible: string): RunSource[] {
  const now = clock(db);
  return read(db, (c) =>
    c
      .query<SourceRow, [string, number]>(
        `SELECT * FROM (SELECT ${FIELDS}, ROW_NUMBER() OVER (
             PARTITION BY s.agent_id,s.device_id,CASE WHEN s.item_kind='request' THEN 'shape' WHEN t.purpose='review' THEN 'review' ELSE 'build' END,
             CASE WHEN COALESCE(t.lease_until,h.lease_until)>?2 AND (t.state='claimed' OR h.state='running') THEN 1 ELSE 0 END
             ORDER BY s.created_at DESC,s.run_id DESC) AS rank ${JOINS}
             WHERE s.item_id IN (SELECT value FROM json_each(?1))) WHERE rank=1 ORDER BY 12 DESC,1 DESC`,
      )
      .all(visible, now)
      .map(({ rank: _, ...r }: SourceRow & { rank?: number }) => row(r)),
  );
}

/** The setup epoch: the public and the rights revision. */
export function workSetupEpoch(db: ProjectDb): { public_rev: number; rights_rev: number } {
  const e = read(db, (c) =>
    c
      .query<{ public_rev: number; rights_rev: number }, []>(
        "SELECT public_rev,rights_rev FROM work_setup_epoch WHERE id=1",
      )
      .get(),
  );
  // As rusqlite's query_row: no row is a database error.
  if (e === null) throw new StoreError({ kind: "sqlite", message: "Query returned no rows" });
  return e;
}

/** The live Queue devices: agent, device, repository and branch. */
export function workQueueSeats(
  db: ProjectDb,
): { agent_id: string; device_id: string; repo: string; branch: string }[] {
  return read(db, (c) =>
    c
      .query<{ agent_id: string; device_id: string; repo: string; branch: string }, []>(
        `SELECT q.agent_id AS agent_id,q.device_id AS device_id,q.repo AS repo,q.branch AS branch
         FROM work_queue_devices q JOIN agent_devices d ON d.id=q.device_id AND d.agent_id=q.agent_id
         WHERE q.revoked_at IS NULL AND d.revoked_at IS NULL ORDER BY q.agent_id,q.repo`,
      )
      .all(),
  );
}
