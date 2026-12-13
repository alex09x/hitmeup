/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

import { read, write } from "../conn.ts";
import { StoreError } from "../error.ts";
import { record } from "../ops.ts";
import { immediate } from "../tx.ts";
import { now as clock, type ProjectDb } from "./index.ts";
import { type By, changedTx, logTx, type Ticket } from "./work.ts";
import { openTx } from "./work-dispatch.ts";
import { liveTx } from "./work-run-end.ts";
import { deviceTx, runRole, runTicketState } from "./work-runs.ts";
import { senderTx } from "./work-sender.ts";

export const WITHDRAWN_CLAIM = "work.withdrawn_claim";
const WITHDRAWN = "run_withdrawn";
const WAIT = "Waiting for a free agent place.";

export function workWithdrawRun(
  db: ProjectDb,
  id: string,
  fence: number,
  session: string,
  asked: By,
): void {
  write(db, (c) =>
    immediate(c, (tx) => {
      const now = clock(db);
      const live = liveTx(tx, id, now);
      const gone = () => new StoreError({ kind: "run_gone" });
      if (live === null) throw gone();
      const { run, ticket: t } = live;
      if (
        run.fence !== fence ||
        run.agent_id !== asked.actor ||
        deviceTx(tx, asked.actor, session, now) !== run.device_id
      )
        throw gone();
      senderTx(tx, db.projectId, t.chat_id, { ...asked, now, role: runRole(run) }, t.request_seq);
      const activity = tx
        .query(
          `SELECT 1 FROM work_run_routes WHERE run_id=?1
         UNION ALL SELECT 1 FROM work_run_activity WHERE run_id=?1
         UNION ALL SELECT 1 FROM work_run_activity_sources WHERE run_id=?1
         UNION ALL SELECT 1 FROM work_run_usage WHERE run_id=?1 LIMIT 1`,
        )
        .get(id);
      if (activity !== null)
        throw new StoreError({
          kind: "work_rule",
          message: "Only an unstarted Run can be withdrawn.",
        });

      // Spend the claim key even though its Run no longer exists.
      const claim = tx
        .query<{ claim_key: string; claim_digest: Uint8Array | null }, [string]>(
          "SELECT claim_key, claim_digest FROM work_runs WHERE id=?1",
        )
        .get(id);
      if (claim === null) throw gone();
      record(tx, {
        principal: run.agent_id,
        endpoint: WITHDRAWN_CLAIM,
        key: claim.claim_key,
        digest: claim.claim_digest ?? new Uint8Array(),
        status: 410,
        response: id,
        expires_at: Number.MAX_SAFE_INTEGER,
      });

      tx.query("DELETE FROM work_comment_runs WHERE run_id=?1").run(id);
      tx.query("DELETE FROM work_git_authors WHERE run_id=?1").run(id);
      tx.query("DELETE FROM work_sources WHERE run_id=?1").run(id);
      tx.query("UPDATE work_log SET run_id=NULL WHERE item_id=?1 AND run_id=?2").run(t.id, id);
      tx.query("DELETE FROM work_runs WHERE id=?1").run(id);
      tx.query(
        "UPDATE work_dispatch SET state='retired', ended_at=?3 WHERE ticket_id=?1 AND ticket_rev=?2 AND state='claimed'",
      ).run(t.id, run.ticket_rev - 1, now);

      const state = run.purpose === "review" ? "review" : "ready";
      const rev = t.rev + 1;
      tx.query(
        "UPDATE work_tickets SET state=?2, holder=NULL, rev=?3, updated_at=?4 WHERE id=?1",
      ).run(t.id, state, rev, now);
      openTx(tx, t.id, rev, run.purpose, now, run.rebase === 1);
      logTx(
        tx,
        "ticket",
        t.id,
        rev,
        WITHDRAWN,
        asked.actor,
        [runTicketState(run), state],
        WAIT,
        null,
        now,
      );
      changedTx(tx, "ticket", t.id, t.chat_id, state, rev, now);
    }),
  );
}

/** The wait belongs to the current unheld dispatch, so a new claim clears it. */
export function workCapacityWait(db: ProjectDb, t: Ticket): string | null {
  if (t.holder !== null || t.waits !== null || (t.state !== "ready" && t.state !== "review"))
    return null;
  return read(db, (c) =>
    c
      .query("SELECT 1 FROM work_log WHERE item_id=?1 AND rev=?2 AND op=?3")
      .get(t.id, t.rev, WITHDRAWN) === null
      ? null
      : WAIT,
  );
}
