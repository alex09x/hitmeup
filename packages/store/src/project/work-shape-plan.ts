/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A shaped plan's acceptance and its Tickets' dependencies (hitmeup-store
// project/work_shape/plan.rs): an accepted draft becomes its Tickets (the
// first ones Ready), and a Ticket that ends releases the ones that waited
// for it.

import type { Database } from "bun:sqlite";
import { ulid } from "@hitmeup/proto";
import { StoreError } from "../error.ts";
import type { ProjectDb } from "./index.ts";
import { writeTx } from "./messages.ts";
import { sourceBlocks } from "./review-followup-source.ts";
import {
  type By,
  changedTx,
  logTx,
  type Post,
  type Request,
  type Ticket,
  ticketTx,
} from "./work.ts";
import {
  blockerNotice,
  handOffEndedTx,
  notDone,
  setBlocksTx,
  ticketByName,
} from "./work-blocks.ts";
import { blocked, pending } from "./work-comments.ts";
import { freeze, order as partsOrder, peerOne, peerProfile } from "./work-delegate.ts";
import { openTx } from "./work-dispatch.ts";
import { lineTx } from "./work-run-end.ts";
import { rule } from "./work-sender.ts";
import { getShape, human, lineOf } from "./work-shape.ts";
import { bound, findShapeRun } from "./work-shape-attempts.ts";
import { foreignWait } from "./work-shape-plan-check.ts";

/** End the Request's running Shape Run, and put its shaping back in a person's hands. */
export function retireShape(c: Database, id: string): void {
  c.query("UPDATE work_shape_runs SET state='retired' WHERE request_id=?1 AND state='running'").run(
    id,
  );
  c.query("UPDATE work_shapes SET status='manual',plan=NULL,why=NULL WHERE request_id=?1").run(id);
}

/** One planned Ticket. */
interface Item {
  title: string;
  text: string;
  criteria: string;
  profile: string;
  blocks: number[];
  /** Names (`code#n`) of Tickets of other Requests it waits for. */
  waits: string[];
}

/** The planned Tickets of `plan` (JSON), in order, with criteria ids `c1`, `c2`, …. */
function items(c: Database, plan: string): Item[] {
  const rows = c
    .query<
      {
        title: string;
        text: string;
        criteria: string;
        profile: string;
        blocks: string;
        waits: string;
      },
      [string]
    >(
      `SELECT t.value->>'title' AS title, t.value->>'text' AS text,
        (SELECT json_group_array(json_object('id','c'||(key+1),'text',value)) FROM json_each(t.value,'$.criteria')) AS criteria,
        t.value->>'profile' AS profile, t.value->'blocked_by' AS blocks,
        coalesce(t.value->'waits_for','[]') AS waits FROM json_each(?1) t ORDER BY t.key`,
    )
    .all(plan);
  const values = c.query<{ value: number }, [string]>("SELECT value FROM json_each(?1)");
  const names = c.query<{ value: string }, [string]>("SELECT value FROM json_each(?1)");
  return rows.map((r) => ({
    ...r,
    blocks: values.all(r.blocks).map((v) => v.value),
    waits: names.all(r.waits).map((v) => String(v.value)),
  }));
}

/** The Tickets the names of `item` (entry `n`) resolve to; a name of no Ticket is refused. */
function external(c: Database, item: Item, n: number): string[] {
  return item.waits.map((name) => {
    const id = ticketByName(c, name);
    if (id === null) throw rule(foreignWait(n, name));
    return id;
  });
}

/** Accept the Request's current draft: its Tickets are made (the first ones Ready), and the draft is accepted. */
export function acceptPlan(
  db: ProjectDb,
  tx: Database,
  r: Request,
  by: By,
  template: Post,
  /** True on the automatic path of a trusted issue's Request: no person is needed. */
  auto = false,
): void {
  if (blocked(tx, r.id) || pending(tx, r.id)) {
    throw rule(
      "An open comment needs an answer or a person's decision before accepting this plan.",
    );
  }
  const shape = getShape(tx, r.id);
  if (shape === null) return;
  if (!auto) human(tx, db.projectId, r, by);
  if (shape.status === "manual" && shape.why === null) return;
  if (shape.status !== "draft")
    throw rule("Accept a current draft or write the spec by hand first.");
  const runId = tx
    .query<{ id: string }, [string]>(
      "SELECT id FROM work_shape_runs WHERE request_id=?1 AND state='done' ORDER BY request_rev DESC LIMIT 1",
    )
    .get(r.id)?.id;
  if (runId === undefined)
    throw new StoreError({ kind: "sqlite", message: "Query returned no rows" });
  const run = findShapeRun(tx, runId);
  if (run === null) throw new StoreError({ kind: "not_found" });
  const binding = { repo: run.repo, url: run.url, base: run.base, profiles: run.profiles };
  if (!bound(tx, binding, r.origin === null)) {
    throw rule(
      "The repository or approved profiles changed. Return the draft or write the spec by hand.",
    );
  }
  if (shape.plan === null) throw new StoreError({ kind: "not_found" });
  const entries = items(tx, shape.plan);
  const order = partsOrder(
    tx,
    r.id,
    entries.map((e) => e.blocks),
  );
  if (order === null) peerOne(tx, r.id, entries.length);
  const ids = entries.map(() => ulid());
  // Tickets of other Requests: the names of the plan, and a follow-up Request's
  // source until it is Done. An entry starts only when every one of them is Done.
  const source = sourceBlocks(tx, r.id);
  const outside = entries.map((item, i) => [...new Set([...external(tx, item, i + 1), ...source])]);
  entries.forEach((item, i) => {
    const id = ids[i] ?? "";
    peerProfile(tx, r.id, item.profile);
    const n = r.next_ticket + i;
    const free = notDone(tx, outside[i] ?? []).length === 0;
    const ready = free && (order === null ? item.blocks.length === 0 : order[0] === i);
    const state = ready ? "ready" : "backlog";
    const line = lineOf(template, r.thread_id);
    const post: Post = {
      ...line,
      msg: {
        ...line.msg,
        thread_id: line.msg.id,
        reply_to: null,
        body: `${r.code}#${n}: ${ready ? "Ready" : "Backlog"}. ${item.title}`,
      },
    };
    const seq = writeTx(db, tx, post.msg, [], post.recipients, post.limits);
    tx.query(
      `INSERT INTO work_tickets(id,request_id,n,title,text,criteria,profile,state,
                thread_id,created_by,created_at,updated_at,created_seq)
                VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?11,?12)`,
    ).run(
      id,
      r.id,
      n,
      item.title,
      item.text,
      item.criteria,
      item.profile,
      state,
      post.msg.id,
      by.actor,
      by.now,
      seq,
    );
    tx.query("INSERT INTO work_shape_tickets(ticket_id) VALUES(?1)").run(id);
    if (ready) openTx(tx, id, 1, "build", by.now);
    logTx(tx, "ticket", id, 1, "planned", by.actor, [null, state], null, post.msg.id, by.now);
    changedTx(tx, "ticket", id, r.chat_id, state, 1, by.now);
  });
  entries.forEach((item, i) => {
    const blocks = item.blocks.map((n) => {
      const id = Number.isInteger(n) && n >= 1 ? ids[n - 1] : undefined;
      if (id === undefined) throw rule("The draft has an invalid dependency.");
      return id;
    });
    setBlocksTx(tx, ids[i] ?? "", [...blocks, ...(outside[i] ?? [])]);
    handOffEndedTx(tx, ids[i] ?? "");
  });
  if (order !== null)
    freeze(
      tx,
      r.id,
      order.map((i) => ids[i] ?? ""),
    );
  tx.query("UPDATE work_requests SET next_ticket=next_ticket+?2 WHERE id=?1").run(r.id, ids.length);
  tx.query("UPDATE work_shapes SET status='accepted' WHERE request_id=?1").run(r.id);
}

/**
 * Ticket `blocker` ended (`ended`): the Backlog Tickets that waited for it
 * are released (a landed blocker readies any Ticket, planned or not, whose blockers
 * are all done; a cancelled or superseded one makes them wait for a
 * person), each with a line when one can be written. `cancelRequest`: the
 * Request being cancelled, whose Tickets are left to that cancel.
 */
export function releaseDependents(
  db: ProjectDb,
  tx: Database,
  blocker: Ticket,
  by: By,
  template: Post | null,
  max: number,
  ended: string,
  cancelRequest: string | null,
): void {
  if (ended !== "done" && ended !== "cancelled" && ended !== "superseded") return;
  const ids = tx
    .query<{ id: string }, [string, string, string | null]>(
      `SELECT t.id AS id FROM work_blocks b
        JOIN work_tickets t ON t.id=b.ticket_id
        JOIN work_requests r ON r.id=t.request_id
        WHERE b.blocked_by=?1 AND t.state='backlog' AND r.state IN ('shaping','building') AND r.cancel_pending=0
          AND (?3 IS NULL OR r.id<>?3)
          AND (?2<>'done' OR (r.state='building' AND NOT EXISTS(
               SELECT 1 FROM work_blocks k JOIN work_tickets p ON p.id=k.blocked_by
               WHERE k.ticket_id=t.id AND p.state<>'done')
               AND NOT EXISTS(SELECT 1 FROM work_asks a WHERE a.ticket_id=t.id AND a.outcome IS NULL)))`,
    )
    .all(blocker.id, ended, cancelRequest);
  for (const { id } of ids) {
    const t = ticketTx(tx, id);
    if (t === null) throw new StoreError({ kind: "not_found" });
    const ready = ended === "done";
    const state = ready ? "ready" : "backlog";
    const why = ready
      ? "Its last blocker landed."
      : blockerNotice(tx, t.chat_id, blocker.chat_id, `${blocker.code}#${blocker.n}`, ended);
    tx.query("UPDATE work_tickets SET state=?2,waits=?3,rev=rev+1,updated_at=?4 WHERE id=?1").run(
      t.id,
      state,
      ready ? null : "person",
      by.now,
    );
    if (ready) openTx(tx, t.id, t.rev + 1, t.purpose, by.now);
    // The line goes to the template's group: a dependent of another group (a
    // Ticket of another Request) gets the journal entry only, so the blocker's
    // readers do not see it and no reply points into a different chat.
    const post =
      template === null || template.msg.chat_id !== t.chat_id
        ? null
        : lineOf(template, t.thread_id);
    const line = post === null ? null : lineTx(db, tx, post, `${t.code}#${t.n}: ${why}`, max);
    logTx(
      tx,
      "ticket",
      t.id,
      t.rev + 1,
      "dependency",
      by.actor,
      ["backlog", state],
      why,
      line,
      by.now,
    );
    changedTx(tx, "ticket", t.id, t.chat_id, state, t.rev + 1, by.now);
  }
}
