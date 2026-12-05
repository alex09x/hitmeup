/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What the board-tool MCP tests share: a session of an MCP client as
// shop/builder, whose calls come back as `{ok}` (the structured JSON) or
// `{err}` (the tool error's body).

import { serveMcp } from "../src/mcp.ts";
import type { Harness } from "./harness.ts";

export type Json = Record<string, unknown>;
export type Outcome = { ok: Json } | { err: Json };

const INIT = {
  jsonrpc: "2.0",
  id: 0,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "t", version: "1" },
  },
};

/** The JSON-RPC lines of an MCP client that handshakes and then makes `calls`, in order. */
export function requests(calls: [string, unknown][]): unknown[] {
  return [
    INIT,
    { jsonrpc: "2.0", method: "notifications/initialized" },
    ...calls.map(([name, args], i) => ({
      jsonrpc: "2.0",
      id: i + 1,
      method: "tools/call",
      params: { name, arguments: args },
    })),
  ];
}

export function outcomes(out: string, n: number): Outcome[] {
  const byId = new Map<number, Json>();
  for (const l of out.split("\n")) {
    if (l.trim() === "") continue;
    const v = JSON.parse(l) as Json;
    byId.set(v.id as number, v);
  }
  const all: Outcome[] = [];
  for (let i = 1; i <= n; i++) {
    const r = (byId.get(i) as Json).result as Json;
    if (r.isError === true) {
      const text = String(((r.content as Json[])[0] as Json).text);
      all.push({ err: (JSON.parse(text) as Json).error as Json });
    } else all.push({ ok: r.structuredContent as Json });
  }
  return all;
}

/** `calls` made through one `hmu mcp` as shop/builder, one outcome each. */
export async function mcp(h: Harness, calls: [string, unknown][]): Promise<Outcome[]> {
  async function* input(): AsyncIterable<string> {
    for (const r of requests(calls)) yield JSON.stringify(r);
  }
  await serveMcp(h.env(), "shop/builder", input());
  return outcomes(h.out.take(), calls.length);
}

/** One call; its structured JSON, which must not be a tool error. */
export async function okOf(h: Harness, tool: string, args: unknown): Promise<Json> {
  const [r] = await mcp(h, [[tool, args]]);
  if (r === undefined || "err" in r) throw new Error(`${tool}: ${JSON.stringify(r)}`);
  return r.ok;
}

/** One call that must be refused: the error's code. */
export async function refusedWith(h: Harness, tool: string, args: unknown): Promise<string> {
  const [r] = await mcp(h, [[tool, args]]);
  if (r === undefined || "ok" in r)
    throw new Error(`${tool} was not refused: ${JSON.stringify(r)}`);
  return String(r.err.code);
}

/** As `mcp`, but `between` runs once the session is open and before the calls are made. */
export async function mcpBetween(
  h: Harness,
  between: () => Promise<void>,
  calls: [string, unknown][],
): Promise<Outcome[]> {
  const [init, initialized, ...rest] = requests(calls);
  let opened = "";
  async function* input(): AsyncIterable<string> {
    yield JSON.stringify(init);
    yield JSON.stringify(initialized);
    opened = h.out.take();
    await between();
    h.out.take();
    for (const r of rest) yield JSON.stringify(r);
  }
  await serveMcp(h.env(), "shop/builder", input());
  return outcomes(opened + h.out.take(), calls.length);
}
