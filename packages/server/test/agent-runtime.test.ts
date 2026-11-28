/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// How an agent runs (`PUT …/agents/{a}/runtime`, hitmeup-server
// tests/agent_runtime.rs): only its own session reports, only known bounded
// fields are kept (a program's name, never its arguments), one report per
// session; whether it runs now is the server's word (a live session, heard
// from in time); its owner sees whole reports, another member the mode and
// state.

import { expect, test } from "bun:test";
import { agent, token } from "./agent.ts";
import { expectError } from "./support.ts";
import { call, type Json, ok, type Team, team } from "./team.ts";

const PATH = "/v1/projects/shop/agents/builder/runtime";

const report = (state: string, machine: string): Json => ({
  mode: "hosted",
  state,
  machine,
  program: "claude",
  timeout_s: 600,
  runs_per_hour: 10,
  runs_last_hour: 3,
  heartbeat_s: 60,
  message_id: "01M7VBWSCFW8X2MZ32AY9RSJRN",
  wake_from: "anyone",
  last_run: { secs: 16, ok: true, note: "answered" },
  command: ["claude", "--api-key", "sk-SECRET"],
  token: "never kept",
});

const view = async (t: Team, who: string) =>
  (await ok(call(t.srv, "GET", "/v1/projects/shop/agents/builder", who))).runtime as Json | null;
const put = (t: Team, tok: string, body: unknown) => call(t.srv, "PUT", PATH, tok, body);
const runners = (v: Json | null) => (v?.runners ?? []) as Json[];

test("an agent says how it runs and its owner sees it", async () => {
  const t = await team();
  const tok = await token(t.srv, await agent(t, t.alex, "builder", 1));
  expect((await view(t, t.alex)) ?? null).toBeNull();
  await ok(put(t, tok, report("running", "studio")));
  const mine = await view(t, t.alex);
  expect([mine?.present, mine?.state]).toEqual([true, "running"]);
  const r = runners(mine)[0] as Json;
  expect([r.machine, r.program, (r.last_run as Json).secs]).toEqual(["studio", "claude", 16]);
  const all = JSON.stringify(mine);
  expect(all).not.toContain("SECRET");
  expect(all).not.toContain("never kept");
  // Another member: whether and how it runs, not where or with what.
  const theirs = await view(t, t.bob);
  expect([theirs?.present, theirs?.state]).toEqual([true, "running"]);
  const tr = runners(theirs)[0] as Json;
  expect(["machine" in tr, "program" in tr]).toEqual([false, false]);
});

test("two runners never overwrite each other", async () => {
  const t = await team();
  const d = await agent(t, t.alex, "builder", 1);
  const [a, b] = [await token(t.srv, d), await token(t.srv, d)];
  await ok(put(t, a, report("running", "studio")));
  await ok(put(t, b, report("idle", "ram7")));
  let v = await view(t, t.alex);
  expect([v?.state, runners(v).length]).toEqual(["running", 2]);
  // A stops: B alone, idle.
  await ok(put(t, a, report("stopped", "studio")));
  v = await view(t, t.alex);
  expect([v?.state, runners(v).length]).toEqual(["idle", 1]);
});

test("a paused agent or a revoked device is not running now", async () => {
  const t = await team();
  const d = await agent(t, t.alex, "builder", 1);
  let tok = await token(t.srv, d);
  await ok(put(t, tok, report("idle", "studio")));
  await ok(call(t.srv, "POST", "/v1/projects/shop/agents/builder/pause", t.alex));
  const v = await view(t, t.alex);
  // The last report is still said.
  expect([v?.present, (v?.last as Json).state]).toEqual([false, "idle"]);
  await ok(call(t.srv, "POST", "/v1/projects/shop/agents/builder/resume", t.alex));
  tok = await token(t.srv, d);
  await ok(put(t, tok, report("idle", "studio")));
  expect((await view(t, t.alex))?.present).toBe(true);
  const r = await call(
    t.srv,
    "DELETE",
    `/v1/projects/shop/agents/builder/devices/${d.device_id}`,
    t.alex,
  );
  expect(r.ok).toBe(true);
  expect((await view(t, t.alex))?.present).toBe(false);
  // Its session can say nothing more.
  expect((await put(t, tok, report("idle", "studio"))).ok).toBe(false);
});

test("only its own session says it, and only in bounds", async () => {
  const t = await team();
  const tok = await token(t.srv, await agent(t, t.alex, "builder", 1));
  const theirs = await token(t.srv, await agent(t, t.alex, "helper", 2));
  for (const who of [t.alex, theirs]) {
    await expectError(await put(t, who, report("idle", "studio")), 403, "scope.forbidden");
  }
  await expectError(await put(t, tok, { mode: "hosted" }), 400, "request.invalid");
  await expectError(
    await put(t, tok, { mode: "hosted", state: "exploding" }),
    400,
    "request.invalid",
  );
  // Long fields are cut; a heartbeat is bounded by the server.
  await ok(
    put(t, tok, { ...report("idle", "studio"), cwd: "x".repeat(1000), heartbeat_s: 10_000_000 }),
  );
  const r = runners(await view(t, t.alex))[0] as Json;
  expect([[...String(r.cwd)].length, r.heartbeat_s]).toEqual([300, 300]);
});

test("a member sees exactly mode, state and wake, and bad parts are not kept", async () => {
  const t = await team();
  const tok = await token(t.srv, await agent(t, t.alex, "builder", 1));
  await ok(put(t, tok, { ...report("idle", "studio"), wake_from: [], last_run: {} }));
  const mine = runners(await view(t, t.alex))[0] as Json;
  // An empty list is nobody; no empty last run.
  expect([mine.wake_from, "last_run" in mine]).toEqual(["nobody", false]);
  await ok(put(t, tok, report("idle", "studio")));
  const v = await view(t, t.bob);
  const seat = (runners(v)[0] as Json).seat_key;
  expect(typeof seat === "string" && seat !== "").toBe(true);
  // The last report says no more than a runner does, for the same seat.
  for (const said of [runners(v)[0] as Json, v?.last as Json]) {
    expect(Object.keys(said).sort()).toEqual([
      "mode",
      "reported_at",
      "seat_key",
      "state",
      "wake_from",
    ]);
    expect(said.seat_key).toBe(seat);
  }
});

test("a long wake list is marked partial", async () => {
  const t = await team();
  const tok = await token(t.srv, await agent(t, t.alex, "builder", 1));
  const names = Array.from({ length: 40 }, (_, i) => `n${i}`);
  await ok(put(t, tok, { ...report("idle", "studio"), wake_from: names }));
  const mine = runners(await view(t, t.alex))[0] as Json;
  expect([(mine.wake_from as string[]).length, mine.wake_from_partial]).toEqual([32, true]);
});

test("a late older report never replaces a newer one, and stopped is final", async () => {
  const t = await team();
  const tok = await token(t.srv, await agent(t, t.alex, "builder", 1));
  const numbered = (state: string, seq: number) => ({ ...report(state, "studio"), seq });
  await ok(put(t, tok, numbered("running", 2)));
  // Older than the one kept.
  expect((await ok(put(t, tok, numbered("idle", 1)))).kept).toBe(false);
  expect((await view(t, t.alex))?.state).toBe("running");
  await ok(put(t, tok, numbered("stopped", 3)));
  // Stopped is final for its session.
  expect((await ok(put(t, tok, numbered("running", 4)))).kept).toBe(false);
  expect((await view(t, t.alex))?.present).toBe(false);
});

test("a long run with heartbeats stays working", async () => {
  const t = await team();
  const d = await agent(t, t.alex, "builder", 1);
  let tok = await token(t.srv, d);
  for (let minute = 0; minute <= 120; minute++) {
    const r = {
      ...report("running", "studio"),
      timeout_s: 86_400,
      seq: minute + 1,
      run_s: minute * 60,
    };
    const res = await put(t, tok, r);
    if (res.status === 401) {
      // The session token expired on the test clock: a new one, as a host renews it.
      tok = await token(t.srv, d);
      await ok(put(t, tok, r));
    } else {
      await ok(Promise.resolve(res));
    }
    t.srv.clock.advance(60_000);
  }
  const v = await view(t, t.alex);
  expect([v?.present, v?.state, (runners(v)[0] as Json).run_s]).toEqual([true, "running", 7200]);
});
