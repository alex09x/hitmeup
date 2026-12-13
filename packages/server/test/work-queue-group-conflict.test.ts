/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The base does not merge into a group's branch (no Rust counterpart): the
// Queue's red names the conflicting paths, the group's Ticket waits for the
// lead and a group merge Run is wanted; no Request is opened. The lane claims
// the merge and reports it, the Queue lands it, and a clean sync lets the
// Ticket into the Queue again. Two failed attempts end in the manual wait,
// told to the lead once.

import { expect, test } from "bun:test";
import { GroupMergeClaim } from "@hitmeup/proto";
import { code, create, enroll, key } from "./agent.ts";
import { get, go, post, send } from "./board.ts";
import { machineOf, sessionOf } from "./catalog.ts";
import { queueDevice, step, take } from "./queue.ts";
import { allowed, claim, end, ready, runner, tokenOf } from "./runs.ts";
import { coordinator } from "./shape.ts";
import { call, type Json, ok, type Team, team } from "./team.ts";

const BRANCH = "hmu/group/g1";
const MERGE = "/v1/worker/projects/shop/groups/g1/merge";
const CONFLICT_NOTE = "Waits for the lead on the group branch: ";
const OLD = "a".repeat(40);
const BASE = "b".repeat(40);
const HEAD = "c".repeat(40);

/** The Queue device, an admin's machine, and an entry of group g1's accepted Ticket. */
async function inQueue(t: Team) {
  const list = allowed(await ready(t));
  const lander = await queueDevice(t, "lander", 3);
  const [builder] = await runner(t, "builder", 1);
  const machine = await sessionOf(t.srv, await machineOf(t.srv, t.alex, 71));
  await ok(
    call(t.srv, "POST", "/v1/projects/shop/request-groups", t.alex, {
      groups: [{ requests: ["site"], reason: "One page." }],
    }),
  );
  await ok(post(t, lander, "/queue/branches", { repo: "web" }));
  await ok(post(t, lander, "/queue/branches/g1/made", { repo: "web" }));
  const h = await ok(claim(t, builder, "build", list));
  await ok(end(t, builder, h.run as Json, "end", 0));
  await ok(go(t, t.alex, 1, "accepted"));
  const lane = {
    jobs: async () =>
      ((await ok(call(t.srv, "GET", "/v1/worker/group-merge-jobs", machine))).items as Json[]) ??
      [],
    // The lane's wire contract (packages/cli/src/worker-group-merge.ts): the claim reply is
    // the strict, flat GroupMergeClaim, or `claim: null`; the report goes to `merge/result`.
    claim: async (): Promise<GroupMergeClaim | null> => {
      const body = { attempt: 1 };
      const r = await ok(call(t.srv, "POST", `${MERGE}/claim`, machine, body));
      return r.claim === null ? null : GroupMergeClaim.parse(r);
    },
    report: (body: Json) => call(t.srv, "POST", `${MERGE}/result`, machine, body),
  };
  /** The stand's main check reports the base head `head` (no GitHub link here). */
  const baseHead = async (head: string) => {
    const rule = { argv: ["prog", "check", "--full"], profile: "check" };
    await ok(send(t, "PUT", t.alex, "/settings/main_check", { value: rule }));
    return ok(
      call(t.srv, "POST", "/v1/worker/projects/shop/repos/web/ci/base", machine, {
        branch: "main",
        source: "stand",
        state: "green",
        head_sha: head,
      }),
    );
  };
  return { lander, lane, baseHead };
}

const red = (paths: string[]): Json => ({
  action: "red",
  manual: true,
  why: "The base does not merge into the group branch.",
  group_conflict: { branch: BRANCH, paths },
});

/** Every Request of the project, by code. */
const requests = async (t: Team) =>
  ((await get(t, t.alex, "/requests")).items as Json[]).map((r) => r.code);

const group = (t: Team) => get(t, t.alex, "/request-groups/g1");

test("c1: a conflict at the landing parks the Ticket for the lead, wants a merge and opens no Request; the merge lands and a clean sync frees it", async () => {
  const t = await team();
  const { lander, lane, baseHead } = await inQueue(t);
  const before = await requests(t);
  const q = (await ok(take(t, lander, "take-1"))).entry as Json;
  expect(q.group_branch).toBe(BRANCH);
  const r = await ok(step(t, lander, q, "red-1", red(["a.txt", "b.txt"])));
  expect(r.phase).toBe("retired");
  const ticket = await get(t, t.alex, "/requests/site/tickets/1");
  expect(ticket.waits).toBe("lead");
  expect(String(ticket.note).startsWith(CONFLICT_NOTE)).toBe(true);
  expect(await requests(t)).toEqual(before);
  expect(await group(t)).toMatchObject({ merge_state: "wanted", merge_attempts: 0 });
  // While it waits the Queue does not take it again.
  expect((await ok(take(t, lander, "take-2"))).entry).toBeNull();
  // The lane lists the merge, claims it, and the Run reports its merge commit.
  const jobs = await lane.jobs();
  expect(jobs).toEqual([
    expect.objectContaining({
      project: "shop",
      group: "g1",
      branch: BRANCH,
      repo: "web",
      base: "main",
      paths: ["a.txt", "b.txt"],
      attempt: 1,
    }),
  ]);
  const held = (await lane.claim()) as GroupMergeClaim;
  expect(held).toMatchObject({ fence: 1, job: { group: "g1", attempt: 1 } });
  expect(await lane.claim()).toBeNull();
  const result = {
    status: "ok",
    claim: held.claim,
    fence: held.fence,
    old_head: OLD,
    base_sha: BASE,
    head_sha: HEAD,
    ref: "refs/heads/hmu/merge-g1/run1",
    checks: [],
  };
  // A report of another claim changes nothing; a bad shape is refused.
  expect(await ok(lane.report({ ...result, claim: "OTHER" }))).toMatchObject({ applied: false });
  expect((await lane.report({ ...result, head_sha: "x" })).status).toBe(400);
  expect(await ok(lane.report(result))).toEqual({ applied: true, state: "ready" });
  // The Queue lists the finished merge and lands it.
  const finished = await ok(post(t, lander, "/queue/merges", { repo: "web" }));
  expect(finished.items).toEqual([
    {
      project: "shop",
      group: "g1",
      branch: BRANCH,
      base: "main",
      old_head: OLD,
      base_sha: BASE,
      head_sha: HEAD,
      ref: "refs/heads/hmu/merge-g1/run1",
      checks: [],
    },
  ]);
  const land = (landing: Json) =>
    ok(post(t, lander, "/queue/merges/g1/landing", { repo: "web", landing }));
  expect(await land({ status: "landed", head_sha: HEAD })).toMatchObject({
    applied: true,
    state: "idle",
  });
  expect(await land({ status: "landed", head_sha: HEAD })).toMatchObject({ applied: false });
  // The branch is up to date with the base head the server knows: the Ticket is eligible
  // again, nobody re-queues it. A 0 measured at no known head frees nothing.
  const behind = (commit?: string) =>
    ok(
      post(t, lander, "/queue/branches/g1/behind", {
        repo: "web",
        behind: 0,
        base: "main",
        commit,
      }),
    );
  await behind();
  expect((await get(t, t.alex, "/requests/site/tickets/1")).waits).toBe("lead");
  await baseHead(BASE);
  await behind(BASE);
  expect((await get(t, t.alex, "/requests/site/tickets/1")).waits).toBeFalsy();
  const again = (await ok(take(t, lander, "take-3"))).entry as Json;
  expect(again.group_branch).toBe(BRANCH);
  expect(await requests(t)).toEqual(before);
});

test("c4: after two failed attempts the Ticket and the group card carry the manual steps, the lead is told once, and a further conflict starts no Run", async () => {
  const t = await team();
  const { lander, lane } = await inQueue(t);
  const lead = await coordinator(t, "planner", 7);
  const before = await requests(t);
  const q = (await ok(take(t, lander, "take-1"))).entry as Json;
  await ok(step(t, lander, q, "red-1", red(["a.txt"])));
  const fail = async () => {
    const held = (await lane.claim()) as GroupMergeClaim;
    return ok(
      lane.report({ status: "failed", claim: held.claim, fence: held.fence, reason: "Markers." }),
    );
  };
  expect(await fail()).toEqual({ applied: true, state: "wanted" });
  expect((await lane.jobs())[0]?.attempt).toBe(2);
  expect(await fail()).toEqual({ applied: true, state: "failed" });
  const g = await group(t);
  expect(g).toMatchObject({ merge_state: "failed", merge_attempts: 2 });
  const manual = String(g.merge_note);
  for (const part of [
    BRANCH,
    "main",
    "a.txt",
    "check out",
    "merge the base main",
    "resolve",
    "push the branch",
  ])
    expect(manual).toContain(part);
  const ticket = await get(t, t.alex, "/requests/site/tickets/1");
  expect(ticket.waits).toBe("lead");
  expect(ticket.note).toBe(`${CONFLICT_NOTE}${manual}`);
  // One line to the group's chat, waking the lead.
  const told = async () =>
    (await t.inbox(lead, "?attention=wake"))
      .map((i) => String((i.message as Json).body))
      .filter((b) => b.startsWith("Group g1:"));
  expect(await told()).toEqual([`Group g1: ${manual}`]);
  // A conflict found by the sync now goes straight to the wait: no job, no new attempt.
  const sync = { repo: "web", base: "main", branch: BRANCH, paths: ["a.txt"] };
  expect(await ok(post(t, lander, "/queue/branches/g1/conflict", sync))).toEqual({
    code: "g1",
    applied: false,
    state: "failed",
  });
  expect(await lane.jobs()).toEqual([]);
  expect(await lane.claim()).toBeNull();
  expect(await told()).toHaveLength(1);
  expect(await requests(t)).toEqual(before);
});

test("c4: refused landings by a Queue device with no seat in the group's chat still tell the lead once", async () => {
  const t = await team();
  const { lander, lane } = await inQueue(t);
  const lead = await coordinator(t, "planner", 7);
  const q = (await ok(take(t, lander, "take-1"))).entry as Json;
  await ok(step(t, lander, q, "red-1", red(["a.txt"])));
  // The Queue of `web` is now a device enrolled but never seated in the group's chat.
  await ok(create(t, t.alex, { name: "unseated" }));
  const d = await enroll(t.srv, t.name, "unseated", await code(t, t.alex, "unseated"), key(5));
  await ok(send(t, "PUT", t.alex, `/queue/devices/unseated/${d.device_id}`, { repo: "web" }));
  const device = await tokenOf(t, d);
  const refuse = async () => {
    const held = (await lane.claim()) as GroupMergeClaim;
    const result = { claim: held.claim, fence: held.fence, old_head: OLD, base_sha: BASE };
    await ok(lane.report({ status: "ok", ...result, head_sha: HEAD, ref: "refs/x", checks: [] }));
    const landing = { status: "refused", head_sha: HEAD, reason: "Wrong parents." };
    return ok(post(t, device, "/queue/merges/g1/landing", { repo: "web", landing }));
  };
  expect(await refuse()).toEqual({ code: "g1", applied: true, state: "wanted" });
  expect(await refuse()).toEqual({ code: "g1", applied: true, state: "failed" });
  const manual = String((await group(t)).merge_note);
  const told = async () =>
    (await t.inbox(lead, "?attention=wake"))
      .map((i) => String((i.message as Json).body))
      .filter((b) => b.startsWith("Group g1:"));
  expect(await told()).toEqual([`Group g1: ${manual}`]);
  // Later calls of the merge routes do not tell it again.
  await ok(post(t, device, "/queue/merges", { repo: "web" }));
  await lane.jobs();
  expect(await told()).toHaveLength(1);
});

test("c7: the sync's conflict report on a made branch wants a merge once; the Queue and lane routes refuse strangers", async () => {
  const t = await team();
  const { lander, lane } = await inQueue(t);
  const sync = { repo: "web", base: "main", branch: BRANCH, paths: ["x.txt"] };
  const report = (code: string, body: Json, who = lander) =>
    post(t, who, `/queue/branches/${code}/conflict`, body);
  expect(await ok(report("g1", sync))).toEqual({ code: "g1", applied: true, state: "wanted" });
  expect(await ok(report("g1", sync))).toEqual({ code: "g1", applied: false, state: "wanted" });
  expect((await lane.jobs()).map((j) => [j.group, j.paths])).toEqual([["g1", ["x.txt"]]]);
  expect((await report("g9", sync)).status).toBe(404);
  expect((await report("g1", { ...sync, paths: "x" })).status).toBe(400);
  // A person is not the Queue device; a Queue device is not the lane.
  expect((await report("g1", sync, t.alex)).status).toBe(403);
  expect((await post(t, t.alex, "/queue/merges", { repo: "web" })).status).toBe(403);
  expect(
    (await call(t.srv, "POST", "/v1/worker/projects/shop/groups/g1/merge/claim", lander, {}))
      .status,
  ).toBeGreaterThanOrEqual(400);
  // Nothing is ready to land yet; a landing report on a merge that is not ready changes nothing.
  expect((await ok(post(t, lander, "/queue/merges", { repo: "web" }))).items).toEqual([]);
  expect(
    await ok(
      post(t, lander, "/queue/merges/g1/landing", {
        repo: "web",
        landing: { status: "stale", head_sha: HEAD },
      }),
    ),
  ).toEqual({ code: "g1", applied: false, state: "wanted" });
});
