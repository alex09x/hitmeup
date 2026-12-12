/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Real worker passes (one Lanes object over several `runWorker(once)` calls) where a
// paused project keeps its builder's ready hint (the test answers the worker's directory
// request itself) and every claim of it is refused with the paused why. Its role takes one
// place and then waits for its ready position to change or 60 s; the other project's
// builder gets a line in the same pass. New lines go round-robin over all the ready roles,
// and unsettled (recovery) lanes start first and are not limited by the places.

import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PROJECT_PAUSED_WHY } from "@hitmeup/store/src/project/pause.ts";
import type { Env } from "../src/index.ts";
import { DRY_MS } from "../src/worker-dry.ts";
import { Lanes } from "../src/worker-lane-set.ts";
import { runWorker } from "../src/worker-schedule.ts";
import { Harness } from "./harness.ts";
import { ok } from "./hosting.ts";
import { agent, git } from "./runner-support.ts";
import { read, setup, show, step, team, total, web } from "./worker-team-support.ts";

setDefaultTimeout(480_000);

type Json = Record<string, unknown>;

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** The project's id, as the machine's installed roles carry it. */
function idOf(h: Harness, name: string): string {
  const all = JSON.parse(read(h, "worker/installed.json").toString()) as {
    grant: { project: string; project_id: string };
  }[];
  const g = all.find((s) => s.grant.project === name);
  if (g === undefined) throw new Error(`no installed role of ${name}`);
  return g.grant.project_id;
}

/** A Request of `project` planned and accepted: its Tickets are ready for a builder. */
async function building(h: Harness, project: string, code: string): Promise<void> {
  await ok(h, ["-p", project, "request", "new", "#dev", "Deliver files", "--code", code]);
  let draft: Json = {};
  for (let i = 0; i < 30; i++) {
    await step(h);
    draft = await show(h, project, "request", code);
    if ((draft.shape as Json | undefined)?.status === "draft") break;
  }
  expect((draft.shape as Json).status).toBe("draft");
  await ok(h, ["-p", project, "request", "move", code, "building", "--if-rev", String(draft.rev)]);
}

/** The claims the worker posts (by project id and whether it only replays), and the directory's hints. */
function watch(forced?: { project: string; role: string }) {
  const claims: { project: string; replay: boolean }[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new Request(input).url;
    const claim = /\/v1\/projects\/([^/]+)\/runs\/claim(\?replay_only=true)?$/.exec(url);
    if (init?.method === "POST" && claim !== null)
      claims.push({ project: String(claim[1]), replay: claim[2] !== undefined });
    const r = await realFetch(input, init);
    if (forced === undefined || !/\/v1\/worker\/grants$/.test(url)) return r;
    // The directory request answered by the test: the paused project's builder stays ready.
    const body = (await r.json()) as { items: Json[] };
    for (const item of body.items)
      if (item.project === forced.project)
        for (const role of item.roles as Json[]) if (role.role === forced.role) role.ready = true;
    return new Response(JSON.stringify(body), {
      status: r.status,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  return claims;
}

function worker(h: Harness) {
  const said: string[] = [];
  const env: Env = {
    ...h.env(h.vars),
    out: (s) => said.push(s),
    err: (s) => said.push(s),
    sleep: (ms) => Bun.sleep(Math.min(ms, 50)),
  };
  const lanes = new Lanes();
  const once = () => runWorker(env, true, false, undefined, lanes);
  return { said, once };
}

test("the paused text is the one the store says", () => {
  expect(PROJECT_PAUSED_WHY).toBe("The project is paused. New work waits until it is resumed.");
});

test("a paused project with a ready hint takes one place and then none; the other project's builder starts", async () => {
  const h = await Harness.start();
  const origin = await setup(h);
  await team(h, "shop", origin, true);
  const second = join(h.dir, "second.git");
  git(h.dir, ["clone", "--quiet", "--bare", "--", join(h.dir, "seed"), second]);
  await web(h, "POST", "/v1/projects", { name: "second" });
  await team(h, "second", second, false);
  // The second project has a Ready Ticket; the first is then paused.
  await building(h, "second", "site");
  await total(h, 2);
  await web(h, "POST", "/v1/projects/shop/pause");
  const shop = idOf(h, "shop");
  const other = idOf(h, "second");
  const claims = watch({ project: "shop", role: "build" });
  const of = (p: string, replay = false) =>
    claims.filter((c) => c.project === p && c.replay === replay).length;
  const { said, once } = worker(h);
  const taken = () => said.filter((l) => l.includes(PROJECT_PAUSED_WHY));

  // One pass, two places: one line for the paused project's builder, one for the other's.
  await once();
  expect(of(shop)).toBe(1);
  expect(of(other)).toBeGreaterThanOrEqual(1);

  // Later passes: the hint holds, so the paused role starts nothing, however many passes;
  // the paused reason is said once, as the one the claim answered.
  for (let i = 0; i < 5; i++) await once();
  expect(of(shop)).toBe(1);
  expect(taken()).toEqual([`nothing taken: ${PROJECT_PAUSED_WHY}\n`]);

  // 60 s on the worker clock: new lines look again (alone now, the role fills the places),
  // are refused again, and the role is held again.
  h.clock.advance(DRY_MS);
  await once();
  const looked = of(shop);
  expect(looked).toBeGreaterThan(1);
  for (let i = 0; i < 3; i++) await once();
  expect(of(shop)).toBe(looked);
  expect(taken()).toHaveLength(1);
});

test("a ready chat role and a builder share fewer places than the builder could fill", async () => {
  const h = await Harness.start();
  const origin = await setup(h);
  agent(
    h.dir,
    "shape",
    `
t() { printf '{"title":"Deliver %s","criteria":["delivered.txt contains worker acceptance"],"profile":"web"}' "$1"; }
printf '{"kind":"draft","spec":"Deliver three times.","assumptions":[],"tickets":[%s,%s,%s]}' "$(t one)" "$(t two)" "$(t three)" > "$HMU_SHAPE_RESULT"`,
  );
  await total(h, 2);
  await team(h, "shop", origin, true);
  await building(h, "shop", "site");
  const sent = await web(h, "POST", "/v1/projects/shop/messages", {
    chat: "#dev",
    body: "@host Please reply.",
  });
  const shop = idOf(h, "shop");
  const claims = watch();
  const { once } = worker(h);
  // Two places: the builder takes one, the chat host the other, in the first pass.
  await once();
  expect(claims.filter((c) => c.project === shop && !c.replay).length).toBeGreaterThanOrEqual(1);
  const page = await web(h, "GET", `/v1/projects/shop/threads/${(sent.message as Json).id}`);
  const host = (await web(h, "GET", "/v1/projects/shop/worker-team")).roles as Json[];
  const chat = host.find((r) => r.role === "chat") as Json;
  expect(
    (page.items as Json[]).some(
      (m) =>
        (m.from as Json).id === chat.agent_id &&
        String(m.body ?? "").includes("local fixture reply"),
    ),
  ).toBe(true);
});

test("a recovery lane starts first and is not limited by the places", async () => {
  const h = await Harness.start();
  const origin = await setup(h);
  await team(h, "shop", origin, true);
  await building(h, "shop", "site");
  await total(h, 1);
  // The reviewer has unsettled work: a claim made before its answer was kept.
  const installed = JSON.parse(read(h, "worker/installed.json").toString()) as {
    role: { role: string; agent_id: string; device_id: string };
  }[];
  const review = installed.find((s) => s.role.role === "review")?.role;
  if (review === undefined) throw new Error("no reviewer role");
  const dir = join(h.configDir(), "worker-state/shop/review", review.agent_id, review.device_id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "claim.json"), JSON.stringify({ key: "before-post" }));
  const shop = idOf(h, "shop");
  const claims = watch();
  const { once } = worker(h);
  // One place, taken by the recovery lane: the builder's new line has none left.
  await once();
  expect(claims.filter((c) => c.project === shop && c.replay).length).toBeGreaterThanOrEqual(1);
  expect(claims.filter((c) => c.project === shop && !c.replay)).toEqual([]);
});
