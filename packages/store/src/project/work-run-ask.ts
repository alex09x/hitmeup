/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A build or fix Run that ends with an ask (xtalk). The Run asks a linked
// project instead of making a change: the ask goes out through the same path
// as a person's ask (work-ask-send.ts), the Ticket waits for it in Backlog,
// the Run is done (not failed), and neither the failed-Run count nor the fix
// rounds move. An ask that cannot be made is not an end of this kind: the
// caller turns it into a failed end that says why.

import type { Database } from "bun:sqlite";
import { StoreError } from "../error.ts";
import type { ProjectDb } from "./index.ts";
import { resolveTx } from "./links.ts";
import type { By, Post, Ticket } from "./work.ts";
import { sendAskTx } from "./work-ask-send.ts";
import { routeTx, type Said } from "./work-run-route.ts";
import type { Run } from "./work-runs.ts";
import { journal } from "./work-sources.ts";

/** The ask an end carries. */
export interface RunAskEnd {
  kind: "ask";
  /** The linked project, by its name here (alias), link id or project id. */
  project: string;
  title: string;
  text: string;
  /** The earlier ask to the same project this one objects to. */
  previous?: string | null;
}

/** Why a project cannot be asked when it has no link. */
export const noLink = (project: string) =>
  `The project "${project}" has no link, so it cannot be asked. Ask a project that is linked.`;

/**
 * Make the ask `end` says for Ticket `t` and end its Run `run` with it, in the
 * caller's transaction. Null when done; else why the ask cannot be made
 * (nothing is written then). The ask's id is the Run's id: a repeat of the
 * end (the Run's own end key) is the same ask.
 */
export function endRunAskTx(
  db: ProjectDb,
  tx: Database,
  t: Ticket,
  run: Run,
  end: RunAskEnd,
  said: Said,
  by: By,
  post: Post,
): string | null {
  const link = resolveTx(tx, end.project);
  if (link === null) return noLink(end.project);
  tx.run("SAVEPOINT run_ask");
  try {
    const ask = {
      id: run.id,
      link: link.id,
      revision: t.rev,
      title: end.title,
      text: end.text,
      previous: end.previous ?? null,
    };
    sendAskTx(db, tx, t, ask, by, post, true);
  } catch (e) {
    tx.run("ROLLBACK TO run_ask; RELEASE run_ask");
    if (e instanceof StoreError && e.detail.kind === "work_rule") return e.detail.message;
    throw e;
  }
  tx.run("RELEASE run_ask");
  // The Run is over and the Ticket is not held; failed_runs and the fix rounds stay as they were.
  tx.query("UPDATE work_tickets SET holder=NULL WHERE id=?1").run(t.id);
  const outcome = '{"ticket_state":"backlog","waits":null}';
  tx.query(
    `UPDATE work_runs SET state='done', why=NULL, end_key=?2, ended_at=?3, report=?4,
               outcome=?5, end_digest=?6 WHERE id=?1`,
  ).run(run.id, said.key, by.now, said.report, outcome, said.digest);
  routeTx(tx, run.id, said.route);
  journal(tx, t.id, t.rev + 1, run.id);
  return null;
}
