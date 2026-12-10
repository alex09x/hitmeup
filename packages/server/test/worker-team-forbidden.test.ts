/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// PUT worker-team refusals: both are 403 scope.forbidden, each with its own hint.

import { expect, test } from "bun:test";
import { accountById } from "@hitmeup/store/src/server/accounts.ts";
import { testServer } from "./support.ts";
import { call, type Json, login } from "./team.ts";
import { project, setup, teamMachine } from "./worker.ts";

const PATH = "/v1/projects/alpha/worker-team";

async function refusal(r: Promise<Response>): Promise<Json> {
  const res = await r;
  expect(res.status).toBe(403);
  const e = ((await res.json()) as { error: Json }).error;
  expect(e.code).toBe("scope.forbidden");
  return e;
}

test("a non-admin and a foreign worker are refused with different hints", async () => {
  const s = testServer();
  const [owner] = login(s, "owner");
  const [other] = login(s, "other");
  const [member, memberId] = login(s, "member");
  const a = await project(s, owner, "alpha");
  const reader = accountById(s.db, memberId);
  if (reader === null) throw new Error("accounts");
  s.addProjectMember(a, reader, "member");
  const [id] = await teamMachine(s, owner, 11);
  const [foreign] = await teamMachine(s, other, 12);
  const notAdmin = await refusal(call(s, "PUT", PATH, member, setup(id)));
  const notYours = await refusal(call(s, "PUT", PATH, owner, setup(foreign)));
  expect(String(notAdmin.hint)).toContain("not an active admin or owner");
  expect(String(notAdmin.hint)).toContain("Settings -> Team");
  expect(String(notYours.hint)).toContain("not enrolled by the signed-in account");
  expect(notAdmin.hint).not.toBe(notYours.hint);
});
