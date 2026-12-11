/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A board whose Ticket T1 has a candidate in Review, a lead (an agent of the
// coordinator role), and short ways to open, claim and end lead Runs, for
// the tests of the lead's rounds and decisions.

import { lead } from "@hitmeup/proto";
import type { LeadCause, LeadRun } from "../src/project/lead-core.ts";
import { type LeadEnded, type LeadLines, workLeadEnd } from "../src/project/lead-decide.ts";
import { type ClaimedLead, workLeadClaim, workLeadOpen } from "../src/project/lead-runs.ts";
import { type LogEntry, workLog } from "../src/project/work.ts";
import { post } from "./board-support.ts";
import { resubmitWorld } from "./resubmit-support.ts";

/** The project `P1` of resubmitWorld with T1's candidate in Review and the lead `LEAD`. */
export function leadWorld() {
  const w = resubmitWorld();
  const boss = w.who("LEAD", "coordinator", "claude", 3);
  const candidate = w.built();
  let n = 0;
  const l = {
    ...w,
    boss,
    candidate,
    /** A line template in the built-in group. */
    lines(): LeadLines {
      const [now, line] = w.b.tick();
      return { post: post(line, line, now), body_chars: 4096 };
    },
    /** Hand T1 (or `ticket`) to the lead, as alex. */
    open(cause: LeadCause = "stronger_failed", ticket = "T1"): LeadRun | null {
      return workLeadOpen(w.db, ticket, cause, { actor: "A", role: null, now: 0 });
    },
    /** Claim lead Run `run` as the lead. */
    claim(run: LeadRun): ClaimedLead {
      n += 1;
      const key = `lead-claim-${n}`;
      const got = workLeadClaim(
        w.db,
        run.id,
        { actor: boss.agent, role: null, now: 0 },
        { key, digest: new TextEncoder().encode(key), session: boss.session },
      );
      if (got === null) throw new Error(`lead Run ${run.id} was not claimed`);
      return got;
    },
    /** End the claimed Run with `decision` (parsed as the server reads it) or a failure. */
    end(c: ClaimedLead, decision: unknown, failed: string | null = null): LeadEnded {
      n += 1;
      const key = `lead-end-${n}`;
      return workLeadEnd(
        w.db,
        c.run.id,
        {
          fence: c.run.fence,
          key,
          digest: new TextEncoder().encode(key),
          session: boss.session,
          decision: decision === null ? null : lead.Decision.parse(decision),
          failed,
        },
        { actor: boss.agent, role: null, now: 0 },
        l.lines(),
      );
    },
    /** Open, claim and end a round with `decision`. */
    round(decision: unknown, failed: string | null = null): LeadEnded {
      const run = l.open();
      if (run === null) throw new Error("no lead round opened");
      return l.end(l.claim(run), decision, failed);
    },
    /** The journal entries of item `id` with op `op`. */
    log(op: string, id = "T1"): LogEntry[] {
      return workLog(w.db, id).filter((e) => e.op === op);
    },
    /** The lead Runs of T1, by round. */
    runs(): { id: string; round: number; state: string }[] {
      return w.sql((c) =>
        c
          .query<{ id: string; round: number; state: string }, []>(
            "SELECT id, round, state FROM work_lead_runs WHERE ticket_id='T1' ORDER BY round",
          )
          .all(),
      );
    },
    /** T1's lead rounds used. */
    used(): number {
      return (
        w.sql((c) =>
          c
            .query<{ n: number }, []>("SELECT lead_rounds AS n FROM work_tickets WHERE id='T1'")
            .get(),
        )?.n ?? -1
      );
    },
  };
  return l;
}

export type LeadWorld = ReturnType<typeof leadWorld>;
