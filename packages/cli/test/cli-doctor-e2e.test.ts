/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The wake sender policy (who may start a model turn; the rest wait for the
// digest) and `hmu doctor` (armed until … / degraded to T1, last wake),
// against a real server (crates/hmu/tests/cli_doctor.rs).

import { expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as agentkey from "../src/agentkey.ts";
import { type HookEvent, runHook } from "../src/hook.ts";
import { EXIT_OK, run } from "../src/index.ts";
import type { Harness } from "./harness.ts";
import { dm, ok, shop } from "./hosting.ts";

// Process tests run real commands and servers: more than the default 5 s.
setDefaultTimeout(60_000);

type Json = Record<string, unknown>;

/** One hook run in a fresh env: whether it threw (a wake, for `wait`). */
const hookThrew = (h: Harness, e: HookEvent, waitS: number, input: unknown) =>
  runHook(h.env(), "shop/builder", e, waitS, "exit", JSON.stringify(input)).then(
    () => false,
    () => true,
  );

/** One waiter run (30 s budget): whether it woke the agent. */
async function waiterWakes(h: Harness): Promise<boolean> {
  const woke = await hookThrew(h, "wait", 30, { session_id: "s-1" });
  h.out.take();
  return woke;
}

/** `hmu --as shop/builder wake-policy args…`: its output, or null if refused. */
async function policy(h: Harness, args: string[]): Promise<string | null> {
  const code = await h.run(["--as", "shop/builder", "wake-policy", ...args]);
  h.err.take();
  return code === EXIT_OK ? h.out.take() : null;
}

const keyOf = (h: Harness) => {
  const k = agentkey.load(h.configDir(), "shop", "builder");
  if (k === undefined) throw new Error("builder's key");
  return k;
};
const policyFile = (h: Harness) => join(h.configDir(), "hooks", keyOf(h).agent_id, "policy.json");
const doctorJson = async (h: Harness) =>
  JSON.parse((await ok(h, ["--json", "--as", "shop/builder", "doctor"])).trim()) as Json;
const firstBinding = (v: Json) => (v.bindings as Json[])[0] as Json;

test("only admitted senders wake; the rest wait for the digest", async () => {
  const h = await shop();
  expect(await policy(h, [])).toContain("anyone");
  expect(await policy(h, ["--allow", "@carol"])).toContain("@carol");
  const id = await dm(h, "from alex, not admitted");
  // alex is not admitted: no wake.
  expect(await waiterWakes(h)).toBe(false);
  // Not lost: the next digest has it.
  await runHook(
    h.env(),
    "shop/builder",
    "prompt",
    0,
    "exit",
    JSON.stringify({ session_id: "s-1" }),
  );
  expect(h.out.take()).toContain(id);
  // Anyone again: a new message from alex wakes.
  expect(await policy(h, ["--any"])).toContain("anyone");
  await dm(h, "now it may");
  expect(await waiterWakes(h)).toBe(true);
  // Nobody: digests only.
  expect(await policy(h, ["--nobody"])).toContain("nobody");
  await dm(h, "quiet");
  expect(await waiterWakes(h)).toBe(false);
  // Bad names and conflicting options are refused.
  expect(await policy(h, ["--allow", "#ops"])).toBeNull();
  expect(await policy(h, ["--any", "--nobody"])).toBeNull();
});

test("doctor reports armed waiters, T1 and the last wake", async () => {
  const h = await shop();
  const out = await ok(h, ["--as", "shop/builder", "doctor"]);
  for (const part of ["signed in", "wake from: anyone", "no harness conversation"])
    expect(out).toContain(part);
  // While a waiter waits, the binding is armed.
  const waiter = hookThrew(h, "wait", 600, { session_id: "s-1" });
  const probe = (async () => {
    await new Promise((r) => setTimeout(r, 300));
    const env = h.env();
    let buf = "";
    env.out = (s) => {
      buf += s;
    };
    expect(await run(["--json", "--as", "shop/builder", "doctor"], env)).toBe(EXIT_OK);
    // Then a message ends the wait with a wake.
    await dm(h, "wake up");
    return JSON.parse(buf.trim()) as Json;
  })();
  const [woke, v] = await Promise.all([waiter, probe]);
  expect(woke).toBe(true);
  expect([firstBinding(v).session, firstBinding(v).tier]).toEqual(["s-1", "armed"]);
  const after = await ok(h, ["--as", "shop/builder", "doctor"]);
  expect(after).toContain("conversation s-1: degraded to T1");
  // A Claude wake (exit 2) is an attempt: nothing is "offered" until the agent reads it.
  expect(after).toContain("0 offered");
  expect(after).toContain("last wake never (last attempt 20");
});

test("a killed waiter is not reported armed", async () => {
  const h = await shop();
  const pid = spawnSync("true").pid;
  const now = h.clock.nowMs();
  const state = {
    offered: [],
    generation: 3,
    armed_until: now + 600_000,
    waiter_pid: pid,
    looked_at: now,
  };
  const bindings = join(h.configDir(), "hooks", keyOf(h).agent_id, "bindings");
  mkdirSync(bindings, { recursive: true });
  writeFileSync(join(bindings, "s-7.json"), JSON.stringify(state));
  expect(firstBinding(await doctorJson(h)).tier).toBe("gone");
  const out = await ok(h, ["--as", "shop/builder", "doctor"]);
  expect(out).toContain("degraded to T1");
  expect(out).toContain("is gone");
});

test("lifecycle events leave the wake policy alone", async () => {
  const h = await shop();
  expect(await policy(h, ["--nobody"])).not.toBeNull();
  const before = readFileSync(policyFile(h), "utf8");
  for (const source of ["startup", "resume", "clear", "compact"]) {
    await runHook(
      h.env(),
      "shop/builder",
      "session-start",
      0,
      "exit",
      JSON.stringify({ session_id: "s-1", source }),
    );
    h.out.take();
    expect([source, readFileSync(policyFile(h), "utf8")]).toEqual([source, before]);
  }
  await dm(h, "quiet please");
  // Still nobody.
  expect(await waiterWakes(h)).toBe(false);
});

test("a damaged wake policy fails closed", async () => {
  const h = await shop();
  expect(await policy(h, ["--allow", "@carol"])).not.toBeNull();
  writeFileSync(policyFile(h), '{"wake_from": ["carol"');
  await dm(h, "from alex");
  expect(await waiterWakes(h)).toBe(false);
  expect(h.err.take()).toContain("damaged");
  const v = await doctorJson(h);
  expect(v.wake_from ?? null).toBeNull();
  expect(String(v.wake_policy_error)).toContain("damaged");
  // Setting it again repairs it.
  expect(await policy(h, ["--any"])).toContain("anyone");
  expect(await waiterWakes(h)).toBe(true);
});

test("a waiter that fails leaves no armed state behind", async () => {
  const h = await shop();
  const waiter = hookThrew(h, "wait", 600, { session_id: "s-9" });
  const pause = (async () => {
    await new Promise((r) => setTimeout(r, 300));
    // Its session is refused from now on: the waiter's next look fails.
    await ok(h, ["-p", "shop", "agent", "pause", "builder"]);
  })();
  const [threw] = await Promise.all([waiter, pause]);
  // A hook failure never wakes or blocks.
  expect(threw).toBe(false);
  expect(h.err.take()).toContain("hmu hook:");
  const hooks = join(h.configDir(), "hooks");
  const agentDir = join(hooks, readdirSync(hooks)[0] ?? "");
  const state = JSON.parse(readFileSync(join(agentDir, "bindings", "s-9.json"), "utf8")) as Json;
  expect(state.armed_until ?? null).toBeNull();
});
