/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A project with no Request to shape and one Ticket that waits for the lead:
// the coordinator's ready hint wakes its line, and one worker pass claims the
// lead Run. Before, the hint looked only at Inbox and Shaping, so nobody
// claimed it.

import { Database } from "bun:sqlite";
import { expect, setDefaultTimeout, test } from "bun:test";
import { getProjectDb } from "@hitmeup/server/src/projects.ts";
import { workLeadOpen } from "@hitmeup/store/src/project/lead-runs.ts";
import { Harness } from "./harness.ts";
import { projectId } from "./messaging-support.ts";
import { manualWork } from "./runner-support.ts";
import { read, setup, step, team } from "./worker-team-support.ts";

// A worker pass starts agents: a minute, not seconds.
setDefaultTimeout(240_000);

interface LeadRow {
  state: string;
  agent_id: string | null;
}

test("one worker pass starts the coordinator line and it claims the lead Run", async () => {
  const h = await Harness.start();
  const origin = await setup(h);
  await team(h, "shop", origin, true);
  // Request site in Building with Ticket site#1 Ready, then handed to the lead.
  await manualWork(h);
  const db = getProjectDb(h.srv.state.projects, projectId(h, "shop"));
  const sql = <T>(f: (c: Database) => T): T => {
    const c = new Database(db.path);
    try {
      return f(c);
    } finally {
      c.close();
    }
  };
  const ticket = sql(
    (c) => c.query<{ id: string }, []>("SELECT id FROM work_tickets").get()?.id ?? "",
  );
  const owner = sql(
    (c) => c.query<{ id: string }, []>("SELECT created_by AS id FROM work_tickets").get()?.id ?? "",
  );
  const run = workLeadOpen(db, ticket, "cannot_check", { actor: owner, role: null, now: 0 });
  if (run === null) throw new Error("no lead Run opened");
  const states = sql((c) =>
    c
      .query<{ state: string }, []>(
        "SELECT state FROM work_requests WHERE state IN ('inbox','shaping')",
      )
      .all(),
  );
  expect(states).toEqual([]);
  // The team's coordinator: the adopted planner agent.
  const planner = JSON.parse(read(h, "agents/shop/planner.json").toString()) as {
    agent_id: string;
  };

  await step(h);

  const lead = sql((c) =>
    c
      .query<LeadRow, [string]>("SELECT state, agent_id FROM work_lead_runs WHERE id=?1")
      .get(run.id),
  );
  // The lead Run was claimed by the team's coordinator, whatever its agent decided after.
  expect(lead?.state).not.toBe("open");
  expect(lead?.state).not.toBe("retired");
  expect(lead?.agent_id).toBe(planner.agent_id);
});
