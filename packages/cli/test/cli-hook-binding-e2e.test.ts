/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Hooks over time against a real server (crates/hmu/tests/
// cli_hook_binding.rs): a waiter outlives its session token, nothing is
// hidden behind a full inbox page, an offer counts only once its output went
// out, and a conversation is held by one harness process at a time (clear,
// resume, a second attacher, no conversation id).

import { expect, setDefaultTimeout, test } from "bun:test";
import { spawn } from "node:child_process";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as agentkey from "../src/agentkey.ts";
import type { Env } from "../src/env.ts";
import { Failure } from "../src/failure.ts";
import { type HookEvent, runHook } from "../src/hook.ts";
import { type Deliver, EXIT_WAKE } from "../src/hook-wait.ts";
import type { Harness } from "./harness.ts";
import { dm, shop } from "./hosting.ts";

// Process tests run real commands and servers: more than the default 5 s.
setDefaultTimeout(60_000);

type Json = Record<string, unknown>;
const ADDR = "shop/builder";
const ME = process.pid;

/** An Env whose hooks run for harness process `pid` (and `more` variables). */
const envIn = (h: Harness, pid: number, more: Record<string, string> = {}): Env =>
  h.env({ HMU_HARNESS_PID: String(pid), ...more });

/** One hook run in `env`: null or its exit code. */
const runIn = (env: Env, e: HookEvent, waitS: number, input: unknown, deliver: Deliver = "exit") =>
  runHook(env, ADDR, e, waitS, deliver, JSON.stringify(input)).then(
    () => null,
    (f: Failure) => f.code,
  );

/** One hook run in harness process `pid`: [null, or the wake notice; stdout]. */
async function hookIn(h: Harness, pid: number, e: HookEvent, waitS: number, input: unknown) {
  try {
    await runHook(envIn(h, pid), ADDR, e, waitS, "exit", JSON.stringify(input));
    return [null, h.out.take()] as const;
  } catch (f) {
    if (!(f instanceof Failure)) throw f;
    expect(f.code).toBe(EXIT_WAKE);
    return [h.err.take(), h.out.take()] as const;
  }
}

const context = (out: string) =>
  String(((JSON.parse(out.trim()) as Json).hookSpecificOutput as Json).additionalContext);
const later = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Real time passes until the server clock (moved by the waiter's sleeps) reaches `t`. */
async function until(h: Harness, t: number): Promise<void> {
  while (h.clock.nowMs() < t) await later(5);
}

/** An output whose every write fails (a closed pipe). */
const broken = () => {
  throw new Error("closed");
};

test("a waiter outlives its session token", async () => {
  const h = await shop();
  const start = h.clock.nowMs();
  const waiter = runIn(h.env(), "wait", 3600, { session_id: "s-1" });
  const world = (async () => {
    // 5 minutes in: the cached session is replaced under the waiter by a token the server refuses.
    await until(h, start + 5 * 60_000);
    const key = agentkey.load(h.configDir(), "shop", "builder");
    if (key === undefined) throw new Error("builder's key");
    const s = agentkey.loadSession(h.configDir(), key.agent_id);
    if (s !== undefined)
      agentkey.saveSession(h.configDir(), key.agent_id, { ...s, token: "refused-by-the-server" });
    // 21 minutes in: past the lifetime of every token so far.
    await until(h, start + 21 * 60_000);
    await dm(h, "still there?");
  })();
  const [w] = await Promise.all([waiter, world]);
  expect(w).toBe(EXIT_WAKE);
  expect(h.err.take()).toContain("1 new for @builder");
}, 60_000);

test("an old delivery is not hidden behind a full page", async () => {
  const h = await shop();
  const s = { session_id: "s-1" };
  const oldest = await dm(h, "the oldest");
  for (let i = 0; i < 55; i++) await dm(h, `n${i}`);
  let d = context((await hookIn(h, ME, "prompt", 0, s))[1]);
  expect(d.startsWith("hitmeup: 56 new for @builder")).toBe(true);
  expect(d).toContain(oldest);
  expect(d).toContain("- and 46 more");
  const seen = new Set<string>();
  let digests = 1;
  for (;;) {
    for (const l of d.split("\n").filter((x) => x.startsWith("- ") && !x.startsWith("- and"))) {
      // Offered once.
      expect(seen.has(l)).toBe(false);
      seen.add(l);
    }
    const out = (await hookIn(h, ME, "prompt", 0, s))[1];
    if (out.trim() === "") break;
    d = context(out);
    digests += 1;
  }
  expect([seen.size, digests]).toEqual([56, 6]);
});

test("a failed output is offered again", async () => {
  const h = await shop();
  const s = { session_id: "s-1" };
  const id = await dm(h, "rebuild arm64");
  const quiet = envIn(h, ME);
  quiet.out = broken;
  quiet.write = broken;
  expect(await runIn(quiet, "prompt", 0, s)).toBeNull();
  expect(context((await hookIn(h, ME, "prompt", 0, s))[1])).toContain(id);
  await dm(h, "and the docs");
  // Two wakes that never reached the harness (MAX_WAKES is 2) do not use up the wakes.
  for (let i = 0; i < 2; i++) {
    const e = envIn(h, ME);
    e.err = broken;
    await runIn(e, "wait", 30, s);
  }
  expect((await hookIn(h, ME, "wait", 30, s))[0]).toContain("1 new for @builder");
});

test("a clear fences the waiter armed before it", async () => {
  const h = await shop();
  await hookIn(h, ME, "session-start", 0, { session_id: "s-1", source: "startup" });
  const old = runIn(envIn(h, ME), "wait", 600, { session_id: "s-1" });
  const world = (async () => {
    await later(200);
    await hookIn(h, ME, "session-start", 0, { session_id: "s-1", source: "clear" });
    await dm(h, "after the clear");
  })();
  const [o] = await Promise.all([old, world]);
  // The waiter from before the clear is fenced.
  expect(o).toBeNull();
  expect(h.err.take()).not.toContain("new for @builder");
});

test("a second harness process takes the conversation over", async () => {
  const h = await shop();
  const child = spawn("sleep", ["60"]);
  const b = child.pid ?? 0;
  const s = { session_id: "s-1" };
  await hookIn(h, ME, "session-start", 0, { session_id: "s-1", source: "startup" });
  const aWaits = runIn(envIn(h, ME), "wait", 600, s);
  const bResumes = (async () => {
    await later(200);
    await hookIn(h, b, "session-start", 0, { session_id: "s-1", source: "resume" });
    await dm(h, "who has it?");
  })();
  const [a] = await Promise.all([aWaits, bResumes]);
  // a's waiter is fenced by b's resume.
  expect(a).toBeNull();
  expect((await hookIn(h, ME, "wait", 30, s))[0]).toBeNull();
  expect(h.err.take()).toContain("another harness process holds");
  expect((await hookIn(h, b, "wait", 30, s))[0]).toContain("1 new for @builder");
  // b is gone: a may wait again, and it wakes.
  const gone = new Promise((r) => child.once("exit", r));
  child.kill();
  await gone;
  await dm(h, "again");
  expect((await hookIn(h, ME, "wait", 30, s))[0]).toContain("1 new for @builder");
});

/** An executable script `name` in the test's folder. */
function script(h: Harness, name: string, body: string): string {
  const bin = join(h.dir, name);
  writeFileSync(bin, body);
  chmodSync(bin, 0o755);
  return bin;
}

test("a hanging codex queue is stopped", async () => {
  const h = await shop();
  const bin = script(h, "codex-hangs", "#!/bin/sh\nexec sleep 600\n");
  const id = await dm(h, "deploy 813?");
  const env = envIn(h, ME, { HMU_CODEX: bin, HMU_CODEX_TIMEOUT_MS: "300" });
  const t = Date.now();
  expect(await runIn(env, "wait", 30, { session_id: "019a-thread-1" }, "codex-queue")).toBeNull();
  expect(Date.now() - t < 10_000).toBe(true);
  expect(h.err.take()).toContain("did not finish in 300 ms");
  const s = { session_id: "019a-thread-1" };
  // Still claimed.
  expect((await hookIn(h, ME, "prompt", 0, s))[1].trim()).toBe("");
  h.clock.advance(61_000);
  expect(context((await hookIn(h, ME, "prompt", 0, s))[1])).toContain(id);
});

test("no conversation id means no digest and no wake", async () => {
  const h = await shop();
  await dm(h, "hello");
  const [r, out] = await hookIn(h, ME, "wait", 30, {});
  expect([r, out]).toEqual([null, ""]);
  expect(h.err.take()).toContain("no session_id");
  expect((await hookIn(h, ME, "prompt", 0, {}))[1]).toBe("");
  expect(h.err.take()).toContain("no session_id");
  expect(context((await hookIn(h, ME, "session-start", 0, {}))[1])).toContain("1 message(s) wait");
});

test("a chatty codex queue still succeeds", async () => {
  const h = await shop();
  const bin = script(
    h,
    "codex-chatty",
    "#!/bin/sh\nhead -c 1048576 /dev/zero | tr '\\000' x >&2\nexit 0\n",
  );
  const id = await dm(h, "deploy 814?");
  const env = h.env({ HMU_CODEX: bin, HMU_CODEX_TIMEOUT_MS: "5000" });
  expect(await runIn(env, "wait", 30, { session_id: "019a-thread-2" }, "codex-queue")).toBeNull();
  expect(h.err.take()).not.toContain("did not finish");
  // Delivered: the next prompt offers nothing more.
  const out = (await hookIn(h, ME, "prompt", 0, { session_id: "019a-thread-2" }))[1];
  expect(out.trim() === "" || !context(out).includes(id)).toBe(true);
});

test("the scan goes past one page", async () => {
  const h = await shop();
  const oldest = await dm(h, "first of many");
  for (let i = 0; i < 210; i++) await dm(h, `m${i}`);
  const d = context((await hookIn(h, ME, "prompt", 0, { session_id: "s-1" }))[1]);
  expect(d.startsWith("hitmeup: 211 new for @builder")).toBe(true);
  expect(d).toContain(oldest);
});
