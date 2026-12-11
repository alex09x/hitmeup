/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The lead agent in tests: a board whose Ticket site#1 has a candidate in
// Review, a lead (an agent of the coordinator role), and short ways to hand
// the Ticket to the lead and to claim and end a lead Run over the API.
// Names are invented ones.

import type { LeadCause } from "@hitmeup/store/src/project/lead-core.ts";
import { workLeadOpen } from "@hitmeup/store/src/project/lead-runs.ts";
import { workTicketById } from "@hitmeup/store/src/project/work.ts";
import { getProjectDb } from "../src/projects.ts";
import { get, post } from "./board.ts";
import { build, reviewSetup } from "./review.ts";
import { coordinator } from "./shape.ts";
import { type Json, ok, type Team } from "./team.ts";

export const ticket1 = (t: Team) => get(t, t.alex, "/requests/site/tickets/1");

/** site#1 with a candidate in Review, a lead `boss`, and the lead Run opened for the Ticket. */
export async function leadBoard(t: Team, cause: LeadCause = "stronger_failed") {
  const [list, builder, reviewerToken] = await reviewSetup(t);
  await build(t, builder, list, "build", "end");
  const boss = await coordinator(t, "boss", 5);
  const w = { list, builder, reviewer: reviewerToken, boss, claims: 0, ends: 0 };
  return {
    ...w,
    /** Hand site#1 to the lead: the lead Run. */
    open(): Promise<void> {
      return openFor(t, cause);
    },
    /** Claim as `who` (the lead by default); the response. */
    claimAs(who = boss, key = `lead-claim-${++w.claims}`) {
      return post(t, who, "/lead-runs/claim", { key, machine: "studio", allowed: list });
    },
    /** The hand-off of a successful claim. */
    async claim(): Promise<Json> {
      return ok(
        post(t, boss, "/lead-runs/claim", {
          key: `lead-claim-${++w.claims}`,
          machine: "studio",
          allowed: list,
        }),
      );
    },
    /** End the run of hand-off `h` with `decision` (or a failure); the response. */
    endAs(h: Json, body: Json, who = boss) {
      const run = h.run as Json;
      return post(t, who, `/lead-runs/${String(run.id)}/end`, {
        fence: run.fence,
        key: `lead-end-${++w.ends}`,
        ...body,
      });
    },
    end(h: Json, decision: Json) {
      return ok(this.endAs(h, { decision }));
    },
  };
}

async function openFor(t: Team, cause: LeadCause): Promise<void> {
  const db = getProjectDb(t.srv.state.projects, t.pid);
  const id = String((await ticket1(t)).id);
  const by = workTicketById(db, id)?.created_by ?? "";
  workLeadOpen(db, id, cause, { actor: by, role: null, now: t.srv.clock.nowMs() });
}

/** The Ticket as a person reads it, with its `lead` part. */
export const leadPart = async (t: Team): Promise<Json> => (await ticket1(t)).lead as Json;
