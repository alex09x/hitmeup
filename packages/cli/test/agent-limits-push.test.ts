/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The worker's push of its agents' limits report against a fake server: an
// unchanged report is not sent twice, tries are a minute apart, and a failed
// push neither throws nor stops the quota read of the pass.

import { afterAll, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@hitmeup/client";
import { AGENT_LIMITS_PATH } from "@hitmeup/proto";
import {
  type LimitsPush,
  limitsPass,
  PUSH_EVERY_MS,
  pushLimits,
} from "../src/agent-limits-push.ts";
import { save, stored } from "../src/route-quota.ts";
import { Lanes } from "../src/worker-lane-set.ts";
import { catalogAgent, machineOf, program, tmp } from "./runner-limits-support.ts";

const puts: { url: string; body: { agents: Record<string, unknown> } }[] = [];
let failing = false;
const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    const u = new URL(req.url);
    if (failing)
      return Response.json({ error: { code: "internal", message: "down" } }, { status: 500 });
    if (req.method === "PUT") puts.push({ url: u.pathname, body: await req.json() });
    return Response.json({ ok: true });
  },
});
afterAll(() => server.stop(true));
const client = new Client(`http://127.0.0.1:${server.port}`).withToken("t");

const NOW = Date.now();
const RESET = Math.floor(NOW / 1000) + 3 * 86400;
const nothing = () => undefined;

/** A `claude` that counts its starts in `count` and reports `used` of the week. */
function claude(count: string, used: number): string {
  const line = JSON.stringify({
    type: "rate_limit_event",
    rate_limit_info: { unifiedWindows: { seven_day: { utilization: used, resetsAt: RESET } } },
  });
  return program("claude", `cat >/dev/null\necho x >> '${count}'\necho '${line}'`);
}

function machine(used: number) {
  const count = join(tmp(), "count");
  return { ...machineOf(catalogAgent("claude", "anthropic", [claude(count, used)])), count };
}

const week = (config: string, left: number, at = NOW) =>
  save(config, "claude", { weekly_left: left, resets_at: RESET, at });

test("c6: an unchanged report is not pushed twice; a change is, a minute after the last try", async () => {
  failing = false;
  puts.length = 0;
  const m = machine(0);
  week(m.config, 0.5);
  const state: LimitsPush = {};
  expect(await pushLimits(client, m.config, m.c, state, NOW)).toBe("sent");
  expect(puts.length).toBe(1);
  expect(puts[0]?.url).toBe(AGENT_LIMITS_PATH);
  expect(Object.keys(puts[0]?.body.agents ?? {})).toEqual(["claude"]);
  expect(await pushLimits(client, m.config, m.c, state, NOW + 2 * PUSH_EVERY_MS)).toBe("unchanged");
  expect(puts.length).toBe(1);
  // A new week changes the report: sent, but not within a minute of the last try.
  week(m.config, 0.1, NOW + 1);
  expect(await pushLimits(client, m.config, m.c, state, NOW + 1000)).toBe("wait");
  expect(puts.length).toBe(1);
  expect(await pushLimits(client, m.config, m.c, state, NOW + PUSH_EVERY_MS)).toBe("sent");
  expect(puts.length).toBe(2);
  // The new week is under the floor: the change of `held` is what was pushed.
  expect(puts[1]?.body.agents.claude).toMatchObject({ held: { reason: "floor" } });
});

test("the pass pushes the week its quota read saved, not the one before it", async () => {
  failing = false;
  puts.length = 0;
  const m = machine(0);
  // Held under the floor before the read; the read finds the week whole again.
  week(m.config, 0.04);
  const lanes = new Lanes();
  limitsPass(client, m.config, nothing, m.c, m.p, lanes, NOW + 1000, () => {}, []);
  await lanes.settleAll();
  expect(readFileSync(m.count, "utf8").trim()).toBe("x");
  expect(puts.length).toBe(1);
  const sent = puts[0]?.body.agents.claude as { subscription?: { weekly_left: number } };
  expect(sent.subscription?.weekly_left).toBe(100);
  expect(sent).not.toHaveProperty("held");
});

test("c6: a failing push neither throws nor stops the quota read, and is tried again later", async () => {
  failing = true;
  puts.length = 0;
  const m = machine(0);
  week(m.config, 0.04);
  const lanes = new Lanes();
  const logged: string[] = [];
  limitsPass(client, m.config, nothing, m.c, m.p, lanes, NOW + 1000, (l) => logged.push(l), []);
  await lanes.settleAll();
  // The Claude week was read (the held week of 4 % is now 100 %), the push failed and was logged.
  expect(existsSync(m.count) && readFileSync(m.count, "utf8").trim()).toBe("x");
  expect(stored(m.config, "claude", Date.now())?.weekly_left).toBe(1);
  expect(lanes.failures).toEqual([]);
  expect(logged.filter((l) => l.includes("limits report was not sent")).length).toBe(1);
  expect(lanes.limitsPush.sent).toBeUndefined();
  // Later, with the server back, the same report goes.
  failing = false;
  const later = (lanes.limitsPush.triedAt ?? 0) + PUSH_EVERY_MS;
  expect(await pushLimits(client, m.config, m.c, lanes.limitsPush, later)).toBe("sent");
  expect(puts.length).toBe(1);
});

test("the pass's push takes the time after the quota reads, not the pass's own time", async () => {
  failing = false;
  puts.length = 0;
  const m = machine(0);
  week(m.config, 0.04);
  const lanes = new Lanes();
  // The pass started a while ago; the reads save their week when they end.
  const passAt = Date.now() - 30_000;
  const before = Date.now();
  limitsPass(client, m.config, nothing, m.c, m.p, lanes, passAt, () => {}, []);
  await lanes.settleAll();
  expect(puts.length).toBe(1);
  // The try and the report are dated after the reads, so a try within a minute of it waits.
  const tried = lanes.limitsPush.triedAt ?? 0;
  expect(tried).toBeGreaterThanOrEqual(before);
  const at = (puts[0]?.body as unknown as { at: number }).at;
  expect(at).toBeGreaterThanOrEqual(Math.floor(before / 1000));
  week(m.config, 0.1, Date.now());
  const soon = tried + PUSH_EVERY_MS - 1;
  expect(await pushLimits(client, m.config, m.c, lanes.limitsPush, soon)).toBe("wait");
  // A clock given to the pass is the one its push uses.
  const fixed = new Lanes();
  const later = Date.now() + 5000;
  limitsPass(
    client,
    m.config,
    nothing,
    m.c,
    m.p,
    fixed,
    passAt,
    () => {},
    [],
    () => later,
  );
  await fixed.settleAll();
  expect(fixed.limitsPush.triedAt).toBe(later);
});
