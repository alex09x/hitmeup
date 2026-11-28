/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `hmu mcp`: the argument checks (mcp_schema.rs tests), and a session of an
// MCP client against a local server: the lifecycle, the tools, refusals as
// tool errors and protocol errors as JSON-RPC errors.

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as keys from "../src/agentkey.ts";
import { type Env, EXIT_OK, run } from "../src/index.ts";
import { checkArgs } from "../src/mcp-schema.ts";

describe("tool arguments", () => {
  test("the whole call is checked first", () => {
    const s = {
      properties: {
        ids: { type: "array", items: { type: "string" }, minItems: 1 },
        limit: { type: "integer", minimum: 1, maximum: 200 },
        priority: { type: "string", enum: ["urgent", "normal"] },
      },
      required: ["ids"],
    };
    expect(checkArgs(s, { ids: ["a"] })).toBeUndefined();
    expect(checkArgs(s, { ids: ["a", 42] })).toContain("ids[]");
    expect(checkArgs(s, { ids: [] })).toBeDefined();
    expect(checkArgs(s, {})).toContain("required");
    expect(checkArgs(s, { ids: ["a"], x: 1 })).toContain("not an argument");
    expect(checkArgs(s, { ids: ["a"], limit: 0 })).toBeDefined();
    expect(checkArgs(s, { ids: ["a"], priority: "high" })).toBeDefined();
    expect(checkArgs(s, [1])).toBeDefined();
    expect(checkArgs(s, { ids: ["a"], constructor: 1 })).toContain("not an argument");
  });
});

describe("an MCP session", () => {
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const u = new URL(req.url);
      if (u.pathname === "/v1/agent-auth/challenge")
        return Response.json({ challenge: "C", expires_at: "2030-01-01T00:00:00Z" });
      if (u.pathname === "/v1/agent-auth/session") {
        return Response.json({
          token: "tok",
          expires_at: "2030-01-01T00:00:00Z",
          session: { id: "S1", alias: "s1", generation: 0 },
        });
      }
      if (u.pathname === "/v1/inbox") {
        return Response.json({
          items: [
            { attention: "wake", message: { id: "M1" } },
            { attention: "wake", retired: "access_revoked", message: { id: "M0" } },
          ],
        });
      }
      if (u.pathname.endsWith("/deliveries/M9/take")) {
        return Response.json(
          {
            error: {
              code: "delivery.taken",
              message: "Taken by another session.",
              hint: "Leave it.",
            },
          },
          { status: 409 },
        );
      }
      return Response.json({ ok: true });
    },
  });
  afterAll(() => server.stop(true));

  test("tools after the handshake, refusals as tool errors, protocol errors as JSON-RPC errors", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hmu-mcp-"));
    keys.save(dir, {
      server: `http://127.0.0.1:${server.port}`,
      server_id: "S",
      project: "shop",
      project_id: "P1",
      agent: "bot",
      agent_id: "A1",
      device_id: "D1",
      store: "file",
      secret: keys.secretOf(keys.generate()),
    });
    const lines = [
      { jsonrpc: "2.0", id: 1, method: "tools/list" },
      {
        jsonrpc: "2.0",
        id: 2,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "t", version: "1" },
        },
      },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "inbox", arguments: {} } },
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "take", arguments: { id: "M9" } },
      },
      { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "nope", arguments: {} } },
      {
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: { name: "ack", arguments: { ids: [] } },
      },
      { jsonrpc: "2.0", id: 7.5, method: "ping" },
      { jsonrpc: "2.0", id: 8, method: "frobnicate" },
    ].map((l) => JSON.stringify(l));
    lines.push("not json", "[1]", "");
    let out = "";
    const env: Env = {
      configDir: dir,
      out: (s) => {
        out += s;
      },
      err: () => {},
      write: () => {},
      var: () => undefined,
      openUrl: () => false,
      sleep: async () => {},
      hostname: "laptop",
      prompt: () => undefined,
      now: () => 0,
      input: async function* () {
        yield* lines;
      },
    };
    expect(await run(["--as", "shop/bot", "mcp"], env)).toBe(EXIT_OK);
    const replies = out
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    const byId = new Map(replies.map((r) => [r.id, r]));
    expect(byId.get(1).error.code).toBe(-32002);
    expect(byId.get(2).result).toMatchObject({
      protocolVersion: "2025-06-18",
      serverInfo: { name: "hmu" },
    });
    const inbox = byId.get(3).result.structuredContent;
    expect(inbox.items.map((d: { message: { id: string } }) => d.message.id)).toEqual(["M1"]);
    expect(inbox.history).toHaveLength(1);
    const taken = byId.get(4).result;
    expect(taken.isError).toBe(true);
    expect(JSON.parse(taken.content[0].text).error).toMatchObject({
      code: "delivery.taken",
      hint: "Leave it.",
      status: 409,
    });
    expect(byId.get(5).error).toEqual({ code: -32602, message: "unknown tool: nope" });
    expect(JSON.parse(byId.get(6).result.content[0].text).error.message).toContain(
      "too few or too many",
    );
    expect(byId.get(null)).toBeDefined();
    expect(byId.get(8).error.code).toBe(-32601);
    expect(replies.filter((r) => r.error?.code === -32700)).toHaveLength(1);
    expect(replies.filter((r) => r.error?.code === -32600)).toHaveLength(2);
  });
});
