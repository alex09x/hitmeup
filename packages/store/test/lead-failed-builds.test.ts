/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A Ticket whose builds end with no green result MAX_FAILED times in a row
// waits for the lead and gets an open lead Run with the cause
// `failed_builds`, in the same transaction. The coordinator's ready hint sees
// it, and the lead's rewrite puts the Ticket back in Ready with the failure
// count restarted.

import { expect, test } from "bun:test";
import { lead } from "@hitmeup/proto";
import { workLeadEnd } from "../src/project/lead-decide.ts";
import { workLeadClaim } from "../src/project/lead-runs.ts";
import { MAX_FAILED } from "../src/project/work-run-end.ts";
import { workerReadyHint } from "../src/project/worker-team.ts";
import type { WorkerGrant } from "../src/project/worker-team-types.ts";
import { ALL, post } from "./board-support.ts";
import { resubmitWorld, type World } from "./resubmit-support.ts";

function fail(w: World, why: string): void {
  const run = w.claim("build", w.builder);
  w.end(run, w.builder, { kind: "failed", why });
}

const leads = (w: World) =>
  w.sql((c) =>
    c
      .query<{ id: string; cause: string; state: string; round: number }, []>(
        "SELECT id, cause, state, round FROM work_lead_runs WHERE ticket_id='T1' ORDER BY round",
      )
      .all(),
  );

function stuck() {
  const w = resubmitWorld();
  const boss = w.who("LEAD", "coordinator", "claude", 3);
  for (let i = 1; i <= MAX_FAILED; i++) fail(w, `the agent changed nothing (${i})`);
  return { w, boss };
}

test("c1: three failed builds in a row: waits for the lead, one open lead Run, the hint is set", () => {
  const { w, boss } = stuck();
  const t = w.ticket();
  expect([t.state, t.waits, t.failed_runs]).toEqual(["ready", "lead", MAX_FAILED]);
  const runs = leads(w);
  expect(runs).toHaveLength(1);
  expect(runs[0]).toMatchObject({ cause: "failed_builds", state: "open", round: 1 });
  // The note names the failed builds and their last reports.
  expect(t.note).toContain("Failed builds");
  expect(t.note).toContain("the agent changed nothing (1)");
  expect(t.note).toContain(`the agent changed nothing (${MAX_FAILED})`);
  const grant: WorkerGrant = {
    role: "coordinator",
    agent_id: boss.agent,
    device_id: "d1",
    label: "coordinator",
    family: "claude",
  };
  expect(workerReadyHint(w.db, ALL, "app", grant, 1000)).toBe(runs[0]?.id ?? "");
});

test("two failed builds open no lead Run", () => {
  const w = resubmitWorld();
  w.who("LEAD", "coordinator", "claude", 3);
  for (let i = 1; i < MAX_FAILED; i++) fail(w, "no");
  expect(leads(w)).toEqual([]);
});

test("c2: the lead rewrites the Ticket: Ready, the failure count restarted", () => {
  const { w, boss } = stuck();
  const run = leads(w)[0];
  if (run === undefined) throw new Error("no lead Run");
  const claimed = workLeadClaim(
    w.db,
    run.id,
    { actor: boss.agent, role: null, now: 0 },
    { key: "k1", digest: new TextEncoder().encode("k1"), session: boss.session },
  );
  if (claimed === null) throw new Error("not claimed");
  const [now, line] = w.b.tick();
  const out = workLeadEnd(
    w.db,
    run.id,
    {
      fence: claimed.run.fence,
      key: "e1",
      digest: new TextEncoder().encode("e1"),
      session: boss.session,
      decision: lead.Decision.parse({
        kind: "rewrite",
        reason: "The text did not say which file to change.",
        title: "Write one page",
        text: "Change only index.html.",
        criteria: ["index.html opens"],
        profile: "web",
      }),
      failed: null,
    },
    { actor: boss.agent, role: null, now: 0 },
    { post: post(line, line, now), body_chars: 4096 },
  );
  const t = out.ticket;
  expect([t.state, t.waits, t.failed_runs, t.text]).toEqual([
    "ready",
    null,
    0,
    "Change only index.html.",
  ]);
});
