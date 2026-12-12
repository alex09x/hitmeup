/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A group branch that moves after the merge Run started (no Rust counterpart):
// the Queue pushes nothing and reports the result stale, the Run is repeated
// from the new head with no failed attempt counted, however many times the
// branch moves; the result that finally finds the branch where the Run started
// lands.

import { expect, setDefaultTimeout, test } from "bun:test";
import { BOTH, BRANCH, conflict, REF, result, stand } from "./cli-queue-merge-support.ts";

setDefaultTimeout(180_000);

test("c4: a branch that moved after the Run started is never pushed to; the Run repeats from the new head, uncounted, until it lands", async () => {
  const s = await stand(false);
  const { main } = conflict(s);
  await s.queue();
  expect(s.group()).toMatchObject({ merge_state: "wanted", merge_attempts: 0 });
  let tip = s.g("rev-parse", REF);
  for (const n of [1, 2, 3]) {
    expect(await s.lane(BOTH)).toBe(1);
    // Each Run starts from the head the branch has now.
    const r = result(s);
    expect(r.old_head).toBe(tip);
    s.commit(BRANCH, `moved${n}.txt`, String(n), tip);
    const moved = s.g("rev-parse", REF);
    expect(await s.queue()).toContain("moved since the merge Run started");
    // Nothing was pushed: the branch is where the other push left it.
    expect(s.g("rev-parse", REF)).toBe(moved);
    expect(s.g("rev-list", "--count", `${tip}..${REF}`)).toBe("1");
    tip = moved;
    // Not a failed attempt: the merge is wanted again and the next Run is still the first attempt.
    expect(s.group()).toMatchObject({ merge_state: "wanted", merge_attempts: 0 });
    const jobs = (await s.client.call("GET", "/v1/worker/group-merge-jobs")) as {
      items: { attempt: number }[];
    };
    expect(jobs.items.map((j) => j.attempt)).toEqual([1]);
  }
  expect(await s.lane(BOTH)).toBe(1);
  const last = result(s);
  expect(last.old_head).toBe(tip);
  await s.queue();
  expect(s.g("rev-parse", REF)).toBe(last.head_sha);
  expect(s.g("rev-list", "--parents", "-n", "1", REF)).toBe(`${last.head_sha} ${tip} ${main}`);
  expect(s.group()).toMatchObject({ merge_state: "idle", merge_attempts: 0, behind: 0 });
  expect(s.g("show", `${REF}:moved3.txt`)).toBe("3");
});
