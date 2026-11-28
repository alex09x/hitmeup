/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Harness hooks against a real server (crates/hmu/tests/cli_hooks.rs): the
// session-start context, the prompt digest (each delivery offered once per
// conversation), the wake-up waiter (one wake per new delivery, only the
// newest waiter wakes), a broken setup that never wakes or blocks, and the
// harnesses' attach layouts.

import { expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Failure } from "../src/failure.ts";
import { type HookEvent, runHook } from "../src/hook.ts";
import { type Deliver, EXIT_WAKE } from "../src/hook-wait.ts";
import { EXIT_OK } from "../src/index.ts";
import type { Harness } from "./harness.ts";
import { dm, ok, shop } from "./hosting.ts";

// Process tests run real commands and servers: more than the default 5 s.
setDefaultTimeout(60_000);

type Json = Record<string, unknown>;

/** One hook run: [null, or the wake notice it wrote on stderr; what it printed on stdout]. */
async function hook(
  h: Harness,
  addr: string,
  e: HookEvent,
  waitS: number,
  input: unknown,
  env = h.env(),
  deliver: Deliver = "exit",
): Promise<[string | null, string]> {
  try {
    await runHook(env, addr, e, waitS, deliver, JSON.stringify(input));
    return [null, h.out.take()];
  } catch (f) {
    if (!(f instanceof Failure)) throw f;
    expect(f.code).toBe(EXIT_WAKE);
    // The notice is written once.
    expect(f.message).toBe("");
    return [h.err.take(), h.out.take()];
  }
}

const context = (out: string) =>
  String(((JSON.parse(out.trim()) as Json).hookSpecificOutput as Json).additionalContext);

test("context, then each delivery offered once per conversation", async () => {
  const h = await shop();
  const s1 = { session_id: "s-1", source: "startup" };
  const [r, out] = await hook(h, "shop/builder", "session-start", 0, s1);
  expect(r).toBeNull();
  const c = context(out);
  for (const part of ["@builder", "0 message(s)", "notice may wake you", "expected"])
    expect(c).toContain(part);
  const id = await dm(h, "please rebuild arm64");
  const d = context((await hook(h, "shop/builder", "prompt", 0, s1))[1]);
  expect(d).toContain(`- ${id} from @alex in a DM`);
  // No message text in the digest.
  expect(d).not.toContain("arm64");
  // Offered once: the next prompt says nothing.
  expect((await hook(h, "shop/builder", "prompt", 0, s1))[1].trim()).toBe("");
  // Another conversation gets its own offer; a /clear starts over.
  expect(context((await hook(h, "shop/builder", "prompt", 0, { session_id: "s-2" }))[1])).toContain(
    id,
  );
  const [cleared] = await hook(h, "shop/builder", "session-start", 0, {
    session_id: "s-2",
    source: "clear",
  });
  expect(cleared).toBeNull();
  expect(context((await hook(h, "shop/builder", "prompt", 0, { session_id: "s-2" }))[1])).toContain(
    id,
  );
});

test("the waiter wakes once per new delivery", async () => {
  const h = await shop();
  h.err.take();
  const s = { session_id: "s-1" };
  // Nothing waits: it gives up quietly at its deadline.
  expect((await hook(h, "shop/builder", "wait", 30, s))[0]).toBeNull();
  await dm(h, "the build broke");
  const [n] = await hook(h, "shop/builder", "wait", 30, s);
  expect(n?.startsWith("hitmeup: 1 new for @builder, first from @alex in a DM.")).toBe(true);
  // Already offered: the next waiter doesn't wake for it again.
  expect((await hook(h, "shop/builder", "wait", 30, s))[0]).toBeNull();
  // A digest after a wake doesn't repeat it either.
  expect((await hook(h, "shop/builder", "prompt", 0, s))[1].trim()).toBe("");
});

test("only the newest waiter wakes", async () => {
  const h = await shop();
  const s = { session_id: "s-1" };
  const old = runHook(h.env(), "shop/builder", "wait", 600, "exit", JSON.stringify(s)).then(
    () => null,
    (f: Failure) => f.code,
  );
  const fresh = (async () => {
    await new Promise((r) => setTimeout(r, 200));
    // A new Stop: a new waiter supersedes the old one, and it wakes.
    await dm(h, "ping");
    return (await hook(h, "shop/builder", "wait", 30, s))[0];
  })();
  const [o, n] = await Promise.all([old, fresh]);
  // The newest waiter wakes; the superseded one exits silently.
  expect([n !== null, o]).toEqual([true, null]);
});

test("a broken setup never wakes or blocks", async () => {
  const h = await shop();
  for (const e of ["session-start", "prompt", "wait"] as const) {
    const [r, out] = await hook(h, "shop/ghost", e, 5, {});
    expect([e, r, out]).toEqual([e, null, ""]);
    expect(h.err.take()).toContain("hmu hook:");
  }
  // Garbage on stdin is not an error either.
  await runHook(h.env(), "shop/builder", "prompt", 0, "exit", "not json");
});

test("attach writes a Claude plugin for the agent", async () => {
  const h = await shop();
  const dir = join(h.dir, "plugin");
  expect(await ok(h, ["--as", "shop/builder", "attach", "claude", "--dir", dir])).toContain(
    "claude --plugin-dir",
  );
  const hooks = JSON.parse(readFileSync(join(dir, "hooks/hooks.json"), "utf8")) as Json;
  const stop = ((((hooks.hooks as Json).Stop as Json[])[0] as Json).hooks as Json[])[0] as Json;
  expect(stop.asyncRewake).toBe(true);
  expect([
    existsSync(join(dir, ".claude-plugin/plugin.json")),
    existsSync(join(dir, ".mcp.json")),
  ]).toEqual([true, true]);
  // Only enrolled agents, only known harnesses.
  expect(await h.run(["--as", "shop/ghost", "attach", "claude"])).not.toBe(EXIT_OK);
  expect(await h.run(["--as", "shop/builder", "attach", "vim"])).not.toBe(EXIT_OK);
});

test("attach codex writes the project layer once", async () => {
  const h = await shop();
  const p = join(h.dir, "repo");
  // Codex needs the project directory.
  expect(await h.run(["--as", "shop/builder", "attach", "codex"])).not.toBe(EXIT_OK);
  h.err.take();
  expect(await ok(h, ["--as", "shop/builder", "attach", "codex", "--dir", p])).toContain("/hooks");
  const hooks = JSON.parse(readFileSync(join(p, ".codex/hooks.json"), "utf8")) as Json;
  const prompt = (
    (((hooks.hooks as Json).UserPromptSubmit as Json[])[0] as Json).hooks as Json[]
  )[0] as Json;
  expect(String(prompt.command).endsWith("--as shop/builder hook prompt")).toBe(true);
  expect(readFileSync(join(p, ".codex/config.toml"), "utf8")).toContain("[mcp_servers.hitmeup]");
  // A second attach never overwrites what is there.
  expect(await h.run(["--as", "shop/builder", "attach", "codex", "--dir", p])).not.toBe(EXIT_OK);
  expect(h.err.take()).toContain("exists");
});

/** A stub `codex` that records its arguments (exit `code`): [its path, its log]. */
function stubCodex(dir: string, code: number): [string, string] {
  const log = join(dir, `codex-${code}.log`);
  const bin = join(dir, `codex-${code}`);
  writeFileSync(bin, `#!/bin/sh\nprintf '%s\\n' "$@" >> '${log}'\nexit ${code}\n`);
  chmodSync(bin, 0o755);
  return [bin, log];
}

test("the Codex waiter queues into its thread", async () => {
  const h = await shop();
  const thread = { session_id: "019a-thread-1" };
  const withCodex = (bin: string) => h.env({ HMU_CODEX: bin });
  // A failing queue: no wake, and the delivery is offered again.
  const [bad] = stubCodex(h.dir, 1);
  const id = await dm(h, "deploy 813?");
  // Never exit 2 for Codex.
  expect(
    (await hook(h, "shop/builder", "wait", 30, thread, withCodex(bad), "codex-queue"))[0],
  ).toBeNull();
  expect(h.err.take()).toContain("queue failed");
  // Given back to the digest.
  expect(context((await hook(h, "shop/builder", "prompt", 0, thread))[1])).toContain(id);
  // A working queue: the notice goes into exactly this thread, once.
  const [good, log] = stubCodex(h.dir, 0);
  await dm(h, "and the docs");
  expect(
    (await hook(h, "shop/builder", "wait", 30, thread, withCodex(good), "codex-queue"))[0],
  ).toBeNull();
  const args = readFileSync(log, "utf8").trimEnd().split("\n");
  expect(args.slice(0, 4)).toEqual(["queue", "--thread", "019a-thread-1", "--message"]);
  expect(args[4]?.startsWith("hitmeup: 1 new for @builder")).toBe(true);
  expect(
    (await hook(h, "shop/builder", "wait", 30, thread, withCodex(good), "codex-queue"))[0],
  ).toBeNull();
  // Queued once.
  expect(readFileSync(log, "utf8").trimEnd().split("\n").length).toBe(5);
  // Without a thread id there is nothing to queue into.
  expect(
    (await hook(h, "shop/builder", "wait", 30, {}, withCodex(good), "codex-queue"))[0],
  ).toBeNull();
  expect(h.err.take()).toContain("session_id");
});

test("Gemini gets its own event names and settings", async () => {
  const h = await shop();
  const id = await dm(h, "gemini, are you there?");
  const [, out] = await hook(h, "shop/builder", "prompt", 0, {
    session_id: "g-1",
    hook_event_name: "BeforeAgent",
  });
  expect(((JSON.parse(out.trim()) as Json).hookSpecificOutput as Json).hookEventName).toBe(
    "BeforeAgent",
  );
  expect(context(out)).toContain(id);
  // A strange event name is not echoed.
  const [, odd] = await hook(h, "shop/builder", "prompt", 0, {
    session_id: "g-2",
    hook_event_name: 'x"y',
  });
  expect(((JSON.parse(odd.trim()) as Json).hookSpecificOutput as Json).hookEventName).toBe(
    "UserPromptSubmit",
  );
  const p = join(h.dir, "grepo");
  await ok(h, ["--as", "shop/builder", "attach", "gemini", "--dir", p]);
  const s = JSON.parse(readFileSync(join(p, ".gemini/settings.json"), "utf8")) as Json;
  expect([
    Array.isArray((s.hooks as Json).BeforeAgent),
    typeof (s.mcpServers as Json).hitmeup,
  ]).toEqual([true, "object"]);
  expect(await h.run(["--as", "shop/builder", "attach", "gemini", "--dir", p])).not.toBe(EXIT_OK);
});
