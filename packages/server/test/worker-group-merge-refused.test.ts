/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The worker lane says why it does not take a group's wanted merge (no Rust
// counterpart): `POST /v1/worker/projects/{p}/groups/{code}/merge/refused`.
// The group waits for a person with the reason, stays listed for the lane, and
// works (or merges) on once the lane claims it; a stale attempt or a machine
// of a non-admin changes nothing, not even an expiry or a notice that is due;
// a reason that stood 20 minutes is told to the lead once, and one withdrawn
// and reported again counts from zero.

import { expect, test } from "bun:test";
import {
  GROUP_MERGE_REFUSAL_EXPIRY_MS as EXPIRY,
  GROUP_MERGE_REFUSAL_LEAD_DELAY_MS as LEAD,
} from "@hitmeup/proto";
import { write } from "@hitmeup/store/src/conn.ts";
import { getProjectDb } from "../src/projects.ts";
import { get, go, post } from "./board.ts";
import { machineOf, sessionOf } from "./catalog.ts";
import { queueDevice } from "./queue.ts";
import { allowed, claim, end, ready, runner, tokenOf } from "./runs.ts";
import { coordinatorDevice } from "./shape.ts";
import { call, type Json, ok, type Team, team } from "./team.ts";

const BRANCH = "hmu/group/g1";
const MERGE = "/v1/worker/projects/shop/groups/g1/merge";
const MIN = 60_000;

/** Group g1 with a made branch whose merge is wanted, and the lane of an admin's machine. */
async function wanted(t: Team) {
  const list = allowed(await ready(t));
  const lander = await queueDevice(t, "lander", 3);
  const [builder] = await runner(t, "builder", 1);
  // A fresh session for every call, as the lane renews it (a session lasts 15 minutes).
  const m = await machineOf(t.srv, t.alex, 71);
  const fresh = () => sessionOf(t.srv, m);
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
  const sync = { repo: "web", base: "main", branch: BRANCH, paths: ["a.txt"] };
  await ok(post(t, lander, "/queue/branches/g1/conflict", sync));
  const lane = {
    jobs: async () =>
      ((await ok(call(t.srv, "GET", "/v1/worker/group-merge-jobs", await fresh()))).items as
        | Json[]
        | undefined) ?? [],
    claim: async () => ok(call(t.srv, "POST", `${MERGE}/claim`, await fresh(), {})),
    refused: async (reason: string, attempt = 1, who?: string) =>
      call(t.srv, "POST", `${MERGE}/refused`, who ?? (await fresh()), { attempt, reason }),
  };
  return { lane };
}

const group = (t: Team) => get(t, t.alex, "/request-groups/g1");

test("c1, c2: a refused report makes the group wait with the reason; the merge stays listed and a claim clears the wait", async () => {
  const t = await team();
  const { lane } = await wanted(t);
  expect(await group(t)).toMatchObject({ state: "working", merge_state: "wanted" });
  expect(await ok(lane.refused("No place fits the job."))).toEqual({
    applied: true,
    state: "wanted",
  });
  const g = await group(t);
  expect(g.state).toBe("waiting_for_person");
  expect(String(g.wait_reason)).toContain("No place fits the job.");
  // The lane still gets the job, so it can retry.
  expect((await lane.jobs()).map((j) => [j.group, j.attempt])).toEqual([["g1", 1]]);
  const held = await lane.claim();
  expect(held.claim).not.toBeNull();
  expect(await group(t)).toMatchObject({ state: "working", wait_reason: null });
});

test("c6: a stale attempt or a machine of a non-admin changes nothing; a bad body is refused", async () => {
  const t = await team();
  const { lane } = await wanted(t);
  expect(await ok(lane.refused("Old attempt.", 2))).toEqual({ applied: false, state: "wanted" });
  expect(await group(t)).toMatchObject({ state: "working", wait_reason: null });
  const carol = await sessionOf(t.srv, await machineOf(t.srv, t.carol, 72));
  expect((await lane.refused("Not mine.", 1, carol)).status).toBe(404);
  expect(await group(t)).toMatchObject({ state: "working", wait_reason: null });
  expect((await lane.refused("", 1)).status).toBe(400);
  expect(
    (await call(t.srv, "POST", "/v1/worker/projects/shop/groups/g9/merge/refused", carol, {}))
      .status,
  ).toBeGreaterThanOrEqual(400);
});

test("c5: a reason that stands 20 minutes is told to the lead once, not before; withdrawn and back, it counts from zero", async () => {
  const t = await team();
  const { lane } = await wanted(t);
  const lead = await coordinatorDevice(t, "planner", 7);
  // A fresh session of the lead's device each time: the test clock outlives one.
  const told = async () =>
    (await t.inbox(await tokenOf(t, lead), "?attention=wake"))
      .map((i) => String((i.message as Json).body))
      .filter((b) => b.startsWith("Group g1: its merge Run has not been taken"));
  const step = 4 * MIN;
  /** Report the reason every `step` for `ms`, the lane listing its jobs each time. */
  const standFor = async (ms: number) => {
    for (let waited = 0; waited < ms; waited += step) {
      t.srv.clock.advance(Math.min(step, ms - waited));
      await lane.jobs();
      await ok(lane.refused("No place."));
    }
  };
  await ok(lane.refused("No place."));
  await standFor(LEAD - MIN);
  expect(await told()).toEqual([]);
  t.srv.clock.advance(MIN);
  await lane.jobs();
  const lines = await told();
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain("No place.");
  // Told once, however long it stands.
  await standFor(2 * step);
  expect(await told()).toHaveLength(1);
  // The lane stops reporting: the reason is withdrawn and the group works again.
  t.srv.clock.advance(EXPIRY + 1);
  await lane.jobs();
  expect(await group(t)).toMatchObject({ state: "working", wait_reason: null });
  // It comes back: the count starts from zero.
  await ok(lane.refused("No place."));
  expect((await group(t)).state).toBe("waiting_for_person");
  await standFor(LEAD - MIN);
  expect(await told()).toHaveLength(1);
  await standFor(MIN);
  await lane.jobs();
  expect(await told()).toHaveLength(2);
});

test("c1, c2: a merging group whose sync is wanted waits with the reason and merges on once claimed", async () => {
  const t = await team();
  const { lane } = await wanted(t);
  const db = getProjectDb(t.srv.state.projects, t.pid);
  const head = "a".repeat(40);
  write(db, (c) =>
    c
      .query(
        `UPDATE request_groups SET state='merging', review_head=?1, sync_state='wanted',
                sync_old_head=?1, sync_base=?2 WHERE code='g1'`,
      )
      .run(head, "b".repeat(40)),
  );
  const since = (await group(t)).merging_since;
  expect(since).not.toBeNull();
  expect(await ok(lane.refused("No place."))).toEqual({ applied: true, state: "wanted" });
  const g = await group(t);
  expect(g.state).toBe("waiting_for_person");
  expect(String(g.wait_reason)).toContain("No place.");
  expect((await lane.jobs()).map((j) => j.group)).toEqual(["g1"]);
  await lane.claim();
  expect(await group(t)).toMatchObject({
    state: "merging",
    wait_reason: null,
    merging_since: since,
  });
});

test("c6: a stale report neither withdraws an expired reason nor tells the lead a due one", async () => {
  const t = await team();
  const { lane } = await wanted(t);
  const lead = await coordinatorDevice(t, "planner", 7);
  const told = async () =>
    (await t.inbox(await tokenOf(t, lead), "?attention=wake")).filter((i) =>
      String((i.message as Json).body).startsWith("Group g1: its merge Run has not been taken"),
    );
  // Reported every 4 minutes up to 19 minutes, then due at 21: no jobs call in between.
  await ok(lane.refused("No place."));
  for (let waited = 4 * MIN; waited < LEAD; waited += 4 * MIN) {
    t.srv.clock.advance(4 * MIN);
    await ok(lane.refused("No place."));
  }
  t.srv.clock.advance(3 * MIN);
  await ok(lane.refused("No place."));
  t.srv.clock.advance(2 * MIN);
  expect(await ok(lane.refused("Old attempt.", 2))).toEqual({ applied: false, state: "wanted" });
  expect(await told()).toEqual([]);
  // Expired, not swept: a stale report leaves the group as it is.
  t.srv.clock.advance(EXPIRY);
  const before = await group(t);
  expect(before.state).toBe("waiting_for_person");
  await ok(lane.refused("Old attempt.", 2));
  expect(await group(t)).toEqual(before);
  // The jobs route withdraws it.
  await lane.jobs();
  expect(await group(t)).toMatchObject({ state: "working", wait_reason: null });
});
