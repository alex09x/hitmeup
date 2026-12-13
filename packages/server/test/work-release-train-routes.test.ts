/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The release train routes: release now, the urgent mark of a group and the
// status view; who may call them and what they change.

import { expect, test } from "bun:test";
import { read, write } from "@hitmeup/store/src/conn.ts";
import { finishTx } from "@hitmeup/store/src/project/request-groups-release.ts";
import { getProjectDb } from "../src/projects.ts";
import { machineOf, sessionOf } from "./catalog.ts";
import { coordinator } from "./shape.ts";
import { call, type Json, login, ok, type Team, team } from "./team.ts";

const P = "/v1/projects/shop";

/** A team with groups g1 and g2 merged and waiting for a train, and g3 still open. */
async function stand() {
  const t = await team();
  const codes: string[] = [];
  for (const title of ["alpha", "bravo", "charlie"]) {
    const r = await ok(
      call(t.srv, "POST", `${P}/requests`, t.alex, { chat: "#ops", title, text: "A wish." }),
    );
    codes.push(r.code as string);
  }
  await ok(
    call(t.srv, "POST", `${P}/request-groups`, t.alex, {
      groups: codes.map((code) => ({ requests: [code], reason: "Its own part." })),
    }),
  );
  await ok(call(t.srv, "PUT", `${P}/settings/release_after_group_merge`, t.alex, { value: true }));
  const db = getProjectDb(t.srv.state.projects, t.pid);
  const merge = (g: string) =>
    write(db, (c) => {
      c.query(
        `UPDATE request_groups SET state='merging', branch=?2, branch_made_at=?3, merged_at=?3,
                merge_sha=?4 WHERE code=?1`,
      ).run(g, `hmu/group/${g}`, Date.now(), "a".repeat(40));
      const row = c.query<{ id: string }, [string]>("SELECT id FROM request_groups WHERE code=?1");
      finishTx(c, row.get(g)?.id as string, Date.now());
    });
  merge("g1");
  merge("g2");
  const machine = await sessionOf(t.srv, await machineOf(t.srv, t.alex, 71));
  const jobs = async (): Promise<Json[]> =>
    (await ok(call(t.srv, "GET", "/v1/worker/group-release-jobs", machine))).items as Json[];
  const urgent = (who: string, g: string, value: boolean) =>
    call(t.srv, "POST", `${P}/request-groups/${g}/urgent`, who, { urgent: value });
  const now = (who: string) => call(t.srv, "POST", `${P}/release-train/now`, who);
  const status = async (who = t.alex): Promise<Json> =>
    ok(call(t.srv, "GET", `${P}/release-train`, who));
  return { t, db, merge, jobs, urgent, now, status };
}

const outsider = (t: Team) => login(t.srv, "mallory")[0];

test("c1: an admin and the lead agent call the urgent route; a member and a non-member are refused", async () => {
  const s = await stand();
  const lead = await coordinator(s.t, "lead", 27);
  for (const who of [s.t.bob, outsider(s.t)]) {
    const r = await s.urgent(who, "g1", true);
    expect(r.status).toBeGreaterThanOrEqual(403);
    expect(r.status).toBeLessThanOrEqual(404);
  }
  expect((await s.status()).waiting).toMatchObject([{ urgent: false }, { urgent: false }]);
  expect(await ok(s.urgent(s.t.alex, "g1", true))).toMatchObject({ code: "g1", urgent: true });
  expect(await ok(s.urgent(lead, "g1", false))).toMatchObject({ code: "g1", urgent: false });
  expect(await ok(s.urgent(lead, "g2", true))).toMatchObject({ code: "g2", urgent: true });
});

test("c1: an admin and the lead agent call release-now; a member and a non-member are refused", async () => {
  const s = await stand();
  for (const who of [s.t.bob, outsider(s.t)]) {
    const r = await s.now(who);
    expect(r.status).toBeGreaterThanOrEqual(403);
    expect(r.status).toBeLessThanOrEqual(404);
  }
  expect((await s.status()).train).toBeNull();
  const lead = await coordinator(s.t, "lead", 27);
  expect(await ok(s.now(lead))).toMatchObject({ code: "t1", state: "releasing", reason: "asked" });
  const other = await stand();
  expect(await ok(other.now(other.t.alex))).toMatchObject({ code: "t1", state: "releasing" });
});

test("c2: an urgent group makes the next listing return the train with the other waiting groups", async () => {
  const s = await stand();
  expect(await s.jobs()).toEqual([]);
  await ok(s.urgent(s.t.alex, "g2", true));
  const [job, ...more] = await s.jobs();
  expect(more).toEqual([]);
  expect(job).toMatchObject({
    kind: "train",
    code: "t1",
    groups: [{ code: "g1" }, { code: "g2" }],
  });
});

test("c2: clearing urgent before the release makes the train not due by that rule", async () => {
  const s = await stand();
  await ok(s.urgent(s.t.alex, "g1", true));
  expect((await s.status()).due).toMatchObject({ reason: "urgent", label: "urgent", now: true });
  await ok(s.urgent(s.t.alex, "g1", false));
  expect(await s.jobs()).toEqual([]);
  const due = (await s.status()).due as Json;
  expect(due.reason).toBe("hours");
  expect(due.now).toBe(false);
  expect(read(s.db, (c) => c.query("SELECT count(*) AS n FROM release_trains").get())).toEqual({
    n: 0,
  });
});

test("c2: urgent set on a group that merges later makes the train due at once", async () => {
  const s = await stand();
  await ok(s.urgent(s.t.alex, "g3", true));
  expect(await s.jobs()).toEqual([]);
  s.merge("g3");
  const [job] = await s.jobs();
  expect(job).toMatchObject({
    kind: "train",
    groups: [{ code: "g1" }, { code: "g2" }, { code: "g3" }],
  });
});

test("an urgent mark on a group already in a train or not found is refused", async () => {
  const s = await stand();
  await ok(s.now(s.t.alex));
  expect((await s.urgent(s.t.alex, "g1", true)).status).toBe(422);
  expect((await s.urgent(s.t.alex, "g9", true)).status).toBe(422);
});

test("c3: release-now with nothing waiting, or while a train is open, is refused and changes nothing", async () => {
  const s = await stand();
  write(s.db, (c) => c.run("UPDATE request_groups SET for_train=0"));
  expect((await s.now(s.t.alex)).status).toBe(422);
  expect(read(s.db, (c) => c.query("SELECT count(*) AS n FROM release_trains").get())).toEqual({
    n: 0,
  });
  write(s.db, (c) => c.run("UPDATE request_groups SET for_train=1"));
  await ok(s.now(s.t.alex));
  const before = await s.status();
  expect((await s.now(s.t.alex)).status).toBe(422);
  expect(await s.status()).toEqual(before);
});

test("c4: the status shows the waiting groups, the due time and reason, and the open train", async () => {
  const s = await stand();
  const first = await s.status(s.t.bob);
  expect(first).toMatchObject({
    enabled: true,
    waiting: [
      { code: "g1", urgent: false },
      { code: "g2", urgent: false },
    ],
    due: { reason: "hours", now: false },
    rules: { hours: 6, groups: 4 },
    train: null,
    legacy: [],
  });
  expect((first.due as Json).label).toMatch(/^in \d+h$/);
  await ok(s.now(s.t.alex));
  const open = await s.status();
  expect(open.waiting).toEqual([]);
  expect(open.due).toBeNull();
  expect(open.train).toMatchObject({
    code: "t1",
    state: "releasing",
    label: "requested",
    steps: [],
    groups: [{ code: "g1" }, { code: "g2" }],
  });
});
