/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `hmu host` says how its agent runs, against a real server
// (crates/hmu/tests/cli_host_report.rs): hosted, with the policy's command,
// folder and limits, and after a run idle with that run's outcome; the
// owner sees it all.

import { expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { creds, EXIT_OK } from "../src/index.ts";
import type { Harness } from "./harness.ts";
import { keyOf, ok, shop } from "./hosting.ts";

// Process tests run real commands and servers.
setDefaultTimeout(60_000);

type Json = Record<string, unknown>;

function hosting(h: Harness, script: string, more: Json): void {
  const bin = join(h.dir, more.name === undefined ? "agent-ok" : String(more.name));
  writeFileSync(bin, `#!/bin/sh\n${script}\n`);
  chmodSync(bin, 0o755);
  const pdir = join(h.configDir(), "host", "shop");
  mkdirSync(pdir, { recursive: true });
  const { name: _, args = [], ...rest } = more as { name?: string; args?: string[] } & Json;
  writeFileSync(
    join(pdir, "builder.json"),
    JSON.stringify({ agent_id: keyOf(h).agent_id, command: [bin, ...args], cwd: h.dir, ...rest }),
  );
}

async function builderOf(h: Harness): Promise<Json> {
  const token = creds.load(h.configDir())?.token ?? "";
  const r = await fetch(`${h.srv.url}/v1/projects/shop/agents/builder`, {
    headers: { "Hmu-Version": "1", Authorization: `Bearer ${token}` },
  });
  return (await r.json()) as Json;
}

test("a host says how its agent runs", async () => {
  const h = await shop();
  hosting(h, "echo done", {
    args: ["--api-key", "sk-SECRET-123"],
    timeout_s: 300,
    runs_per_hour: 7,
    provider: { tool: "fixture", model: "host-one" },
  });
  await ok(h, ["-p", "shop", "send", "dm:@builder", "hello"]);
  const code = await h.run(["--as", "shop/builder", "host", "--once"], {
    ...h.vars,
    HOSTNAME: "studio",
  });
  expect(code).toBe(EXIT_OK);
  h.out.take();
  // The owner reads the agent: how it runs, as the host said. Exited:
  // stopped, its last run answered; nothing of its arguments or folder left
  // the host.
  const v = await builderOf(h);
  expect(JSON.stringify(v)).not.toContain("SECRET");
  const rt = v.runtime as Json;
  expect(rt.present).toBe(false);
  const last = rt.last as Json;
  expect([last.state, last.mode, last.machine, last.program]).toEqual([
    "stopped",
    "hosted",
    "studio",
    "agent-ok",
  ]);
  expect(last.provider).toEqual({ tool: "fixture", model: "host-one" });
  // The folder is not shared.
  expect("cwd" in last).toBe(false);
  expect([last.timeout_s, last.runs_per_hour]).toEqual([300, 7]);
  expect(last.last_run).toMatchObject({ ok: true, note: "answered" });
});

test("a long run is said again while it runs", async () => {
  // Heartbeats during the run carry how long it has run.
  const h = await shop();
  hosting(h, "sleep 3\necho done", { name: "agent-slow", timeout_s: 60 });
  await ok(h, ["-p", "shop", "send", "dm:@builder", "take your time"]);
  const host = h.run(["--as", "shop/builder", "host", "--once"], {
    ...h.vars,
    HMU_HOST_BEAT_MS: "200",
    HMU_HOST_RENEW_MS: "600",
  });
  let seen = false;
  for (let i = 0; i < 60 && !seen; i++) {
    const rt = (await builderOf(h)).runtime as Json | null;
    const r = ((rt?.runners as Json[] | undefined) ?? [])[0];
    seen = r?.state === "running" && Number(r.run_s ?? 0) >= 1;
    if (!seen) await Bun.sleep(100);
  }
  expect(await host).toBe(EXIT_OK);
  // Running was said again during the run, with its age.
  expect(seen).toBe(true);
});
