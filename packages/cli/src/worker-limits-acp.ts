/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The week read through an ACP adapter's standard `quota/status` method (the
// Quotas and Limits RFD): start the adapter, `initialize`, for Claude
// `session/new` in a neutral folder (its pools exist only once a session
// does), then `quota/status` with `{}`. Codex reads only the pool `codex`,
// Claude only the pool `plan` (providerWeek). The outcome tells a figure from
// "method not found" and from empty pools, so the caller knows when the old
// path must run. The adapter's process group is killed on every exit.

import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { childEnv, killGroup } from "./host-run.ts";
import { limitKey } from "./limit-key.ts";
import { providerWeek, type Seen } from "./route-quota.ts";
import { Peer } from "./runner-acp.ts";
import { active, type Cached } from "./worker-catalog.ts";
import { approved, type Policy } from "./worker-policy.ts";

/** How long one read through an adapter may take (ms). */
export const ACP_READ_MS = 15_000;

/** An ACP adapter to try: its program and arguments, and the provider it serves. */
export interface Adapter {
  program: string;
  args: string[];
  provider: "codex" | "claude";
}

/** What one read found. */
export type AcpRead =
  | { kind: "figure"; week: Seen }
  /** JSON-RPC -32601: the adapter has no `quota/status`. */
  | { kind: "unsupported" }
  /** The adapter answered with no pools at all. */
  | { kind: "empty" }
  /** Pools came, but none holds the provider's weekly meter. */
  | { kind: "none" }
  /** Spawn error, timeout, another JSON-RPC error or a closed stream. */
  | { kind: "failed"; reason: string };

/**
 * The adapters to try, in catalog order, without repeats: the approved,
 * enabled agents of the catalog that run over ACP and belong to the Codex or
 * Claude provider (the provider of their limit key).
 */
export function adapters(c: Cached | undefined, p: Policy): Adapter[] {
  if (c === undefined || !active(c)) return [];
  const out: Adapter[] = [];
  for (const a of c.catalog.agents) {
    const provider = limitKey(a).parser;
    if (a.protocol !== "acp" || !a.enabled || provider === undefined || !approved(p.trust, a)) {
      continue;
    }
    const { program, args } = a.command;
    if (!out.some((x) => x.program === program && x.args.join("\0") === args.join("\0"))) {
      out.push({ program, args, provider });
    }
  }
  return out;
}

const errorCode = (e: unknown) =>
  e !== null && typeof e === "object" ? (e as { code?: unknown }).code : undefined;
const errorText = (e: unknown) => {
  const m = e !== null && typeof e === "object" ? (e as { message?: unknown }).message : e;
  return typeof m === "string" ? m : "the adapter failed";
};

/** One read: `now` stamps the figure, `limitMs` bounds the whole read. */
export function readAcp(a: Adapter, now: number, limitMs = ACP_READ_MS): Promise<AcpRead> {
  return new Promise((resolve) => {
    let done = false;
    let pid: number | undefined;
    let asking = false; // true once quota/status itself is sent
    const end = (r: AcpRead) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      killGroup(pid);
      resolve(r);
    };
    const timer = setTimeout(() => end({ kind: "failed", reason: "timed out" }), limitMs);
    const failed = (reason: string) => end({ kind: "failed", reason });
    const child = spawn(a.program, a.args, {
      stdio: ["pipe", "pipe", "ignore"],
      env: childEnv(),
      cwd: tmpdir(),
      detached: true,
    });
    pid = child.pid;
    child.on("error", (e) => failed(e.message));
    child.on("exit", () => failed("the adapter exited"));
    child.stdin.on("error", () => {});
    const peer = new Peer(
      (line) => {
        if (!done) child.stdin.write(`${line}\n`);
      },
      () => {},
      () => {
        throw new Error("not supported");
      },
    );
    child.stdout.on("data", (b: Buffer) => peer.feed(b.toString("utf8")));
    child.stdout.on("end", () => peer.end());
    void (async () => {
      await peer.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
      if (a.provider === "claude") {
        await peer.request("session/new", { cwd: tmpdir(), mcpServers: [] });
      }
      asking = true;
      const result = await peer.request("quota/status", {});
      const pools = (result as { pools?: unknown } | null)?.pools;
      if (!Array.isArray(pools)) return failed("quota/status reply has no pools array");
      if (pools.length === 0) return end({ kind: "empty" });
      const week = providerWeek(result, a.provider, now);
      end(week === undefined ? { kind: "none" } : { kind: "figure", week });
    })().catch((e: unknown) =>
      end(
        asking && errorCode(e) === -32601
          ? { kind: "unsupported" }
          : { kind: "failed", reason: errorText(e) },
      ),
    );
  });
}
