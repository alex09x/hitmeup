/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What the hosted-run process tests share (crates/hmu/tests/hosting/mod.rs):
// a project with an enrolled agent, a stub command that counts its runs,
// and one-pass hosts.

import { expect } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import * as agentkey from "../src/agentkey.ts";
import { EXIT_OK } from "../src/index.ts";
import { Harness } from "./harness.ts";

type Json = Record<string, unknown>;

/** `hmu args…` that must succeed: its output. */
export async function ok(h: Harness, args: string[]): Promise<string> {
  const code = await h.run(args);
  // The end of what it said: the error, after any sign-in lines.
  if (code !== EXIT_OK)
    throw new Error(`hmu ${args.join(" ")}: exit ${code}: ${h.err.take().slice(-2000)}`);
  return h.out.take();
}

/** A check profile for project shop: a Ticket needs one to be made. */
export async function webProfile(h: Harness): Promise<void> {
  await ok(h, ["-p", "shop", "repo", "set", "web", "--url", "https://example.org/web.git"]);
  await ok(h, ["-p", "shop", "profile", "set", "web", "--repo", "web", "--no-checks"]);
}

/** A signed-in alex with project shop and its enrolled agent builder. */
export async function shop(): Promise<Harness> {
  const h = await Harness.start();
  expect(await h.login()).toBe(EXIT_OK);
  await ok(h, ["project", "new", "shop"]);
  await ok(h, ["-p", "shop", "agent", "new", "builder"]);
  await ok(h, ["agent", "enroll", "shop/builder"]);
  return h;
}

/** The JSON a `--json` command printed (a host running at the same time writes its own lines). */
export function jsonOf(out: string): Json {
  const line = out
    .split("\n")
    .reverse()
    .find((l) => l.startsWith("{"));
  if (line === undefined) throw new Error(`no JSON in: ${out}`);
  return JSON.parse(line) as Json;
}

/** A DM to builder: its message id. */
export async function dm(h: Harness, text: string): Promise<string> {
  const out = await ok(h, ["-p", "shop", "--json", "send", "dm:@builder", text]);
  return String((jsonOf(out).message as Json).id);
}

/** The replies in the thread of `id`: [body, attachments]. */
export async function replies(h: Harness, id: string): Promise<[string, number][]> {
  const v = jsonOf(await ok(h, ["-p", "shop", "--json", "thread", id]));
  return (v.items as Json[])
    .slice(1)
    .map((m) => [String(m.body ?? ""), Array.isArray(m.attachments) ? m.attachments.length : 0]);
}

/** builder's key, as enrollment saved it. */
export function keyOf(h: Harness): agentkey.AgentKey {
  const k = agentkey.load(h.configDir(), "shop", "builder");
  if (k === undefined) throw new Error("builder is not enrolled");
  return k;
}

/**
 * A stub that records each run in `runs.log`, waits for the file `go`
 * when `gated` (having made `started`), then prints `lines` lines; and
 * builder's host policy that runs it.
 */
export function stub(h: Harness, lines: number, gated: boolean): void {
  const dir = h.dir;
  const gate = gated
    ? `touch '${join(dir, "started")}'\nwhile [ ! -e '${join(dir, "go")}' ]; do sleep 0.05; done\n`
    : "";
  const bin = join(dir, "agent-counting");
  writeFileSync(
    bin,
    `#!/bin/sh\necho run >> '${join(dir, "runs.log")}'\n${gate}i=0; while [ $i -lt ${lines} ]; do echo "line $i of the answer"; i=$((i+1)); done\n`,
  );
  chmodSync(bin, 0o755);
  const policy = { agent_id: keyOf(h).agent_id, timeout_s: 120, command: [bin], cwd: dir };
  const pdir = join(h.configDir(), "host", "shop");
  mkdirSync(pdir, { recursive: true });
  writeFileSync(join(pdir, "builder.json"), JSON.stringify(policy));
}

/** How many times the stub ran. */
export function runs(dir: string): number {
  const log = join(dir, "runs.log");
  if (!existsSync(log)) return 0;
  return readFileSync(log, "utf8")
    .split("\n")
    .filter((l) => l !== "").length;
}

/** The kept answers of builder (their files). */
export function kept(h: Harness): number {
  const d = join(h.configDir(), "host", `${keyOf(h).agent_id}.answers`);
  if (!existsSync(d)) return 0;
  return readdirSync(d).filter((n) => n.endsWith(".json")).length;
}

const HOST = ["--as", "shop/builder", "host", "--once"];

/** One `host --once` that ends after `step`, as a crash there would. */
export async function hostEndingAfter(h: Harness, step: string): Promise<void> {
  const code = await h.run(HOST, { ...h.vars, HMU_HOST_ENDS_AFTER: step });
  expect(code).not.toBe(EXIT_OK);
  expect(h.err.take()).toContain(`ended after ${step}`);
  h.out.take();
}

/** One `host --once`: its exit code and output. */
export async function hostOnce(h: Harness): Promise<[number, string]> {
  const code = await h.run(HOST);
  return [code, h.out.take()];
}

/**
 * Passes of `host --once` until builder's kept answer is settled: what the
 * settling pass said. The lease of the session that ended is waited out on
 * the server's clock (it holds 10 minutes), never taken over.
 */
export async function untilSettled(h: Harness): Promise<string> {
  for (let i = 0; i < 4; i++) {
    const [code, out] = await hostOnce(h);
    if (code !== EXIT_OK) throw new Error(`host: exit ${code}: ${h.err.take()}`);
    if (kept(h) === 0) return out;
    expect(out).not.toContain("answered");
    h.clock.advance(11 * 60_000);
  }
  throw new Error("never settled");
}

export const waitsForBuilder = async (h: Harness, id: string) =>
  (await ok(h, ["--as", "shop/builder", "inbox"])).includes(id);

/**
 * Start `host --once` on a gated run; `meanwhile` runs once the command has
 * started, then the run is let go. The host's exit code.
 */
export async function hostWith(h: Harness, meanwhile: () => Promise<void>): Promise<number> {
  // Never renewed during the run: what `meanwhile` does is found after.
  const host = h.run(HOST, { ...h.vars, HMU_HOST_RENEW_MS: "600000" });
  const [started, go] = [join(h.dir, "started"), join(h.dir, "go")];
  const until = Date.now() + 30_000;
  while (!existsSync(started) && Date.now() < until) await Bun.sleep(50);
  const came = existsSync(started);
  try {
    if (came) await meanwhile();
  } finally {
    writeFileSync(go, "");
  }
  const code = await host;
  if (!came) throw new Error("the host never started its run");
  return code;
}

/** Point every saved server address of `h` at `url`; where it pointed. */
export function moveServer(h: Harness, url: string): string {
  let was = "";
  for (const f of [
    join(h.configDir(), "credentials.json"),
    join(h.configDir(), "agents", "shop", "builder.json"),
  ]) {
    const v = JSON.parse(readFileSync(f, "utf8")) as Json;
    was = String(v.server);
    v.server = url;
    writeFileSync(f, JSON.stringify(v));
  }
  return was;
}
