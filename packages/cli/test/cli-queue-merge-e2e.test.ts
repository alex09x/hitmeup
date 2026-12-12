/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The group merge Run, end to end (no Rust counterpart): the base and the
// branch of a group change one file differently. The Queue finds the conflict
// (at the landing of a Ticket, or in the sync between landings), a merge Run
// resolves it with a scripted agent, and the Queue lands the result on the
// group branch by fast-forward. No Request is opened and no person acts; when
// the Run fails twice the Ticket waits for the lead and nothing is pushed.

import { expect, setDefaultTimeout, test } from "bun:test";
import { BOTH, BRANCH, BROKEN, conflict, REF, result, stand } from "./cli-queue-merge-support.ts";

setDefaultTimeout(180_000);

const NOTE = "Waits for the lead on the group branch: ";

test("c1: a Ticket's landing finds the conflict, the merge Run resolves it, the Queue lands it and the Ticket is admitted again", async () => {
  const s = await stand(true);
  const opened = s.requests();
  const { branch, main } = conflict(s);
  await s.queue();
  // The landing's own red: the Ticket waits for the lead, a merge is wanted, no Request.
  expect(s.ticket()).toMatchObject({ state: "accepted", waits: "lead" });
  expect(String(s.ticket().note).startsWith(NOTE)).toBe(true);
  expect(s.group()).toMatchObject({ merge_state: "wanted", merge_attempts: 0 });
  expect(s.g("rev-parse", REF)).toBe(branch);
  expect(await s.lane(BOTH)).toBe(1);
  expect(s.group().merge_state).toBe("ready");
  // The Run pushes nothing.
  expect(s.g("rev-parse", REF)).toBe(branch);
  const r = result(s);
  expect(await s.queue()).toContain("is merged into");
  // The group branch contains the base commit and the Run's merge commit, whose parents are
  // [the group head the Run started from, the base commit].
  expect(s.g("merge-base", "--is-ancestor", main, REF)).toBe("");
  expect(s.g("merge-base", "--is-ancestor", r.head_sha, REF)).toBe("");
  expect(s.g("rev-list", "--parents", "-n", "1", r.head_sha)).toBe(
    `${r.head_sha} ${branch} ${main}`,
  );
  expect(s.g("show", `${r.head_sha}:shared.txt`)).toBe("branch\nmain");
  expect(s.g("rev-list", "--count", `${REF}..main`)).toBe("0");
  // The group's merge state is reset and the Ticket is not parked any more.
  expect(s.group()).toMatchObject({ merge_state: "idle", merge_attempts: 0, behind: 0 });
  expect(s.ticket().waits ?? null).toBeNull();
  // Nobody re-queues it: the Queue takes the Ticket again and lands it on the branch.
  await s.queue();
  expect(s.ticket().state).toBe("done");
  expect(s.g("show", `${REF}:first.txt`)).toBe("first");
  expect(s.g("show", `${REF}:shared.txt`)).toBe("branch\nmain");
  expect(s.requests()).toBe(opened);
});

test("c2: a conflict found only by the sync between landings wants a merge Run with no Ticket waiting", async () => {
  const s = await stand(false);
  const opened = s.requests();
  const { branch, main } = conflict(s);
  expect(await s.queue()).toContain("does not merge");
  // The Ticket was never built: none is parked or waiting in the Queue.
  expect(s.ticket()).toMatchObject({ state: "ready" });
  expect(s.ticket().waits ?? null).toBeNull();
  expect(s.group()).toMatchObject({
    merge_state: "wanted",
    merge_branch: BRANCH,
    merge_base: "main",
  });
  expect(JSON.parse(String(s.group().merge_paths))).toEqual(["shared.txt"]);
  // The sync leaves the branch as it was, and says how far behind it is.
  expect(s.g("rev-parse", REF)).toBe(branch);
  expect(s.group().behind).toBe(1);
  expect(await s.lane(BOTH)).toBe(1);
  expect(s.group().merge_state).toBe("ready");
  await s.queue();
  expect(s.g("merge-base", "--is-ancestor", main, REF)).toBe("");
  expect(s.g("rev-list", "--count", `${REF}..main`)).toBe("0");
  expect(s.g("rev-list", "--parents", "-n", "1", REF)).toBe(
    `${s.g("rev-parse", REF)} ${branch} ${main}`,
  );
  expect(s.group()).toMatchObject({ merge_state: "idle", behind: 0 });
  expect(s.requests()).toBe(opened);
  // Nothing more is wanted.
  expect(await s.lane(BOTH)).toBe(0);
});

test("c3: a merge Run that fails twice leaves the Ticket waiting for the lead with the manual steps, and pushes nothing", async () => {
  const s = await stand(true);
  const opened = s.requests();
  const { branch, main } = conflict(s);
  await s.queue();
  expect(await s.lane(BROKEN)).toBe(1);
  expect(s.group()).toMatchObject({ merge_state: "wanted", merge_attempts: 1 });
  expect(await s.lane(BROKEN)).toBe(1);
  expect(s.group()).toMatchObject({ merge_state: "failed", merge_attempts: 2 });
  const t = s.ticket();
  expect(t).toMatchObject({ state: "accepted", waits: "lead" });
  const note = String(t.note);
  expect(note.startsWith(NOTE)).toBe(true);
  for (const part of [BRANCH, "main", "shared.txt"]) expect(note).toContain(part);
  expect(s.requests()).toBe(opened);
  // The Queue goes on, the conflict is reported again and again: no Run, nothing pushed.
  await s.queue();
  expect(await s.lane(BOTH)).toBe(0);
  expect(s.group()).toMatchObject({ merge_state: "failed", merge_attempts: 2 });
  expect(s.ticket()).toMatchObject({ waits: "lead" });
  expect(s.g("rev-parse", REF)).toBe(branch);
  expect(s.g("rev-parse", "main")).toBe(main);
  expect(s.requests()).toBe(opened);
});
