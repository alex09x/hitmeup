/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A role its machine reports as unavailable stops the work of the project: the
// board carries a blocker naming the role and the reason, and it is gone once
// the report no longer lists the role.

import { expect, test } from "bun:test";
import { reportToWire } from "@hitmeup/proto";
import { worker } from "@hitmeup/store/src/server/workers.ts";
import { getAuth, testServer } from "./support.ts";
import { call, type Json, login, ok } from "./team.ts";
import { project, setup, teamMachine } from "./worker.ts";

const TEAM = "/v1/projects/alpha/worker-team";
const board = async (s: ReturnType<typeof testServer>, who: string, p: string) =>
  (await ok(getAuth(s, `/v1/projects/${p}/board`, who))).blockers as Json[];

test("the board names a role the machine reports unavailable, and drops it with the report entry", async () => {
  const s = testServer();
  const [owner] = login(s, "owner");
  const alpha = await project(s, owner, "alpha");
  const beta = await project(s, owner, "beta");
  const [id, token] = await teamMachine(s, owner, 71);
  await ok(call(s, "PUT", TEAM, owner, setup(id)));
  const put = (body: Json) => call(s, "PUT", "/v1/worker/report", token, body);
  const why = "waiting for unfinished work under the old template";
  const base = teamReport(s, id);
  expect(await board(s, owner, "alpha")).toEqual([]);
  const unavailable = [{ project_id: alpha, repo: "main", role: "build", why }];
  expect((await put({ ...base, unavailable })).status).toBe(204);
  const text = `Work is stopped: the build role is unavailable: ${why}`;
  expect(await board(s, owner, "alpha")).toEqual([
    { kind: "role_unavailable", role: "build", repo: "main", why, text },
  ]);
  // A project the machine does not serve shows nothing.
  expect(await board(s, owner, "beta")).toEqual([]);
  // An entry with the same repository name but another project is not this project's.
  const other = [{ project_id: beta, repo: "main", role: "build", why }];
  expect((await put({ ...base, unavailable: other })).status).toBe(204);
  expect(await board(s, owner, "alpha")).toEqual([]);
  // The role installs again: the report no longer lists it.
  expect((await put(base)).status).toBe(204);
  expect(await board(s, owner, "alpha")).toEqual([]);
});

function teamReport(s: ReturnType<typeof testServer>, id: string) {
  const r = worker(s.db, id)?.report;
  if (r == null) throw new Error("no report");
  return reportToWire(r) as Json;
}
