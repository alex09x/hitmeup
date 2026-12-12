/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The limits report of a machine's agents: the machine PUTs it, the agent
// list of the owner and of a project member returns it as `limits`.

import { expect, test } from "bun:test";
import { AGENT_LIMITS_PATH } from "@hitmeup/proto";
import { accountById } from "@hitmeup/store/src/server/accounts.ts";
import { named } from "./catalog.ts";
import { expectError, getAuth, type TestServer, testServer } from "./support.ts";
import { call, type Json, login, ok } from "./team.ts";
import { project, setup, teamMachine } from "./worker.ts";

const get = (s: TestServer, token: string, path: string) => ok(getAuth(s, path, token));
const TEAM = "/v1/projects/alpha/worker-team";
const entry = (left: number): Json => ({
  subscription: {
    weekly_left: left,
    resets_at: 1_800_000_000,
    pace_per_hour: 1.5,
    forecast_left: -12.5,
    forecast_kind: "runs_out_early",
    forecast_hours: 20,
    floor: 10,
  },
  runs_24h: { total: 3, by_role: { build: 2, fix: 1, review: 0 }, by_project: { alpha: 3 } },
  held: { reason: "pace", text: "Spending too fast for the week." },
});
const report = (agents: Record<string, Json>): Json => ({ at: 1_790_000_000, agents });

async function fixture() {
  const s = testServer();
  const [owner] = login(s, "owner");
  const [mem, memberId] = login(s, "member");
  const a = accountById(s.db, memberId);
  if (a === null) throw new Error("account");
  s.addProjectMember(await project(s, owner, "alpha"), a, "member");
  const [id, machine] = await teamMachine(s, owner, 45);
  await ok(call(s, "PUT", TEAM, owner, setup(id)));
  const path = `/v1/me/workers/${id}/agents`;
  let rev = 0;
  for (const name of ["codex", "claude"]) {
    const made = await ok(
      call(s, "POST", path, owner, {
        if_rev: rev,
        name,
        command: { program: `/opt/acp/${name}-acp` },
        family: "openai",
        description: "Builds code.",
        enabled: true,
      }),
    );
    rev = Number(made.rev);
  }
  return { s, owner, mem, id, path, machine };
}

test("a valid report is stored and the agent list returns it as limits", async () => {
  const { s, owner, mem, id, machine } = await fixture();
  const list = `/v1/me/agent-machines/${id}/agents`;
  expect(named(await get(s, owner, list), "codex").limits).toBeUndefined();
  const put = await call(s, "PUT", AGENT_LIMITS_PATH, machine, report({ codex: entry(40) }));
  expect(put.status).toBe(200);
  const own = await get(s, owner, list);
  expect(named(own, "codex").limits).toEqual(entry(40));
  expect(named(own, "claude").limits).toBeUndefined();
  // A project member reads it under the key their page knows the machine by.
  const key = String(
    (((await get(s, mem, "/v1/me/agent-machines")).items as Json[])[0] as Json).id,
  );
  const seen = await get(s, mem, `/v1/me/agent-machines/${key}/agents`);
  expect(named(seen, "codex").limits).toEqual(entry(40));
  // The same route under the worker's agents, and the latest report replaces the earlier one.
  const again = report({ claude: entry(25) });
  expect((await call(s, "PUT", "/v1/worker/agents/limits", machine, again)).status).toBe(200);
  const next = await get(s, owner, list);
  expect(named(next, "claude").limits).toEqual(entry(25));
  expect(named(next, "codex").limits).toBeUndefined();
});

test("a bad report, an unknown agent and a call without a machine are refused", async () => {
  const { s, owner, machine, id } = await fixture();
  const list = `/v1/me/agent-machines/${id}/agents`;
  await ok(call(s, "PUT", AGENT_LIMITS_PATH, machine, report({ codex: entry(40) })));
  // Invalid: a percent out of range.
  const bad = entry(140);
  await expectError(
    await call(s, "PUT", AGENT_LIMITS_PATH, machine, report({ codex: bad })),
    400,
    "request.invalid",
  );
  // Too large.
  const big = JSON.stringify({ at: 1, agents: {}, pad: "x".repeat(600 * 1024) });
  expect((await call(s, "PUT", AGENT_LIMITS_PATH, machine, JSON.parse(big))).status).toBe(413);
  // An agent outside the catalog refuses the whole report; nothing of it is kept.
  await expectError(
    await call(
      s,
      "PUT",
      AGENT_LIMITS_PATH,
      machine,
      report({ claude: entry(10), nobody: entry(5) }),
    ),
    404,
    "address.not_found",
  );
  const kept = await get(s, owner, list);
  expect(named(kept, "codex").limits).toEqual(entry(40));
  expect(named(kept, "claude").limits).toBeUndefined();
  // Not a machine: the owner's token, or none.
  await expectError(
    await call(s, "PUT", AGENT_LIMITS_PATH, owner, report({ codex: entry(1) })),
    401,
    "auth.invalid",
  );
  await expectError(
    await s.send(AGENT_LIMITS_PATH, {
      method: "PUT",
      headers: { "hmu-version": "1", "content-type": "application/json" },
      body: "{}",
    }),
    401,
    "auth.required",
  );
  expect(named(await get(s, owner, list), "codex").limits).toEqual(entry(40));
});

test("deleting an agent through the route removes its report", async () => {
  const { s, owner, machine, id, path } = await fixture();
  await ok(
    call(s, "PUT", AGENT_LIMITS_PATH, machine, report({ codex: entry(40), claude: entry(30) })),
  );
  const cat = await get(s, owner, `/v1/me/agent-machines/${id}/agents`);
  await ok(call(s, "DELETE", `${path}/codex?if_rev=${cat.rev}`, owner));
  const after = await get(s, owner, `/v1/me/agent-machines/${id}/agents`);
  expect((after.agents as Json[]).map((a) => a.name)).toEqual(["claude"]);
  expect(named(after, "claude").limits).toEqual(entry(30));
});
