/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The Queue device of a worker team follows the repository binding: a Ticket
// built and accepted with the new url is admitted, with or without a url
// change, and a device left with the old url is repaired by one more save.

import { expect, test } from "bun:test";
import { write } from "@hitmeup/store/src/conn.ts";
import { principal, principalByName } from "@hitmeup/store/src/project/principals.ts";
import {
  provisionWorkerTeam,
  WORKER_ROLES,
  type WorkerRecipe,
} from "@hitmeup/store/src/project/worker-team.ts";
import { serverId } from "@hitmeup/store/src/server/index.ts";
import { enrollWorker } from "@hitmeup/store/src/server/workers.ts";
import { getProjectDb } from "../src/projects.ts";
import { now as stNow } from "../src/state.ts";
import { type Device, key, publicKey, session } from "./agent.ts";
import { building, get, go, seat, send, site, ticket } from "./board.ts";
import { claim, end } from "./runs.ts";
import { type Json, ok, type Team, team } from "./team.ts";

const OLD = "/srv/git/web.git";
const NEW = "/srv/git/moved.git";
const AUTHOR = { name: "Test Owner", email: "owner@example.org" };

const db = (t: Team) => getProjectDb(t.srv.state.projects, t.pid);
const keyBytes = (seed: number) => new Uint8Array(Buffer.from(publicKey(key(seed)), "base64url"));
const recipes = (): WorkerRecipe[] =>
  WORKER_ROLES.map((role) => ({
    role,
    label: role,
    family: "gpt",
    adopt: null,
    override_role: false,
  }));

interface Fixture {
  t: Team;
  builder: string;
  queueDevice: string;
}

/** A worker team on repository `web` at url OLD, the builder and Queue agents seated in #ops and live. */
async function fixture(): Promise<Fixture> {
  const t = await team();
  const owner = principalByName(db(t), "alex");
  if (owner === null || owner.account_id === null) throw new Error("alex");
  const w = enrollWorker(t.srv.db, owner.account_id, "mac", keyBytes(79), stNow(t.srv.state));
  const made = provisionWorkerTeam(
    db(t),
    {
      owner_account: owner.account_id,
      actor: owner.id,
      worker_id: w.id,
      public_key: keyBytes(79),
      group_name: null,
      repo: "web",
      repo_url: OLD,
      author: AUTHOR,
      base: "main",
      profile: "web",
      profile_rev: null,
      checks: '[["true"]]',
      timeout_s: 600,
      rebind_template: false,
      recipes: recipes(),
    },
    stNow(t.srv.state),
  );
  const live = async (role: string): Promise<[string, string]> => {
    const g = made.grants.find((x) => x.role === role);
    if (g === undefined) throw new Error(role);
    await seat(t, principal(db(t), g.agent_id)?.name ?? "");
    const d: Device = {
      key: key(79),
      project_id: t.pid,
      agent_id: g.agent_id,
      device_id: g.device_id,
      server_id: serverId(t.srv.db),
    };
    return [String((await session(t.srv, d)).token), g.device_id];
  };
  const [builder] = await live("builder");
  const [, queueDevice] = await live("queue");
  return { t, builder, queueDevice };
}

const rebind = (t: Team, url: string) =>
  ok(send(t, "PUT", t.alex, "/repos/web", { url, base: "main", author: AUTHOR }));

const state = async (t: Team) => (await get(t, t.alex, "/requests/site/tickets/1")).state as string;

/** Ticket 1 of `site`, built green at `url` and accepted. */
async function accept(f: Fixture, url: string): Promise<void> {
  const { t } = f;
  await site(t);
  await building(t);
  await ticket(t, { title: "Write the page", criteria: ["it opens"], profile: "web" });
  // A Ticket with no blockers is Ready already.
  const p = (await get(t, t.alex, "/profiles/web")) as Json;
  const list = [{ repo: "web", url, base: "main", profile: p.name, rev: p.rev, sha256: p.sha256 }];
  const h = await ok(claim(t, f.builder, "build-1", list));
  await ok(end(t, f.builder, h.run as Json, "end-1", 0));
  await ok(go(t, t.alex, 1, "accepted"));
}

const queueRow = (f: Fixture) =>
  write(db(f.t), (c) =>
    c
      .query("SELECT url,branch,revoked_at FROM work_queue_devices WHERE device_id=?1")
      .get(f.queueDevice),
  );

test("a url change: the Ticket accepted with the new url is admitted", async () => {
  const f = await fixture();
  await rebind(f.t, NEW);
  expect(queueRow(f)).toMatchObject({ url: NEW, branch: "main" });
  await accept(f, NEW);
  expect(await state(f.t)).toBe("queue");
  const n = write(db(f.t), (c) => c.query("SELECT count(*) AS n FROM work_queue").get()) as Json;
  expect(n.n).toBe(1);
});

test("without a url change the Ticket is admitted as before", async () => {
  const f = await fixture();
  await accept(f, OLD);
  expect(await state(f.t)).toBe("queue");
});

test("a device left with the old url is repaired by a save with the current url", async () => {
  const f = await fixture();
  await rebind(f.t, NEW);
  write(db(f.t), (c) => c.run("UPDATE work_queue_devices SET url=?1", [OLD]));
  await accept(f, NEW);
  expect(await state(f.t)).toBe("accepted");
  await rebind(f.t, NEW);
  expect(queueRow(f)).toMatchObject({ url: NEW });
  expect(await state(f.t)).toBe("queue");
});
