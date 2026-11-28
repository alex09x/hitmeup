/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// An agent answers A2A requests from the clients (crates/hmu/tests/
// cli_a2a.rs): a reply to a peer's request is the task's progress,
// `hmu reply --final` (or MCP `reply` with `final`) finishes it, and the
// peer's GetTask shows it.

import { expect, setDefaultTimeout, test } from "bun:test";
import * as creds from "../src/creds.ts";
import { EXIT_OK } from "../src/index.ts";
import { serveMcp } from "../src/mcp.ts";
import { Harness } from "./harness.ts";
import { ok } from "./hosting.ts";

// Process tests run real commands and servers: more than the default 5 s.
setDefaultTimeout(60_000);

type Json = Record<string, unknown>;

/** shop with the agent builder, exposed to the peer acme: [the gateway URL of builder, acme's credential]. */
async function exposed(h: Harness): Promise<[string, string]> {
  expect(await h.login()).toBe(EXIT_OK);
  await ok(h, ["project", "new", "shop"]);
  await ok(h, ["-p", "shop", "agent", "new", "builder"]);
  await ok(h, ["agent", "enroll", "shop/builder"]);
  const token = creds.load(h.configDir())?.token ?? "";
  const api = (method: string, path: string, body?: unknown) =>
    fetch(`${h.srv.url}${path}`, {
      method,
      headers: {
        "Hmu-Version": "1",
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: body === undefined ? null : JSON.stringify(body),
    });
  const peer = (await (
    await api("POST", "/v1/projects/shop/a2a-peers", { name: "acme" })
  ).json()) as Json;
  expect((await api("PUT", "/v1/projects/shop/agents/builder/a2a/acme")).ok).toBe(true);
  const peers = (await (await api("GET", "/v1/projects/shop/a2a-peers")).json()) as Json;
  const agent = String((((peers.items as Json[])[0] as Json).agents as string[])[0]);
  const project = (await (await api("GET", "/v1/projects/shop")).json()) as Json;
  return [`${h.srv.url}/a2a/${project.id}/${agent}`, String(peer.token)];
}

/** A JSON-RPC call of the peer: its `result`. */
async function rpc(url: string, token: string, method: string, params: unknown): Promise<Json> {
  const r = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const v = (await r.json()) as Json;
  expect(v.error ?? null).toBeNull();
  return v.result as Json;
}

const ask = async (url: string, token: string, key: string, text: string) =>
  String(
    (
      (
        await rpc(url, token, "SendMessage", {
          message: { messageId: key, role: "ROLE_USER", parts: [{ text }] },
          configuration: { returnImmediately: true },
        })
      ).task as Json
    ).id,
  );

const status = async (url: string, token: string, id: string) =>
  (await rpc(url, token, "GetTask", { id })).status as Json;

/** The builder's newest inbox item's message id. */
async function newest(h: Harness): Promise<string> {
  const v = JSON.parse((await ok(h, ["--as", "shop/builder", "--json", "inbox"])).trim()) as Json;
  return String((((v.items as Json[])[0] as Json).message as Json).id);
}

test("the CLI answers progress, then final", async () => {
  const h = await Harness.start();
  const [url, token] = await exposed(h);
  const id = await ask(url, token, "k-1", "which branch?");
  const req = await newest(h);
  await ok(h, ["--as", "shop/builder", "reply", req, "checking"]);
  expect((await status(url, token, id)).state).toBe("TASK_STATE_WORKING");
  await ok(h, ["--as", "shop/builder", "reply", req, "--final", "main"]);
  const done = await status(url, token, id);
  expect(done.state).toBe("TASK_STATE_COMPLETED");
  expect((((done.message as Json).parts as Json[])[0] as Json).text).toBe("main");
  // A second final is refused, with why.
  expect(await h.run(["--as", "shop/builder", "reply", req, "--final", "again"])).not.toBe(EXIT_OK);
  expect(h.err.take()).toContain("the task is completed");
  // --failed goes with --final only; a failed task.
  expect(await h.run(["--as", "shop/builder", "reply", req, "--failed", "x"])).not.toBe(EXIT_OK);
  h.err.take();
  const id2 = await ask(url, token, "k-2", "deploy?");
  const req2 = await newest(h);
  await ok(h, ["--as", "shop/builder", "reply", req2, "--final", "--failed", "no access"]);
  expect((await status(url, token, id2)).state).toBe("TASK_STATE_FAILED");
});

test("MCP reply with final finishes the task", async () => {
  const h = await Harness.start();
  const [url, token] = await exposed(h);
  const id = await ask(url, token, "k-1", "status?");
  const req = await newest(h);
  const call = (n: number, name: string, args: unknown) => ({
    jsonrpc: "2.0",
    id: n,
    method: "tools/call",
    params: { name, arguments: args },
  });
  const input = [
    {
      jsonrpc: "2.0",
      id: 0,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "t", version: "1" },
      },
    },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    call(1, "reply", { id: req, body: "x", failed: true }),
    call(2, "reply", { id: req, body: "all green", final: true }),
  ];
  async function* lines() {
    for (const r of input) yield JSON.stringify(r);
  }
  await serveMcp(h.env(), "shop/builder", lines());
  const replies = h.out
    .take()
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((l) => JSON.parse(l) as Json);
  const by = (n: number) => (replies.find((r) => r.id === n)?.result ?? {}) as Json;
  // Failed without final is refused.
  expect(by(1).isError).toBe(true);
  expect(by(2).isError ?? null).toBeNull();
  const done = await status(url, token, id);
  expect(done.state).toBe("TASK_STATE_COMPLETED");
  expect((((done.message as Json).parts as Json[])[0] as Json).text).toBe("all green");
});
