/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The week read through an adapter's `quota/status` (worker-limits-acp.ts),
// against a fake ACP adapter script, and the choice of adapters to try.

import { expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Agent, commandDigest } from "@hitmeup/proto";
import { type Adapter, adapters, readAcp } from "../src/worker-limits-acp.ts";
import { catalogAgent, machineOf, tmp } from "./runner-limits-support.ts";

const NOW = 1_800_000_000_000;
const RESETS = "2026-12-20T10:00:00Z";
const meter = (usedPercent: number) => ({
  meterId: "week",
  usedPercent,
  window: "P7D",
  resetsAt: RESETS,
});
const pool = (poolId: string, used = 30) => ({ poolId, label: poolId, meters: [meter(used)] });

interface Fake {
  /** Reply to quota/status: a result, an error code, or silence. */
  quota: { result: unknown } | { code: number } | "hang";
  /** Pools appear only after session/new. */
  afterSession?: boolean;
  /** Answer initialize with this error code. */
  initCode?: number;
}

/** A fake adapter: logs the methods it gets to `log` and its pid to `pidfile`. */
function fake(f: Fake, provider: "codex" | "claude"): { a: Adapter; log: string; pidfile: string } {
  const dir = tmp();
  const log = join(dir, "log");
  const pidfile = join(dir, "pid");
  const script = join(dir, "adapter.js");
  writeFileSync(
    script,
    `
const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(pidfile)}, String(process.pid));
const f = ${JSON.stringify(f)};
let session = false;
let buf = "";
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
process.stdin.on("data", (b) => {
  buf += b;
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const m = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    fs.appendFileSync(${JSON.stringify(log)}, m.method + "\\n");
    if (m.method === "initialize") {
      if (f.initCode !== undefined) send({ id: m.id, error: { code: f.initCode, message: "no" } });
      else send({ id: m.id, result: { protocolVersion: 1 } });
    }
    if (m.method === "session/new") { session = true; send({ id: m.id, result: { sessionId: "S1" } }); }
    if (m.method === "quota/status") {
      if (f.quota === "hang") continue;
      if (f.quota.code !== undefined) { send({ id: m.id, error: { code: f.quota.code, message: "no" } }); continue; }
      const empty = { pools: [] };
      send({ id: m.id, result: f.afterSession && !session ? empty : f.quota.result });
    }
  }
});
setInterval(() => {}, 1000);
`,
  );
  return { a: { program: process.execPath, args: [script], provider }, log, pidfile };
}

const methods = (log: string) =>
  existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : [];

const alive = (pidfile: string) => {
  const pid = Number(readFileSync(pidfile, "utf8"));
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Waits for a process to be gone (a killed child needs a moment to be reaped). */
async function gone(pidfile: string) {
  for (let i = 0; i < 50 && alive(pidfile); i++) await Bun.sleep(20);
  return !alive(pidfile);
}

test("a Codex adapter: initialize comes before quota/status, the week is (100 - used)/100 of the P7D meter of the pool codex", async () => {
  const f = fake({ quota: { result: { pools: [pool("codex", 30)] } } }, "codex");
  const r = await readAcp(f.a, NOW);
  expect(methods(f.log)).toEqual(["initialize", "quota/status"]);
  expect(r).toEqual({
    kind: "figure",
    week: { weekly_left: 0.7, resets_at: Date.parse(RESETS) / 1000, at: NOW },
  });
});

test("a Claude adapter: session/new comes between initialize and quota/status, the pool plan is read", async () => {
  const f = fake({ quota: { result: { pools: [pool("codex", 5), pool("plan", 40)] } } }, "claude");
  const r = await readAcp(f.a, NOW);
  expect(methods(f.log)).toEqual(["initialize", "session/new", "quota/status"]);
  expect(r.kind === "figure" && r.week.weekly_left).toBe(0.6);
});

test("a Claude adapter that has pools only after session/new gives a figure", async () => {
  const f = fake(
    { afterSession: true, quota: { result: { pools: [pool("plan", 10)] } } },
    "claude",
  );
  const r = await readAcp(f.a, NOW);
  expect(r.kind).toBe("figure");
});

test("a Codex adapter with only a plan pool gives no figure", async () => {
  const f = fake({ quota: { result: { pools: [pool("plan", 10)] } } }, "codex");
  const r = await readAcp(f.a, NOW);
  expect(r.kind).toBe("none");
});

test("method not found is its own outcome and leaves no adapter running", async () => {
  const f = fake({ quota: { code: -32601 } }, "codex");
  const r = await readAcp(f.a, NOW);
  expect(r).toEqual({ kind: "unsupported" });
  expect(await gone(f.pidfile)).toBe(true);
});

test("empty pools are their own outcome, distinct from method not found", async () => {
  const f = fake({ quota: { result: { pools: [] } } }, "codex");
  const r = await readAcp(f.a, NOW);
  expect(r).toEqual({ kind: "empty" });
});

test("method not found from initialize is a failed read, not unsupported", async () => {
  const f = fake({ initCode: -32601, quota: { result: { pools: [pool("codex")] } } }, "codex");
  const r = await readAcp(f.a, NOW);
  expect(r.kind).toBe("failed");
  expect(methods(f.log)).toEqual(["initialize"]);
});

test("a reply without a pools array is a failed read, not empty pools", async () => {
  const f = fake({ quota: { result: { nope: 1 } } }, "codex");
  expect((await readAcp(f.a, NOW)).kind).toBe("failed");
  const g = fake({ quota: { result: { pools: "x" } } }, "codex");
  expect((await readAcp(g.a, NOW)).kind).toBe("failed");
});

test("no adapter is left running after a figure", async () => {
  const f = fake({ quota: { result: { pools: [pool("codex")] } } }, "codex");
  expect((await readAcp(f.a, NOW)).kind).toBe("figure");
  expect(await gone(f.pidfile)).toBe(true);
});

test("a hanging adapter ends the read within the timeout and is not left running", async () => {
  const f = fake({ quota: "hang" }, "codex");
  const t = Date.now();
  const r = await readAcp(f.a, NOW, 600);
  expect(r.kind).toBe("failed");
  expect(Date.now() - t).toBeLessThan(3000);
  expect(await gone(f.pidfile)).toBe(true);
});

test("a program that cannot start is a failed read", async () => {
  const r = await readAcp({ program: "/nonexistent/adapter", args: [], provider: "codex" }, NOW);
  expect(r.kind).toBe("failed");
});

/** A machine whose catalog holds `agents`; those named in `ok` are approved as they are. */
function machine(agents: Agent[], ok: string[]) {
  const m = machineOf(agents[0] as Agent);
  m.c.catalog.agents = agents;
  m.p.trust.agents = {};
  for (const a of agents) {
    if (ok.includes(a.name)) m.p.trust.agents[a.name] = commandDigest(a.command, a.name);
  }
  return m;
}

const codexAgent = catalogAgent("a-codex", "openai", ["codex-acp", "--x"]);
const claudeAgent = catalogAgent("a-claude", "anthropic", ["/opt/claude-agent-acp"]);

test("the adapters to try are the approved, enabled ACP agents of the codex or claude provider", () => {
  const m = machine([codexAgent, claudeAgent], ["a-codex", "a-claude"]);
  expect(adapters(m.c, m.p)).toEqual([
    { program: "codex-acp", args: ["--x"], provider: "codex" },
    { program: "/opt/claude-agent-acp", args: [], provider: "claude" },
  ]);
});

test("unapproved, disabled, non-ACP and other-provider agents are not listed", () => {
  const unapproved = catalogAgent("a-un", "openai", ["codex-acp"]);
  const disabled = { ...catalogAgent("a-off", "openai", ["codex-acp", "--off"]), enabled: false };
  // The wire type knows only "acp" today; a catalog from a newer server may say otherwise.
  const plain = {
    ...catalogAgent("a-plain", "openai", ["codex-acp", "--plain"]),
    protocol: "plain",
  } as unknown as Agent;
  const other = catalogAgent("a-other", "google", ["gemini-acp"]);
  const m = machine(
    [codexAgent, unapproved, disabled, plain, other],
    ["a-codex", "a-off", "a-plain", "a-other"],
  );
  expect(adapters(m.c, m.p)).toEqual([{ program: "codex-acp", args: ["--x"], provider: "codex" }]);
  expect(adapters(undefined, m.p)).toEqual([]);
});
