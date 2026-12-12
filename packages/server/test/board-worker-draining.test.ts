/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A worker that reports `draining` shows on the board of the project it serves
// as a blocker with the holds of this project; the blocker goes with a newer
// report without `draining` and with a report that is no longer fresh.

import { expect, test } from "bun:test";
import { reportToWire, WorkerReport } from "@hitmeup/proto";
import { worker } from "@hitmeup/store/src/server/workers.ts";
import { subscribe } from "../src/hub.ts";
import { DRAINING_FRESH_MS } from "../src/work/worker-draining.ts";
import { getAuth, testServer } from "./support.ts";
import { call, type Json, login, ok } from "./team.ts";
import { project, setup, teamMachine } from "./worker.ts";

const TEAM = "/v1/projects/alpha/worker-team";
const board = async (s: ReturnType<typeof testServer>, who: string, p: string) =>
  (await ok(getAuth(s, `/v1/projects/${p}/board`, who))).blockers as Json[];

test("the board names the worker that drains and what holds it", async () => {
  const s = testServer();
  const [owner] = login(s, "owner");
  await project(s, owner, "alpha");
  await project(s, owner, "beta");
  const [id, token] = await teamMachine(s, owner, 72);
  await ok(call(s, "PUT", TEAM, owner, setup(id)));
  const put = (body: Json) => call(s, "PUT", "/v1/worker/report", token, body);
  const r = worker(s.db, id)?.report;
  if (r == null) throw new Error("no report");
  const base = reportToWire(r) as Json;
  const name = worker(s.db, id)?.name ?? "";
  expect(await board(s, owner, "alpha")).toEqual([]);

  // Opening boards are told when a report adds `draining`.
  const told: string[] = [];
  const off = subscribe(s.state.hub, (p) => told.push(p));
  const holds = [
    { lane: "group-releases", project: "alpha", id: "g1" },
    { lane: "group-releases", project: "beta", id: "g9" },
    { lane: "grouper", id: "x" },
  ];
  expect((await put({ ...base, draining: { holds } })).status).toBe(204);
  off();
  expect(told.length).toBeGreaterThan(0);

  const text = `The worker ${name} is handing over for a deploy and waits for: group-releases alpha g1, grouper x`;
  expect(await board(s, owner, "alpha")).toEqual([{ kind: "worker_draining", worker: name, text }]);
  // A project the machine does not serve shows nothing.
  expect(await board(s, owner, "beta")).toEqual([]);

  // Old report: stale after the freshness constant.
  s.clock.advance(DRAINING_FRESH_MS + 1);
  expect(await board(s, owner, "alpha")).toEqual([]);

  // A fresh one again, then a newer report without `draining`.
  expect((await put({ ...base, draining: { holds } })).status).toBe(204);
  expect(await board(s, owner, "alpha")).toHaveLength(1);
  expect((await put(base)).status).toBe(204);
  expect(await board(s, owner, "alpha")).toEqual([]);

  // No hold of this project: the blocker says only that the worker drains.
  const other = { holds: [{ lane: "group-releases", project: "beta", id: "g9" }] };
  expect((await put({ ...base, draining: other })).status).toBe(204);
  expect(await board(s, owner, "alpha")).toEqual([
    {
      kind: "worker_draining",
      worker: name,
      text: `The worker ${name} is handing over for a deploy.`,
    },
  ]);

  // Only five holds are named, then the count of the rest.
  const many = Array.from({ length: 8 }, (_, i) => ({ lane: "build", id: `t${i}` }));
  expect((await put({ ...base, draining: { holds: many } })).status).toBe(204);
  const t = (await board(s, owner, "alpha"))[0]?.text as string;
  expect(t.endsWith("build t0, build t1, build t2, build t3, build t4 and 3 more")).toBe(true);
});

test("a report accepts draining holds and refuses what is outside the limits", () => {
  const base = {
    recipes: [],
    templates: [],
    slot: 1,
  };
  const ok1 = (d: unknown) => WorkerReport.safeParse({ ...base, draining: d }).success;
  expect(WorkerReport.safeParse(base).success).toBe(true);
  expect(ok1({ holds: [] })).toBe(true);
  expect(ok1({ holds: [{ lane: "group-releases", project: "p", id: "g" }] })).toBe(true);
  expect(ok1({ holds: [{ lane: "grouper" }] })).toBe(true);
  expect(ok1({ holds: [], extra: 1 })).toBe(false);
  expect(ok1({ holds: [{ lane: "a", more: 1 }] })).toBe(false);
  expect(ok1({ holds: Array.from({ length: 33 }, () => ({ lane: "a" })) })).toBe(false);
  expect(ok1({ holds: Array.from({ length: 32 }, () => ({ lane: "a" })) })).toBe(true);
  expect(ok1({ holds: [{ lane: "a".repeat(81) }] })).toBe(false);
  expect(ok1({ holds: [{ lane: "a", id: "b".repeat(161) }] })).toBe(false);
  expect(ok1({ holds: [{ lane: "a", id: "two\nlines" }] })).toBe(false);
});
