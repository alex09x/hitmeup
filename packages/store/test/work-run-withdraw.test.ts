/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

import { expect, test } from "bun:test";
import { workDispatchOpen } from "../src/project/work-dispatch.ts";
import { workCapacityWait, workWithdrawRun } from "../src/project/work-run-withdraw.ts";
import { workRun, workRunsOf } from "../src/project/work-runs.ts";
import { resubmitWorld } from "./resubmit-support.ts";

for (const purpose of ["build", "review", "fix"] as const) {
  test(`withdrawing an unstarted ${purpose} restores its dispatch and preserves counters`, () => {
    const w = resubmitWorld();
    const build = purpose === "build" ? null : w.built();
    if (purpose === "fix") w.reviewed("not_met");
    const who = purpose === "review" ? w.reviewer : w.builder;
    const state = purpose === "review" ? "review" : "ready";
    w.sql((c) => c.run("UPDATE work_tickets SET failed_reviews=1, failed_runs=2 WHERE id='T1'"));
    const before = w.ticket();
    const history = workRunsOf(w.db, before.id, 20).map((r) => r.id);
    for (let i = 0; i < 4; i++) {
      const run = w.claim(purpose, who, purpose === "review" ? build?.id : null);
      const by = { actor: who.agent, role: null, now: 0 };
      expect(() => workWithdrawRun(w.db, run.id, run.fence - 1, who.session, by)).toThrow();
      expect(workRun(w.db, run.id)?.state).toBe("claimed");
      workWithdrawRun(w.db, run.id, run.fence, who.session, by);
      expect(workRun(w.db, run.id)).toBeNull();
      expect(workRunsOf(w.db, before.id, 20).map((r) => r.id)).toEqual(history);
      const after = w.ticket();
      expect(after).toMatchObject({
        state,
        holder: null,
        waits: null,
        failed_reviews: before.failed_reviews,
        failed_runs: before.failed_runs,
        fix_round: before.fix_round,
        candidate_id: before.candidate_id,
        fix_source_id: before.fix_source_id,
      });
      expect(workCapacityWait(w.db, after)).toBe("Waiting for a free agent place.");
      expect(workDispatchOpen(w.db)).toContainEqual({
        ticket_id: before.id,
        ticket_rev: after.rev,
        purpose,
      });
    }
  });
}

test("older worker refusals leave the failure count alone, and the third real failure waits for a person", () => {
  const w = resubmitWorld();
  const build = w.built();
  const failReview = (why: string) =>
    w.end(w.claim("review", w.reviewer, build.id), w.reviewer, { kind: "failed", why });
  failReview("Waiting for an agent: all parallel places are full");
  expect(w.ticket()).toMatchObject({ failed_reviews: 0, waits: null });
  for (let i = 1; i <= 3; i++) {
    failReview("The reviewer crashed during review.");
    expect(w.ticket()).toMatchObject({ failed_reviews: i, waits: i === 3 ? "person" : null });
  }
  expect(w.ticket().note).toBe("Three review Runs failed. A person decides.");
});
