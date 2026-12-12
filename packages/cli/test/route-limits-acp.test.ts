/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The worker's read of a week through the ACP adapters first (route-limits.ts),
// with the old path (Codex app server, Claude minimal turn) as a fallback on
// method not found or empty pools. The adapter is a fake script; the old paths
// are fake programs that count their starts.

import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reread, rereadClaude } from "../src/route-limits.ts";
import { stored } from "../src/route-quota.ts";
import type { Adapter } from "../src/worker-limits-acp.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "hmu-limits-acp-"));
const RESET = Math.floor(Date.now() / 1000) + 3 * 86400;
const RESETS_ISO = new Date(RESET * 1000).toISOString();
const nothing = () => undefined;

type Reply = { result: unknown } | { code: number };

/** A fake adapter answering quota/status with `reply`. */
function adapter(reply: Reply, provider: "codex" | "claude"): Adapter {
  const script = join(tmp(), "adapter.js");
  writeFileSync(
    script,
    `
const reply = ${JSON.stringify(reply)};
let buf = "";
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
process.stdin.on("data", (b) => {
  buf += b;
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const m = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    if (m.method === "initialize") send({ id: m.id, result: { protocolVersion: 1 } });
    if (m.method === "session/new") send({ id: m.id, result: { sessionId: "S1" } });
    if (m.method === "quota/status") {
      if (reply.code !== undefined) send({ id: m.id, error: { code: reply.code, message: "no" } });
      else send({ id: m.id, result: reply.result });
    }
  }
});
setInterval(() => {}, 1000);
`,
  );
  return { program: process.execPath, args: [script], provider };
}

const pools = (poolId: string, used: number) => ({
  pools: [
    {
      poolId,
      label: poolId,
      meters: [{ meterId: "week", usedPercent: used, window: "P7D", resetsAt: RESETS_ISO }],
    },
  ],
});

/** A fake old-path program in a folder of its own: it counts its starts and prints `body`. */
function program(name: string, body: string): { path: string; count: string } {
  const d = tmp();
  const count = join(d, "count");
  const path = join(d, name);
  writeFileSync(path, `#!/bin/sh\necho x >> '${count}'\n${body}\n`);
  chmodSync(path, 0o755);
  return { path, count };
}

const starts = (count: string) =>
  existsSync(count) ? readFileSync(count, "utf8").split("\n").filter(Boolean).length : 0;

/** The old Codex path: an app server that reports 50 % used. */
const oldCodex = () =>
  program(
    "codex",
    `cat >/dev/null &\necho '{"id":2,"result":{"rateLimits":{"primary":{"windowDurationMins":10080,"usedPercent":50,"resetsAt":${RESET}}}}}'\nsleep 1`,
  );

/** The old Claude path: a minimal turn that reports 25 % used. */
const oldClaude = () =>
  program(
    "claude",
    `cat >/dev/null &\necho '{"type":"rate_limit_event","rate_limit_info":{"unifiedWindows":{"seven_day":{"utilization":0.25,"resetsAt":${RESET}}}}}'`,
  );

const week = (config: string, tool: string) => stored(config, tool, Date.now());
const logger = () => {
  const lines: string[] = [];
  return { lines, log: (l: string) => lines.push(l) };
};

test("Codex: a P7D meter of the adapter is stored, the app server is not started, the log names acp and codex", async () => {
  const config = tmp();
  const old = oldCodex();
  const l = logger();
  const a = adapter({ result: pools("codex", 30) }, "codex");
  expect(await reread(config, nothing, [old.path], [a], l.log)).toBe(true);
  expect(week(config, "codex")?.weekly_left).toBeCloseTo(0.7, 5);
  expect(starts(old.count)).toBe(0);
  expect(l.lines).toEqual(["limits: codex week read through acp"]);
});

test("Claude: a P7D meter of the adapter is stored, the minimal turn is not started, the log names acp and claude", async () => {
  const config = tmp();
  const old = oldClaude();
  const l = logger();
  const a = adapter({ result: pools("plan", 40) }, "claude");
  expect(await rereadClaude(config, nothing, [old.path], [a], l.log)).toBe(true);
  expect(week(config, "claude")?.weekly_left).toBeCloseTo(0.6, 5);
  expect(starts(old.count)).toBe(0);
  expect(l.lines).toEqual(["limits: claude week read through acp"]);
});

test("Codex: on method not found the app server runs, its figure is stored and the log names app-server", async () => {
  const config = tmp();
  const old = oldCodex();
  const l = logger();
  const a = adapter({ code: -32601 }, "codex");
  expect(await reread(config, nothing, [old.path], [a], l.log)).toBe(true);
  expect(starts(old.count)).toBe(1);
  expect(week(config, "codex")?.weekly_left).toBe(0.5);
  expect(l.lines).toEqual(["limits: codex week read through app-server"]);
});

test("Claude: on method not found the minimal turn runs, its figure is stored and the log names the minimal turn", async () => {
  const config = tmp();
  const old = oldClaude();
  const l = logger();
  const a = adapter({ code: -32601 }, "claude");
  expect(await rereadClaude(config, nothing, [old.path], [a], l.log)).toBe(true);
  expect(starts(old.count)).toBe(1);
  expect(week(config, "claude")?.weekly_left).toBe(0.75);
  expect(l.lines).toEqual(["limits: claude week read through minimal turn"]);
});

test("Codex: on empty pools the app server runs, its figure is stored and the log names app-server", async () => {
  const config = tmp();
  const old = oldCodex();
  const l = logger();
  const a = adapter({ result: { pools: [] } }, "codex");
  expect(await reread(config, nothing, [old.path], [a], l.log)).toBe(true);
  expect(starts(old.count)).toBe(1);
  expect(week(config, "codex")?.weekly_left).toBe(0.5);
  expect(l.lines).toEqual(["limits: codex week read through app-server"]);
});

test("Claude: on empty pools the minimal turn runs, its figure is stored and the log names the minimal turn", async () => {
  const config = tmp();
  const old = oldClaude();
  const l = logger();
  const a = adapter({ result: { pools: [] } }, "claude");
  expect(await rereadClaude(config, nothing, [old.path], [a], l.log)).toBe(true);
  expect(starts(old.count)).toBe(1);
  expect(week(config, "claude")?.weekly_left).toBe(0.75);
  expect(l.lines).toEqual(["limits: claude week read through minimal turn"]);
});

test("with no adapter the old path runs for Codex and is logged", async () => {
  const config = tmp();
  const old = oldCodex();
  const l = logger();
  expect(await reread(config, nothing, [old.path], [], l.log)).toBe(true);
  expect(starts(old.count)).toBe(1);
  expect(l.lines).toEqual(["limits: codex week read through app-server"]);
});

test("with no adapter the old path runs for Claude and is logged", async () => {
  const config = tmp();
  const old = oldClaude();
  const l = logger();
  expect(await rereadClaude(config, nothing, [old.path], [], l.log)).toBe(true);
  expect(starts(old.count)).toBe(1);
  expect(l.lines).toEqual(["limits: claude week read through minimal turn"]);
});

test("an adapter of the other provider is not asked, and another adapter failure gives no fallback", async () => {
  const config = tmp();
  const old = oldCodex();
  const l = logger();
  const other = adapter({ result: pools("plan", 10) }, "claude");
  const broken = adapter({ code: -32000 }, "codex");
  expect(await reread(config, nothing, [old.path], [other], l.log)).toBe(true);
  expect(starts(old.count)).toBe(1);
  const old2 = oldCodex();
  expect(await reread(config, nothing, [old2.path], [broken], l.log)).toBe(false);
  expect(starts(old2.count)).toBe(0);
});
