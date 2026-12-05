/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The board tools of `hmu mcp` against a stub server: the tool list and its
// schemas, every tool's arguments rejected by the schema before any call, and
// each tool's call as the API request it makes (what a person's CLI sends).
// The refusals by rights, against a real server, are in mcp-board-e2e.test.ts.

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as keys from "../src/agentkey.ts";
import { type Env, EXIT_OK, run } from "../src/index.ts";
import { TOOLS } from "../src/mcp-tool-list.ts";
import { type Json, outcomes, requests } from "./mcp-board-support.ts";

const MESSAGE_TOOLS = [
  "whoami",
  "inbox",
  "read",
  "take",
  "reply",
  "ack",
  "send",
  "read_file",
  "ask",
  "status",
  "chat",
  "thread",
];
const BOARD = [
  "board",
  "waiting",
  "request_list",
  "request_show",
  "request_new",
  "request_spec",
  "request_answer",
  "request_return",
  "request_move",
  "ticket_list",
  "ticket_show",
  "ticket_new",
  "ticket_edit",
  "ticket_move",
  "ticket_take",
  "ticket_accept",
  "ticket_return",
  "ticket_diff",
  "wait",
];

describe("the tool list", () => {
  test("every board tool has a schema, and the message tools come first and are as they were", () => {
    const names = TOOLS.tools.map((t) => t.name);
    expect(names.slice(0, 12)).toEqual(MESSAGE_TOOLS);
    expect(names.slice(12)).toEqual(BOARD);
    for (const t of TOOLS.tools) {
      expect(t.inputSchema.type).toBe("object");
      expect(t.inputSchema.additionalProperties).toBe(false);
      expect(t.description.length).toBeGreaterThan(10);
    }
  });

  test("the message tools' schemas are unchanged", () => {
    const send = TOOLS.tools.find((t) => t.name === "send");
    expect(Object.keys(send?.inputSchema.properties ?? {})).toEqual([
      "chat",
      "body",
      "lang",
      "notify",
      "priority",
      "key",
      "files",
    ]);
    expect(send?.inputSchema.required).toEqual(["chat", "body"]);
    expect(JSON.stringify(TOOLS.tools.find((t) => t.name === "whoami")?.inputSchema)).toBe(
      '{"type":"object","properties":{},"required":[],"additionalProperties":false}',
    );
  });
});

/** Bad arguments for each board tool: none of them may reach the server. */
const BAD: [string, unknown][] = [
  ["board", { x: 1 }],
  ["waiting", { all: true }],
  ["request_list", { state: 3 }],
  ["request_show", {}],
  ["request_show", { code: "site", extra: 1 }],
  ["request_new", { chat: "#dev" }],
  ["request_new", { title: "T" }],
  ["request_spec", { code: "site" }],
  ["request_spec", { code: "site", spec: "S", if_rev: "3" }],
  ["request_spec", { code: "site", spec: "S", if_rev: 1.5 }],
  ["ticket_edit", { name: "site#1", title: "" }],
  ["request_answer", { code: "site", round: 1 }],
  ["request_answer", { code: "site", round: "1", if_rev: 2 }],
  ["request_answer", { code: "site", round: 1, if_rev: 2, recommended: "yes" }],
  ["request_return", { code: "site", if_rev: 2 }],
  ["request_move", { code: "site" }],
  ["request_move", { to: "building" }],
  ["ticket_list", { request: 5 }],
  ["ticket_show", {}],
  ["ticket_new", { request: "site" }],
  ["ticket_new", { request: "site", title: "T", criteria: "one h1" }],
  ["ticket_new", { request: "site", title: "T", blocked_by: [1] }],
  ["ticket_edit", { title: "T" }],
  ["ticket_edit", { name: "site#1", criteria: [] }],
  ["ticket_edit", { name: "site#1", blocked_by: [] }],
  ["ticket_return", { name: "site#1", if_rev: 4, note: "" }],
  ["ticket_edit", { name: "site#1", no_blocks: "true" }],
  ["ticket_move", { name: "site#1" }],
  ["ticket_take", {}],
  ["ticket_accept", { name: "site#1" }],
  ["ticket_accept", { if_rev: 4 }],
  ["ticket_return", { name: "site#1", if_rev: 4 }],
  ["ticket_return", { name: "site#1", note: "n" }],
];

/** One good call per board tool and the API request it makes. */
const GOOD: [string, Json, string][] = [
  ["board", {}, "GET /v1/projects/P1/board"],
  ["waiting", {}, "GET /v1/projects/P1/waiting"],
  ["request_list", {}, "GET /v1/projects/P1/requests"],
  ["request_list", { state: "inbox" }, "GET /v1/projects/P1/requests?state=inbox"],
  ["request_show", { code: "site" }, "GET /v1/projects/P1/requests/site"],
  [
    "request_new",
    { chat: "#dev", title: "Site", code: "site", text: "One page." },
    'POST /v1/projects/P1/requests {"chat":"#dev","title":"Site","code":"site","text":"One page."}',
  ],
  [
    "request_spec",
    { code: "site", spec: "Goal.", if_rev: 3 },
    'PUT /v1/projects/P1/requests/site/spec {"spec":"Goal.","if_rev":3}',
  ],
  [
    "request_answer",
    { code: "site", round: 2, if_rev: 5, recommended: true },
    'POST /v1/projects/P1/requests/site/answer {"round":2,"if_rev":5,"choices":null,"recommended":true}',
  ],
  [
    "request_return",
    { code: "site", if_rev: 5, note: "Too big." },
    'POST /v1/projects/P1/requests/site/return {"if_rev":5,"note":"Too big."}',
  ],
  [
    "request_move",
    { code: "site", to: "building", if_rev: 3, note: "Go." },
    'POST /v1/projects/P1/requests/site/move {"to":"building","if_rev":3,"note":"Go."}',
  ],
  ["ticket_list", {}, "GET /v1/projects/P1/board"],
  ["ticket_show", { name: "site#2" }, "GET /v1/projects/P1/requests/site/tickets/2"],
  [
    "ticket_new",
    { request: "site", title: "Page", criteria: ["one h1"], blocked_by: ["site#1"] },
    'POST /v1/projects/P1/requests/site/tickets {"title":"Page","text":"","criteria":["one h1"],"profile":null,"blocked_by":["site#1"]}',
  ],
  [
    "ticket_edit",
    { name: "site#2", title: "Cards", no_blocks: true, if_rev: 4 },
    'PATCH /v1/projects/P1/requests/site/tickets/2 {"if_rev":4,"title":"Cards","text":null,"criteria":null,"profile":null,"blocked_by":[]}',
  ],
  [
    "ticket_edit",
    { name: "site#2", text: "", profile: "", if_rev: 4 },
    'PATCH /v1/projects/P1/requests/site/tickets/2 {"if_rev":4,"title":null,"text":"","criteria":null,"profile":"","blocked_by":null}',
  ],
  [
    "ticket_move",
    { name: "site#2", to: "queue", if_rev: 6 },
    'POST /v1/projects/P1/requests/site/tickets/2/move {"to":"queue","if_rev":6,"note":null}',
  ],
  [
    "ticket_take",
    { name: "site#2" },
    "GET /v1/projects/P1/requests/site/tickets/2\nPOST /v1/projects/P1/requests/site/tickets/2/move",
  ],
  [
    "ticket_accept",
    { name: "site#2", if_rev: 7, note: "Good." },
    'POST /v1/projects/P1/requests/site/tickets/2/move {"to":"accepted","if_rev":7,"note":"Good."}',
  ],
  [
    "ticket_return",
    { name: "site#2", if_rev: 7, note: "The h1 is missing." },
    'POST /v1/projects/P1/requests/site/tickets/2/move {"to":"ready","if_rev":7,"note":"The h1 is missing."}',
  ],
];

describe("an MCP session on the board", () => {
  const seen: string[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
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
      const body = req.method === "GET" ? "" : await req.text();
      seen.push(`${req.method} ${u.pathname}${u.search}${body === "" ? "" : ` ${body}`}`);
      return Response.json({ ok: true, rev: 9, state: "ready", requests: [] });
    },
  });
  afterAll(() => server.stop(true));

  /** `calls` through `hmu mcp as shop/bot` against the stub; their outcomes. */
  async function session(calls: [string, unknown][]) {
    const dir = mkdtempSync(join(tmpdir(), "hmu-mcp-board-"));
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
    let out = "";
    const lines = requests(calls).map((l) => JSON.stringify(l));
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
    return outcomes(out, calls.length);
  }

  test("bad arguments are refused by the schema, and nothing reaches the server", async () => {
    const before = seen.length;
    const all = await session(BAD);
    for (const [i, r] of all.entries()) {
      expect(r, JSON.stringify(BAD[i])).toHaveProperty("err");
      expect("err" in r ? r.err.code : "").toBe("request.invalid");
    }
    expect(seen.length).toBe(before);
  });

  test("request_answer without choices or recommended is client.usage, with no request", async () => {
    const before = seen.length;
    const all = await session([
      ["request_answer", { code: "site", round: 1, if_rev: 2 }],
      ["request_answer", { code: "site", round: 1, if_rev: 2, choices: "1a", recommended: true }],
    ]);
    for (const r of all) {
      expect("err" in r ? r.err.code : "").toBe("client.usage");
    }
    expect(seen.length).toBe(before);
  });

  test("an empty optional note is sent as no note", async () => {
    seen.length = 0;
    await session([
      ["ticket_accept", { name: "site#2", if_rev: 7, note: "" }],
      ["ticket_move", { name: "site#2", to: "queue", if_rev: 6, note: "" }],
      ["request_move", { code: "site", to: "building", if_rev: 3, note: "" }],
    ]);
    expect(seen.length).toBe(3);
    for (const l of seen) expect(l.endsWith('"note":null}')).toBe(true);
  });

  test("each tool makes the API call of its CLI command and returns the JSON", async () => {
    for (const [tool, args, want] of GOOD) {
      seen.length = 0;
      const [r] = await session([[tool, args]]);
      expect(r, tool).toHaveProperty("ok");
      expect("ok" in (r ?? {}) ? (r as { ok: Json }).ok.ok : null, tool).toBe(true);
      for (const [i, w] of want.split("\n").entries()) {
        expect(seen[i]?.startsWith(w), `${tool}: ${seen[i]} vs ${w}`).toBe(true);
      }
    }
  });
});
