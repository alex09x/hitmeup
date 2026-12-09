/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The MCP tools `ticket_diff` and `wait` against a stub server, a real Git
// repository (bound by a Runner config) and a virtual clock: success, no
// repository, no candidate, a waiter appearing, the timeout and its cap.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as keys from "../src/agentkey.ts";
import { type Env, EXIT_OK, run } from "../src/index.ts";
import { TOOLS } from "../src/mcp-tool-list.ts";
import { type Json, outcomes, requests } from "./mcp-board-support.ts";

let repo = "";
let base = "";
let head = "";

function git(dir: string, ...args: string[]): string {
  const r = Bun.spawnSync(
    ["git", "-c", "user.name=t", "-c", "user.email=t@example.org", "-C", dir, ...args],
    { env: { PATH: process.env.PATH ?? "", GIT_CONFIG_GLOBAL: "/dev/null" } },
  );
  if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  return r.stdout.toString().trim();
}

const root = mkdtempSync(join(tmpdir(), "hmu-mcp-diff-"));
// A local bare repository of project `shop`, bound by its Runner config in <config>/runner/shop/.
const store = join(root, "site.git");

beforeAll(() => {
  repo = join(root, "work");
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "--quiet");
  writeFileSync(join(repo, "a.txt"), "one\n");
  git(repo, "add", ".");
  git(repo, "commit", "--quiet", "-m", "base");
  base = git(repo, "rev-parse", "HEAD");
  writeFileSync(join(repo, "a.txt"), "one\ntwo\n");
  writeFileSync(join(repo, "big.txt"), `${"x".repeat(99)}\n`.repeat(1000));
  git(repo, "add", ".");
  git(repo, "commit", "--quiet", "-m", "head");
  head = git(repo, "rev-parse", "HEAD");
  git(root, "clone", "--quiet", "--bare", repo, store);
  const cfgDir = join(root, "cfg", "runner", "shop");
  mkdirSync(cfgDir, { recursive: true });
  const repos = { site: { url: store, base: "main" } };
  writeFileSync(join(cfgDir, "builder.json"), JSON.stringify({ agent_id: "id-builder", repos }));
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

const state = { waiting: [] as unknown[], onWaitingRead: (_n: number) => {}, reads: 0 };
const tickets: Record<string, unknown> = {};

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
    if (u.pathname === "/v1/projects/P1/waiting") {
      state.reads += 1;
      state.onWaitingRead(state.reads);
      return Response.json({ items: state.waiting });
    }
    const m = /\/requests\/site\/tickets\/(\d+)$/.exec(u.pathname);
    if (m !== null && tickets[m[1] as string] !== undefined)
      return Response.json(tickets[m[1] as string]);
    return Response.json(
      { error: { code: "work.not_found", message: "no such ticket" } },
      { status: 404 },
    );
  },
});
afterAll(() => server.stop(true));

/** `calls` through `hmu mcp` as shop/bot, with a virtual clock; the outcomes and the time spent. */
async function session(calls: [string, unknown][], configDir = join(root, "cfg")) {
  keys.save(configDir, {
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
  let clock = 0;
  const lines = requests(calls).map((l) => JSON.stringify(l));
  const env: Env = {
    configDir,
    out: (s) => {
      out += s;
    },
    err: () => {},
    write: () => {},
    var: () => undefined,
    openUrl: () => false,
    sleep: async (ms) => {
      clock += ms;
    },
    hostname: "laptop",
    prompt: () => undefined,
    now: () => clock,
    input: async function* () {
      yield* lines;
    },
  };
  expect(await run(["--as", "shop/bot", "mcp"], env)).toBe(EXIT_OK);
  return { all: outcomes(out, calls.length), spent: clock };
}

const okOf = (r: unknown): Json => {
  expect(r).toHaveProperty("ok");
  return (r as { ok: Json }).ok;
};
const errOf = (r: unknown): Json => {
  expect(r).toHaveProperty("err");
  return (r as { err: Json }).err;
};

describe("ticket_diff", () => {
  test("is listed with a name argument only", () => {
    const t = TOOLS.tools.find((x) => x.name === "ticket_diff");
    expect(Object.keys(t?.inputSchema.properties ?? {})).toEqual(["name"]);
    expect(t?.inputSchema.required).toEqual(["name"]);
  });

  test("gives the files, the patch, and truncated, from the Runner config's repository", async () => {
    tickets["1"] = { name: "site#1", candidate: { base_sha: base, head_sha: head } };
    const { all } = await session([["ticket_diff", { name: "site#1" }]]);
    const d = okOf(all[0]);
    expect(d.base_sha).toBe(base);
    expect(d.head_sha).toBe(head);
    expect((d.files as Json[]).map((f) => `${f.status} ${f.path}`)).toEqual([
      "M a.txt",
      "A big.txt",
    ]);
    expect(String(d.patch)).toContain("+two");
    expect(d.truncated).toBe(true); // big.txt is over the 64 KiB patch bound
    expect(String(d.patch).length).toBeLessThanOrEqual(64 * 1024);
    expect(d.total_bytes as number).toBeGreaterThan(64 * 1024);
  });

  test("a repository that is not on this machine is a tool error saying so", async () => {
    tickets["2"] = { name: "site#2", candidate: { base_sha: base, head_sha: head } };
    const empty = mkdtempSync(join(root, "empty-"));
    const { all } = await session([["ticket_diff", { name: "site#2" }]], empty);
    const e = errOf(all[0]);
    expect(e.code).toBe("client.no_repository");
    expect(String(e.message)).toContain("no Git repository");
  });

  test("a clone in the folder the server runs in is found", async () => {
    tickets["4"] = { name: "site#4", candidate: { base_sha: base, head_sha: head } };
    const empty = mkdtempSync(join(root, "empty-"));
    const here = process.cwd();
    process.chdir(repo);
    try {
      const { all } = await session([["ticket_diff", { name: "site#4" }]], empty);
      expect(okOf(all[0]).head_sha).toBe(head);
    } finally {
      process.chdir(here);
    }
  });

  test("a Ticket with no candidate is refused", async () => {
    tickets["3"] = { name: "site#3", candidate: null };
    const { all } = await session([["ticket_diff", { name: "site#3" }]]);
    expect(String(errOf(all[0]).message)).toContain("no candidate");
  });

  test("a missing Ticket is the server's refusal, and a path argument is not accepted", async () => {
    const { all } = await session([
      ["ticket_diff", { name: "site#9" }],
      ["ticket_diff", { name: "site#1", repo: "/tmp" }],
    ]);
    expect(errOf(all[0]).code).toBe("work.not_found");
    expect(errOf(all[1]).code).toBe("request.invalid");
  });
});

describe("wait", () => {
  const item = { code: "site", title: "Site", state: "inbox" };

  test("returns at once when something already waits", async () => {
    state.waiting = [item];
    state.onWaitingRead = () => {};
    const { all, spent } = await session([["wait", { timeout_s: 30 }]]);
    const v = okOf(all[0]);
    expect(v.timed_out).toBe(false);
    expect(v.items as unknown[]).toHaveLength(1);
    expect(spent).toBe(0);
  });

  test("returns when a waiter appears during the wait", async () => {
    state.waiting = [];
    state.reads = 0;
    state.onWaitingRead = (n) => {
      if (n === 3) state.waiting = [item];
    };
    const { all, spent } = await session([["wait", { timeout_s: 30 }]]);
    const v = okOf(all[0]);
    expect(v.timed_out).toBe(false);
    expect(v.items as unknown[]).toHaveLength(1);
    expect(spent).toBeGreaterThan(0);
    expect(spent).toBeLessThan(30_000);
  });

  test("nothing waiting: a timed-out result after the time, not an error", async () => {
    state.waiting = [];
    state.onWaitingRead = () => {};
    const { all, spent } = await session([["wait", { timeout_s: 5 }]]);
    const v = okOf(all[0]);
    expect(v).toMatchObject({ timed_out: true, waited_s: 5, capped: false, items: [] });
    expect(spent).toBe(5000);
  });

  test("a timeout above the cap is limited to 60 seconds", async () => {
    state.waiting = [];
    const { all, spent } = await session([["wait", { timeout_s: 100_000 }]]);
    const v = okOf(all[0]);
    expect(v).toMatchObject({ timed_out: true, waited_s: 60, capped: true });
    expect(spent).toBe(60_000);
  });

  test("a negative or fractional timeout is refused by the schema", async () => {
    const { all } = await session([
      ["wait", { timeout_s: -1 }],
      ["wait", { timeout_s: 1.5 }],
      ["wait", { cmd: "ls" }],
    ]);
    for (const r of all) expect(errOf(r).code).toBe("request.invalid");
  });
});
