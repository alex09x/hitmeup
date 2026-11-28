/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The real `hmu host` process and SIGTERM (crates/hmu/tests/host_signals.rs):
// an idle host (one job done) stops promptly; a stop that lands as a run
// ends never lets a reply or an ack go out (the stop listener lives for the
// host's whole life).

import { expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Harness } from "./harness.ts";
import { dm, jsonOf, keyOf, ok, shop } from "./hosting.ts";

// Process tests run real commands and servers.
setDefaultTimeout(60_000);

type Json = Record<string, unknown>;

const MAIN = join(import.meta.dir, "../src/main.ts");

/** shop/builder hosted by a real `hmu host` process whose run is the shell script `script`. */
async function hosted(script: string): Promise<[Harness, ReturnType<typeof Bun.spawn>]> {
  const h = await shop();
  const bin = join(h.dir, "agent-stub");
  writeFileSync(bin, `#!/bin/sh\n${script}\n`);
  chmodSync(bin, 0o755);
  const dir = join(h.configDir(), "host", "shop");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "builder.json"),
    JSON.stringify({ command: [bin], cwd: h.dir, env: ["PATH"], agent_id: keyOf(h).agent_id }),
  );
  const env: Record<string, string> = { ...(process.env as Record<string, string>) };
  delete env.HMU_SERVER;
  delete env.HMU_TOKEN;
  const child = Bun.spawn([process.execPath, MAIN, "--as", "shop/builder", "host"], {
    env: { ...env, HMU_CONFIG_DIR: h.configDir() },
    stdout: "pipe",
    stderr: "pipe",
  });
  return [h, child];
}

const threadLen = async (h: Harness, id: string) =>
  (jsonOf(await ok(h, ["-p", "shop", "--json", "thread", id])).items as Json[]).length;

/** Wait (at most 10 s) for the host to exit: its exit code and stdout. */
async function exited(child: ReturnType<typeof Bun.spawn>): Promise<[number, string]> {
  const done = await Promise.race([child.exited, Bun.sleep(10_000).then(() => null)]);
  if (done === null) {
    child.kill("SIGKILL");
    await child.exited;
    const out = await new Response(child.stdout as ReadableStream).text();
    const err = await new Response(child.stderr as ReadableStream).text();
    throw new Error(`the host ignored SIGTERM:\n${out}\n${err}`);
  }
  return [done, await new Response(child.stdout as ReadableStream).text()];
}

test("an idle host stops promptly on SIGTERM", async () => {
  const [h, child] = await hosted("echo pong");
  try {
    const id = await dm(h, "ping");
    const t = Date.now();
    while ((await threadLen(h, id)) < 2) {
      expect(child.exitCode).toBeNull();
      if (Date.now() - t > 30_000) throw new Error("never answered");
      await Bun.sleep(200);
    }
    // Idle now (polling, then sleeping between polls).
    await Bun.sleep(2500);
    expect(child.exitCode).toBeNull();
    child.kill("SIGTERM");
    const at = Date.now();
    const [code, text] = await exited(child);
    expect(Date.now() - at).toBeLessThan(5000);
    expect(code).toBe(0);
    expect(text).toContain("stopped: the host was stopped");
  } finally {
    if (child.exitCode === null) child.kill("SIGKILL");
  }
});

test("a stop as the run ends posts nothing", async () => {
  // The run signals its host (its parent) as it ends: whether the stop wins
  // during the run or right after it, no reply and no ack go out.
  const [h, child] = await hosted('echo pong; kill -TERM "$PPID"');
  try {
    const id = await dm(h, "ping");
    const [code, text] = await exited(child);
    expect(code).toBe(0);
    expect(text).toContain("the host was stopped");
    expect(await threadLen(h, id)).toBe(1);
    // Not acked: it still waits for the agent.
    expect(await ok(h, ["--as", "shop/builder", "--json", "inbox"])).toContain(id);
  } finally {
    if (child.exitCode === null) child.kill("SIGKILL");
  }
});
