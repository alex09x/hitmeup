/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The activity list of a Run (hitmeup-store project/work_run_activity.rs).
// Only the device that holds the live Run reports it, as for a renewal; an
// entry's number is its key, and a later report of it changes its title,
// state and output (its kind stays). A Run keeps at most RUN_OUTPUT_MAX of
// output.

import type { Database } from "bun:sqlite";
import type * as proto from "@hitmeup/proto";
import { activity } from "@hitmeup/proto";
import { read, write } from "../conn.ts";
import { StoreError } from "../error.ts";
import { immediate } from "../tx.ts";
import { event } from "./events.ts";
import { now as clock, type ProjectDb } from "./index.ts";
import type { By } from "./work.ts";
import { liveTx } from "./work-run-end.ts";
import { routeTx } from "./work-run-route.ts";
import { keepUsageTx, RUNS as USAGE_RUNS } from "./work-run-usage.ts";
import { deviceTx } from "./work-runs.ts";

/** A Run's list as it is now: where it comes from, and its newest entries (oldest first). */
export interface Activity {
  source: string | null;
  entries: activity.Entry[];
  total: number;
}

/** The tables of one kind of Run's lists. The names are fixed here, never taken from input. */
export interface Tables {
  list: string;
  sources: string;
}

export const RUNS: Tables = { list: "work_run_activity", sources: "work_run_activity_sources" };
export const SHAPES: Tables = {
  list: "work_shape_run_activity",
  sources: "work_shape_run_activity_sources",
};

const KINDS: readonly string[] = activity.Kind.options;
const STATES: readonly string[] = activity.State.options;

interface Row {
  n: number;
  at: number;
  kind: string;
  title: string;
  state: string | null;
  output: string | null;
}

function entry(r: Row): activity.Entry {
  const e: activity.Entry = {
    n: r.n,
    at: r.at,
    kind: (KINDS.includes(r.kind) ? r.kind : "other") as activity.Kind,
    title: r.title,
  };
  if (r.state !== null && STATES.includes(r.state)) e.state = r.state as activity.State;
  if (r.output !== null) e.output = r.output;
  return e;
}

/**
 * Tell the streams that an item (`ticket` or `request`) has new activity of
 * a Run: `work.activity`. A page that shows it reads it again, but nobody
 * gets a notice and no agent is woken. The payload is the one of
 * `work.updated`, keys sorted as the Rust server writes them.
 */
export function activityEvent(
  c: Database,
  kind: string,
  id: string,
  chatId: string,
  state: string,
  rev: number,
  at: number,
): void {
  const payload = JSON.stringify({ chat_id: chatId, id, kind, rev, state });
  event(c, "work.activity", id, null, payload, at);
}

/** Keep the output of Run `id` under RUN_OUTPUT_MAX: the oldest output goes first, and says that it went. */
function boundOutput(tx: Database, t: Tables, id: string): void {
  const total =
    tx
      .query<{ n: number }, [string]>(
        `SELECT COALESCE(sum(length(CAST(output AS BLOB))),0) AS n FROM ${t.list} WHERE run_id=?1`,
      )
      .get(id)?.n ?? 0;
  let over = total - activity.RUN_OUTPUT_MAX;
  if (over <= 0) return;
  const oldest = tx
    .query<{ n: number; size: number }, [string, string]>(
      `SELECT n, length(CAST(output AS BLOB)) AS size FROM ${t.list}
             WHERE run_id=?1 AND output IS NOT NULL AND output<>?2 ORDER BY n`,
    )
    .all(id, activity.DROPPED);
  const dropped = new TextEncoder().encode(activity.DROPPED).length;
  const drop = tx.query(`UPDATE ${t.list} SET output=?3 WHERE run_id=?1 AND n=?2`);
  for (const { n, size } of oldest) {
    if (over <= 0) break;
    drop.run(id, n, activity.DROPPED);
    over -= size - dropped;
  }
}

/** Keep what a Run's device reports into the lists of `t`. */
export function keepTx(
  tx: Database,
  t: Tables,
  id: string,
  source: string | null,
  entries: readonly activity.Entry[],
): void {
  if (source !== null)
    tx.query(`INSERT OR IGNORE INTO ${t.sources}(run_id,source) VALUES (?1,?2)`).run(id, source);
  const put = tx.query(
    `INSERT INTO ${t.list}(run_id,n,at,kind,title,state,output) VALUES (?1,?2,?3,?4,?5,?6,?7)
                 ON CONFLICT(run_id,n) DO UPDATE SET title=excluded.title, state=excluded.state,
                   output=COALESCE(excluded.output, ${t.list}.output)`,
  );
  for (const e of entries)
    put.run(id, e.n, e.at, e.kind, e.title, e.state ?? null, e.output ?? null);
  boundOutput(tx, t, id);
}

/** The source and the newest `last` entries of Run `id` in the lists of `t`. */
export function readList(c: Database, t: Tables, id: string, last: number): Activity {
  const source = c
    .query<{ source: string }, [string]>(`SELECT source FROM ${t.sources} WHERE run_id=?1`)
    .get(id);
  const total =
    c.query<{ n: number }, [string]>(`SELECT count(*) AS n FROM ${t.list} WHERE run_id=?1`).get(id)
      ?.n ?? 0;
  const entries = c
    .query<Row, [string, number]>(
      `SELECT n,at,kind,title,state,output FROM (SELECT * FROM ${t.list} WHERE run_id=?1
         ORDER BY n DESC LIMIT ?2) ORDER BY n`,
    )
    .all(id, last)
    .map(entry);
  return { source: source?.source ?? null, entries, total };
}

/**
 * Keep what the device of live Run `id` (fence `fence`) reports: the agent's
 * source and entries, the route the device chose, and the session's usage.
 */
export function workRunReportActivity(
  db: ProjectDb,
  id: string,
  fence: number,
  sessionId: string,
  by: By,
  source: string | null,
  route: string | null,
  entries: readonly activity.Entry[],
  usage: proto.usage.Usage | null = null,
): void {
  write(db, (c) =>
    immediate(c, (tx) => {
      const now = clock(db);
      const live = liveTx(tx, id, now);
      if (live === null) throw new StoreError({ kind: "run_gone" });
      const { run, ticket: t } = live;
      const device = deviceTx(tx, by.actor, sessionId, now);
      if (run.fence !== fence || run.agent_id !== by.actor || device !== run.device_id) {
        throw new StoreError({ kind: "run_gone" });
      }
      keepTx(tx, RUNS, id, source, entries);
      routeTx(tx, id, route);
      if (usage !== null) keepUsageTx(tx, USAGE_RUNS, id, usage);
      if (entries.length > 0 || source !== null || route !== null || usage !== null) {
        activityEvent(tx, "ticket", t.id, t.chat_id, t.state, t.rev, now);
      }
    }),
  );
}

/** The source and the newest `last` entries of Run `id`. */
export const workRunActivity = (db: ProjectDb, id: string, last: number) =>
  read(db, (c) => readList(c, RUNS, id, last));

/** The source and the newest `last` entries of shape Run `id`. */
export const workShapeRunActivity = (db: ProjectDb, id: string, last: number) =>
  read(db, (c) => readList(c, SHAPES, id, last));
