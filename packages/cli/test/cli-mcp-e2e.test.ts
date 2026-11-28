/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `hmu mcp` against a real server (crates/hmu/tests/cli_mcp.rs): an MCP
// client talks JSON-RPC on stdio and works as the agent: the handshake, the
// tool list, the inbox → read → reply → ack round trip, ask and status,
// refusals as tool errors, and recovery when the session ends under it.

import { expect, setDefaultTimeout, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { closeDue } from "@hitmeup/server/src/routes/collections.ts";
import * as creds from "../src/creds.ts";
import { EXIT_AUTH } from "../src/index.ts";
import { serveMcp } from "../src/mcp.ts";
import type { Harness } from "./harness.ts";
import { ok, shop } from "./hosting.ts";

// Process tests run real commands and servers: more than the default 5 s.
setDefaultTimeout(60_000);

type Json = Record<string, unknown>;
type Replies = Map<unknown, Json>;

const call = (id: number, name: string, args: unknown) => ({
  jsonrpc: "2.0",
  id,
  method: "tools/call",
  params: { name, arguments: args },
});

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
const INITIALIZED = { jsonrpc: "2.0", method: "notifications/initialized" };

async function* lines(items: unknown[]): AsyncIterable<string> {
  for (const i of items) yield typeof i === "string" ? i : JSON.stringify(i);
}

/** The replies in `out`, by id (-1 for a null one). */
function byId(out: string): Replies {
  const r: Replies = new Map();
  for (const l of out.split("\n")) {
    if (l.trim() === "") continue;
    const v = JSON.parse(l) as Json;
    r.set(v.id ?? -1, v);
  }
  return r;
}

/** One `hmu mcp` run over exactly `requests` (no handshake added). */
async function raw(h: Harness, requests: unknown[]): Promise<Replies> {
  await serveMcp(h.env(), "shop/builder", lines(requests));
  return byId(h.out.take());
}

/** One `hmu mcp` run over `requests`, after the handshake; the replies by id. */
async function session(h: Harness, requests: unknown[]): Promise<Replies> {
  const r = await raw(h, [INIT, INITIALIZED, ...requests]);
  r.delete(0);
  return r;
}

const reply = (r: Replies, id: unknown) => {
  const v = r.get(id);
  if (v === undefined) throw new Error(`no reply ${String(id)}`);
  return v;
};
const result = (v: Json) => v.result as Json;
/** The JSON a tool returned (its structured content). */
function data(v: Json): Json {
  expect(result(v).isError ?? null).toBeNull();
  return result(v).structuredContent as Json;
}
/** A tool error's error body. */
function toolErr(v: Json): Json {
  expect(result(v).isError).toBe(true);
  const text = String(((result(v).content as Json[])[0] as Json).text);
  return (JSON.parse(text) as Json).error as Json;
}
const errCode = (v: Json) => (v.error as Json).code;

/** alex wakes builder with a DM; its id. */
async function wakeBuilder(h: Harness, body: string): Promise<string> {
  const out = await ok(h, ["-p", "shop", "--json", "send", "dm:@builder", "@builder", body]);
  return String(((JSON.parse(out.trim()) as Json).message as Json).id);
}

const closeAll = (h: Harness) =>
  closeDue(h.srv.state.db, h.srv.state.projects, h.srv.state.hub, h.clock.nowMs(), 1000);

/** A running `hmu mcp`: requests go in one at a time, so the test can act between them. */
class Live {
  private queue: string[] = [];
  private wake: (() => void) | null = null;
  private closed = false;
  private seen = "";
  private next = 100;
  readonly done: Promise<number | null>;

  constructor(private h: Harness) {
    const self = this;
    async function* input(): AsyncIterable<string> {
      for (;;) {
        const l = self.queue.shift();
        if (l !== undefined) yield l;
        else if (self.closed) return;
        else {
          await new Promise<void>((w) => {
            self.wake = w;
          });
        }
      }
    }
    this.done = serveMcp(h.env(), "shop/builder", input()).then(
      () => null,
      (e: { code?: number }) => e.code ?? -1,
    );
  }

  static async start(h: Harness): Promise<Live> {
    const l = new Live(h);
    l.send(INIT);
    await l.reply(0);
    l.send(INITIALIZED);
    return l;
  }

  send(v: unknown): void {
    this.queue.push(JSON.stringify(v));
    this.wake?.();
    this.wake = null;
  }

  close(): void {
    this.closed = true;
    this.wake?.();
  }

  async reply(id: number): Promise<Json> {
    for (let i = 0; i < 500; i++) {
      this.seen += this.h.out.take();
      const found = byId(this.seen).get(id);
      if (found !== undefined) return found;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(`no reply to ${id}: ${this.seen}`);
  }

  /** Call `tool`; its whole JSON-RPC reply. */
  call(tool: string, args: unknown): Promise<Json> {
    this.next += 1;
    this.send(call(this.next, tool, args));
    return this.reply(this.next);
  }
}

test("an MCP client works as the agent", async () => {
  const h = await shop();
  const r = await raw(h, [
    { ...INIT, id: 1 },
    INITIALIZED,
    { jsonrpc: "2.0", id: 2, method: "tools/list" },
    call(3, "whoami", {}),
    call(4, "send", { chat: "dm:@alex", body: "build 812 is green" }),
    { jsonrpc: "2.0", id: 5, method: "ping" },
  ]);
  // A notification gets no reply.
  expect(r.size).toBe(5);
  const init = result(reply(r, 1));
  expect([init.protocolVersion, (init.serverInfo as Json).name]).toEqual(["2025-06-18", "hmu"]);
  expect(String(init.instructions)).toContain("@shop/builder");
  const tools = ((result(reply(r, 2)).tools as Json[]) ?? []).map((t) => t.name);
  for (const t of [
    "inbox",
    "read",
    "reply",
    "ack",
    "send",
    "ask",
    "status",
    "take",
    "chat",
    "thread",
  ]) {
    expect(tools).toContain(t);
  }
  expect(data(reply(r, 3)).agent).toBe("shop/builder");
  expect(((data(reply(r, 4)).message as Json).from as Json).name).toBe("builder");
  expect(result(reply(r, 5))).toEqual({});
  // alex sees it, answers; the agent's round trip: inbox → read → reply → ack.
  const v = JSON.parse((await ok(h, ["-p", "shop", "--json", "inbox"])).trim()) as Json;
  const dm = String(((((v.items as Json[])[0] as Json).message as Json).chat as Json).id);
  await ok(h, ["-p", "shop", "send", dm, "@builder", "great, now arm64?"]);
  const i = await session(h, [call(1, "inbox", { wake_only: true })]);
  const item = (data(reply(i, 1)).items as Json[])[0] as Json;
  expect((item.message as Json).body).toBe("@builder great, now arm64?");
  const id = String((item.message as Json).id);
  const s = await session(h, [
    call(1, "read", { id }),
    call(2, "reply", { id, body: "on it" }),
    call(3, "ack", { ids: [id] }),
    call(4, "inbox", {}),
  ]);
  expect(data(reply(s, 1)).body).toBe("@builder great, now arm64?");
  expect((data(reply(s, 2)).message as Json).reply_to).toBe(id);
  expect(((data(reply(s, 3)).items as Json[])[0] as Json).state).toBe("acked");
  expect(data(reply(s, 4)).items).toEqual([]);
});

test("ask returns at once and status shows the answers", async () => {
  const h = await shop();
  const ask = call(1, "ask", { chat: "dm:@alex", body: "which branch?", key: "ask-1" });
  const r = await session(h, [ask]);
  const handle = String(data(reply(r, 1)).handle);
  expect(data(reply(r, 1)).status).toBe("pending");
  // A retry with the same key doesn't ask twice.
  expect(data(reply(await session(h, [ask]), 1)).handle).toBe(handle);
  await ok(h, ["-p", "shop", "reply", handle, "main"]);
  const st = data(reply(await session(h, [call(1, "status", { handle })]), 1));
  const answers = st.answers as Json[];
  expect([answers.length, answers[0]?.body]).toEqual([1, "main"]);
  expect((((st.deliveries as Json[])[0] as Json).recipient as Json).name).toBe("alex");
});

test("refusals are tool errors and bad requests are protocol errors", async () => {
  const h = await shop();
  const r = await session(h, [
    call(1, "send", { chat: "#*", body: "everyone" }),
    call(2, "read", {}),
    call(3, "fly", {}),
    { jsonrpc: "2.0", id: 4, method: "resources/list" },
  ]);
  const e = toolErr(reply(r, 1));
  expect(e.code).toBe("scope.forbidden");
  expect(String(e.hint)).toContain("broadcast");
  expect(toolErr(reply(r, 2)).code).toBe("request.invalid");
  // An unknown tool is a protocol error.
  expect(errCode(reply(r, 3))).toBe(-32602);
  expect(errCode(reply(r, 4))).toBe(-32601);
  // Not JSON at all.
  const bad = await raw(h, ["{oops"]);
  expect(errCode(reply(bad, -1))).toBe(-32700);
});

test("two MCP processes are two holders", async () => {
  const h = await shop();
  const id = await wakeBuilder(h, "deploy 812?");
  const run = () => session(h, [call(1, "whoami", {}), call(2, "take", { id })]);
  const a = await run();
  const b = await run();
  const [sa, sb] = [data(reply(a, 1)).session_id, data(reply(b, 1)).session_id];
  expect(typeof sa === "string" && sa !== sb).toBe(true);
  data(reply(a, 2));
  // Only one take wins.
  expect(result(reply(b, 2)).isError).toBe(true);
});

test("a long-running server keeps its session and its leases", async () => {
  const h = await shop();
  const l = await Live.start(h);
  const sid = data(await l.call("whoami", {})).session_id;
  // Minute 13 of a 15-minute token: the call renews first, same session.
  h.clock.advance(13 * 60_000);
  const id = await wakeBuilder(h, "rebuild arm64");
  data(await l.call("take", { id }));
  expect(data(await l.call("whoami", {})).session_id).toBe(sid);
  // Past the first token's end: still the same session, still the holder.
  h.clock.advance(3 * 60_000);
  const inbox = data(await l.call("inbox", {}));
  expect(((inbox.items as Json[])[0] as Json).taken_by).toBe(sid);
  expect(data(await l.call("whoami", {})).session_id).toBe(sid);
  l.close();
  expect(await l.done).toBeNull();
});

test("a session that ends is recovered and a lost agent says why", async () => {
  const h = await shop();
  const l = await Live.start(h);
  data(await l.call("inbox", {}));
  const sid = data(await l.call("whoami", {})).session_id;
  // Pause and resume end the session under the server.
  await ok(h, ["-p", "shop", "agent", "pause", "builder"]);
  await ok(h, ["-p", "shop", "agent", "resume", "builder"]);
  data(await l.call("inbox", {}));
  expect(data(await l.call("whoami", {})).session_id).not.toBe(sid);
  // Paused for good: the call fails with the real reason, not a usage error.
  await ok(h, ["-p", "shop", "agent", "pause", "builder"]);
  const e = toolErr(await l.call("inbox", {}));
  expect(String(e.code).startsWith("auth.")).toBe(true);
  // ... and then the server ends, exit 3.
  expect(await l.done).toBe(EXIT_AUTH);
  // An agent that can't sign in at all fails the server at start.
  const fails = await serveMcp(h.env(), "shop/builder", lines([call(1, "inbox", {})])).then(
    () => null,
    (x: { code?: number }) => x.code ?? -1,
  );
  expect(fails).toBe(EXIT_AUTH);
});

test("a bad call changes nothing", async () => {
  const h = await shop();
  const id = await wakeBuilder(h, "check the logs");
  const r = await session(h, [
    call(1, "ack", { ids: [id, 42] }),
    call(2, "ask", { chat: "dm:@alex", body: "x", priority: "urgent" }),
    call(3, "inbox", { limit: "ten" }),
    call(4, "inbox", {}),
  ]);
  for (const n of [1, 2, 3]) expect([n, result(reply(r, n)).isError]).toEqual([n, true]);
  // Still unacked.
  const items = data(reply(r, 4)).items as Json[];
  expect(items.some((d) => (d.message as Json).id === id)).toBe(true);
});

test("the lifecycle and the envelope are enforced", async () => {
  const h = await shop();
  const r = await raw(h, [
    call(1, "whoami", {}),
    { jsonrpc: "2.0", id: 2, method: "ping" },
    { jsonrpc: "1.0", id: 3, method: "ping" },
    { jsonrpc: "2.0", id: null, method: "ping" },
  ]);
  // Tools only after initialize.
  expect(errCode(reply(r, 1))).toBe(-32002);
  expect(result(reply(r, 2))).toEqual({});
  expect(errCode(reply(r, 3))).toBe(-32600);
  // A null id is invalid.
  expect(errCode(reply(r, -1))).toBe(-32600);
  // Initialized but no `initialized` notification yet: still no tools.
  expect(errCode(reply(await raw(h, [INIT, call(1, "whoami", {})]), 1))).toBe(-32002);
  expect(errCode(reply(await raw(h, ["[1,2]"]), -1))).toBe(-32600);
});

test("retired items are history, not work", async () => {
  const h = await shop();
  // builder is woken in #ci; its owner leaves #ci (its work there is retired) and comes back.
  await ok(h, ["-p", "shop", "group", "new", "ci", "--members", "@builder"]);
  const out = await ok(h, ["-p", "shop", "--json", "send", "#ci", "@builder", "rerun", "it"]);
  const id = ((JSON.parse(out.trim()) as Json).message as Json).id;
  const token = creds.load(h.configDir())?.token ?? "";
  const r = await fetch(`${h.srv.url}/v1/projects/shop/groups/ci/members/alex`, {
    method: "DELETE",
    headers: { "Hmu-Version": "1", authorization: `Bearer ${token}` },
  });
  expect(r.ok).toBe(true);
  await ok(h, ["-p", "shop", "group", "add", "ci", "@alex", "--role", "admin"]);
  const v = data(reply(await session(h, [call(1, "inbox", { wake_only: true })]), 1));
  expect(v.items).toEqual([]);
  expect((((v.history as Json[])[0] as Json).message as Json).id).toBe(id);
});

test("an agent attaches and reads files", async () => {
  const h = await shop();
  const path = join(h.dir, "build.log");
  writeFileSync(path, "error: linker flag\n");
  const sent = data(
    reply(
      await session(h, [
        call(1, "send", { chat: "dm:@alex", body: "Build failed; log attached.", files: [path] }),
      ]),
      1,
    ),
  );
  const m = sent.message as Json;
  expect(((m.attachments as Json[])[0] as Json).name).toBe("build.log");
  const r = await session(h, [
    call(1, "read_file", { id: m.id, name: "build.log" }),
    call(2, "read_file", { id: m.id, name: "missing.log" }),
  ]);
  expect(data(reply(r, 1)).text).toBe("error: linker flag\n");
  expect(result(reply(r, 2)).isError).toBe(true);
});

test("ask with collect brings back one result", async () => {
  const h = await shop();
  const r = await session(h, [
    call(1, "ask", { chat: "dm:@alex", body: "ready to ship?", collect: "2m" }),
  ]);
  const asked = data(reply(r, 1));
  const handle = String(asked.handle);
  expect(typeof (asked.collect as Json).closes_at).toBe("string");
  await ok(h, ["-p", "shop", "reply", handle, "yes"]);
  h.clock.advance(2 * 60_000 + 1);
  expect(closeAll(h)).toBe(1);
  const c = data(reply(await session(h, [call(1, "status", { handle })]), 1)).collection as Json;
  expect(c.summary).toEqual({ answered: 1, no_answer: 0, unseen: 0, not_delivered: 0 });
  expect((((c.respondents as Json[])[0] as Json).answer as Json).body).toBe("yes");
  // The digest is in the agent's inbox.
  const items = data(reply(await session(h, [call(1, "inbox", { wake_only: true })]), 1))
    .items as Json[];
  const want = "1 answered, 0 no answer, 0 unseen, 0 not delivered.";
  expect(items.some((d) => d.reason === "digest" && (d.message as Json).body === want)).toBe(true);
});

test("ask by selector wakes the agents of a group", async () => {
  const h = await shop();
  await ok(h, ["-p", "shop", "group", "new", "ops", "--members", "@builder"]);
  // The documented form: no @names in the body.
  const out = await ok(h, [
    "-p",
    "shop",
    "ask",
    "#ops:agents",
    "Current",
    "work",
    "and",
    "ETA?",
    "--collect",
    "2m",
  ]);
  expect(out).toContain("woke @builder");
  // The digest, read later, points to the results.
  h.clock.advance(2 * 60_000 + 1);
  closeAll(h);
  const v = JSON.parse((await ok(h, ["-p", "shop", "--json", "inbox"])).trim()) as Json;
  const digest = String(
    ((v.items as Json[]).find((d) => d.reason === "digest")?.message as Json).id,
  );
  expect(await ok(h, ["-p", "shop", "read", digest])).toContain(`-> hmu -p shop results ${digest}`);
  expect(await ok(h, ["-p", "shop", "results", digest])).toContain(
    "0 answered, 0 no answer, 1 unseen",
  );
});

test("ids are strings or integers and empty objects are invalid", async () => {
  const h = await shop();
  for (const bad of [{ jsonrpc: "2.0", id: 1.5, method: "ping" }, {}, { jsonrpc: "2.0" }]) {
    expect([bad, errCode(reply(await raw(h, [bad]), -1))]).toEqual([bad, -32600]);
  }
  // A client's reply to us is no request: nothing comes back.
  expect((await raw(h, [{ jsonrpc: "2.0", id: 9, result: {} }])).size).toBe(0);
  // initialize must carry its required params.
  const r = await raw(h, [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
    {
      jsonrpc: "2.0",
      id: 2,
      method: "initialize",
      params: { protocolVersion: "2025-11-25", capabilities: {} },
    },
  ]);
  expect(errCode(reply(r, 1))).toBe(-32602);
  // clientInfo is required.
  expect(errCode(reply(r, 2))).toBe(-32602);
});

test("send and reply carry the declared language", async () => {
  const h = await shop();
  const token = creds.load(h.configDir())?.token ?? "";
  const style = await fetch(`${h.srv.url}/v1/projects/shop/style`, {
    method: "PUT",
    headers: {
      "Hmu-Version": "1",
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ mode: "ste-strict", max_words: 5 }),
  });
  expect(style.ok).toBe(true);
  const long = "one two three four five six seven eight.";
  const r = await session(h, [
    call(1, "send", { chat: "dm:@alex", body: long, lang: "en" }),
    call(2, "send", { chat: "dm:@alex", body: long, lang: "es" }),
    call(3, "ask", { chat: "dm:@alex", body: long, lang: "en-GB" }),
  ]);
  expect(toolErr(reply(r, 1)).code).toBe("style.sentence_too_long");
  const warned = data(reply(r, 2));
  expect(((warned.warnings as Json[])[0] as Json).code).toBe("style.sentence_too_long");
  expect(result(reply(r, 3)).isError).toBe(true);
  // A reply passes it too.
  const id = (warned.message as Json).id;
  const s = await session(h, [
    call(1, "reply", { id, body: long, lang: "en" }),
    call(2, "reply", { id, body: long }),
  ]);
  expect(result(reply(s, 1)).isError).toBe(true);
  expect(((data(reply(s, 2)).warnings as Json[])[0] as Json).code).toBe("style.sentence_too_long");
});

test("status pages through a large collection", async () => {
  const h = await shop();
  const token = creds.load(h.configDir())?.token ?? "";
  const post = (path: string, body: unknown) =>
    fetch(`${h.srv.url}${path}`, {
      method: "POST",
      headers: {
        "Hmu-Version": "1",
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(body),
    });
  for (let i = 1; i <= 101; i++)
    expect((await post("/v1/projects/shop/agents", { name: `r${i}` })).ok).toBe(true);
  const q = await post("/v1/projects/shop/messages", {
    chat: "#*",
    body: "is your build green?",
    wake: "all",
    collect: "5m",
  });
  expect(q.ok).toBe(true);
  const handle = String((((await q.json()) as Json).message as Json).id);
  const seen = new Set<string>();
  let after: string | null = null;
  for (let page = 0; ; page++) {
    expect(page < 5).toBe(true);
    const args: Json = after === null ? { handle } : { handle, after };
    const v = data(reply(await session(h, [call(1, "status", args)]), 1));
    const col = v.collection as Json;
    for (const s of col.respondents as Json[]) {
      const name = String((s.principal as Json).name);
      expect(seen.has(name)).toBe(false);
      seen.add(name);
    }
    // The first page has the thread; later pages only the collection.
    expect(Array.isArray(v.answers)).toBe(page === 0);
    if (typeof col.next !== "string") break;
    after = col.next;
  }
  // builder and the 101 agents, everyone woken but alex.
  expect([seen.size, seen.has("r101"), seen.has("builder")]).toEqual([102, true, true]);
});
