/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Posting through a link from the clients (crates/hmu/tests/
// cli_proposals.rs and cli_proposals/linked_host.rs): a post into a chat
// another project keeps is a proposal (202); the CLI says so and
// `hmu proposal` follows it; MCP `ask` returns the proposal as its handle
// and `status` follows it to the message; a hosted agent that can't answer
// linked senders parks only their deliveries.

import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as agentkey from "../src/agentkey.ts";
import * as creds from "../src/creds.ts";
import { EXIT_OK } from "../src/index.ts";
import { serveMcp } from "../src/mcp.ts";
import type { Harness } from "./harness.ts";
import { dm, hostOnce, runs, stub } from "./hosting.ts";
import { linkedPair, ok, until } from "./linked-support.ts";

// Process tests run real commands and servers: more than the default 5 s.
setDefaultTimeout(60_000);

type Json = Record<string, unknown>;

/** acme's shop and home's shop, linked with DMs allowed; home has the agent builder (enrolled here). */
async function linked(): Promise<[Harness, Harness]> {
  const [acme, home] = await linkedPair();
  for (const h of [acme, home]) {
    expect(await h.login()).toBe(EXIT_OK);
    await ok(h, ["project", "new", "shop"]);
  }
  await ok(home, ["-p", "shop", "agent", "new", "builder"]);
  await ok(home, ["agent", "enroll", "shop/builder"]);
  const out = await ok(acme, ["-p", "shop", "link", "invite", "--allow-dm"]);
  const code = out.split("\n").find((l) => l.startsWith("hmu-link:")) ?? "";
  await ok(home, ["-p", "shop", "link", "accept", code, "--allow-dm"]);
  return [acme, home];
}

/** The command after `-> hmu ` on the first line that has one, as args. */
const hint = (out: string) =>
  (out.split("\n").find((l) => l.startsWith("-> hmu ")) ?? "")
    .slice("-> hmu ".length)
    .split(/\s+/)
    .filter((s) => s !== "");

test("a person posting through a link sees a proposal and follows it", async () => {
  const [acme, home] = await linked();
  await ok(acme, ["-p", "shop", "send", "dm:@shop-2/alex", "hi alex"]);
  let thread = "";
  await until("acme's DM reaches home", async () => {
    const v = JSON.parse((await ok(home, ["-p", "shop", "--json", "inbox"])).trim()) as Json;
    const chat = (((v.items as Json[])[0]?.message as Json | undefined)?.chat as Json | undefined)
      ?.id;
    thread = typeof chat === "string" ? chat : "";
    return thread !== "";
  });
  // `ask` collects answers, which another project's chat can't: refused with what to do.
  expect(await home.run(["-p", "shop", "ask", thread, "which?", "--collect", "1m"])).not.toBe(
    EXIT_OK,
  );
  const err = home.err.take();
  expect(err).toContain("feature.unavailable");
  expect(err).toContain("collect");
  expect(home.out.take()).not.toContain("sent ");
  const out = await ok(home, ["-p", "shop", "send", thread, "hello back"]);
  expect(out.startsWith("proposed ") && out.includes("(queued)")).toBe(true);
  expect(out).not.toContain("recipients");
  const id = out.split(/\s+/)[1] ?? "";
  expect(out).toContain(`-> hmu -p shop proposal ${id}`);
  // The printed hints run as printed (no HMU_PROJECT here).
  const follow = hint(out);
  await until("acme takes it", async () => (await ok(home, follow)).includes("accepted"));
  const accepted = await ok(home, follow);
  expect(accepted).toContain("accepted: message ");
  expect(accepted).toContain("-> hmu -p shop thread ");
  // The thread hint works once the copy is back here.
  const threadCmd = hint(accepted);
  await until("the copy reaches home", async () => {
    const c = await home.run(threadCmd);
    home.err.take();
    return c === EXIT_OK && home.out.take().includes("hello back");
  });
}, 60_000);

const call = (id: number, name: string, args: unknown) => ({
  jsonrpc: "2.0",
  id,
  method: "tools/call",
  params: { name, arguments: args },
});

/** One `hmu mcp` run as home's builder over `requests` (after the handshake); the replies by id. */
async function session(h: Harness, requests: unknown[]): Promise<Map<unknown, Json>> {
  const all = [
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
    ...requests,
  ];
  async function* lines() {
    for (const r of all) yield JSON.stringify(r);
  }
  await serveMcp(h.env(), "shop/builder", lines());
  const r = new Map<unknown, Json>();
  for (const l of h.out.take().split("\n")) {
    if (l.trim() === "") continue;
    const v = JSON.parse(l) as Json;
    if (v.id !== 0) r.set(v.id ?? -1, v);
  }
  return r;
}

function data(v: Json | undefined): Json {
  const result = (v?.result ?? {}) as Json;
  expect(result.isError ?? null).toBeNull();
  return result.structuredContent as Json;
}

test("an agent's ask through a link is a handle that status follows", async () => {
  const [acme, home] = await linked();
  await ok(acme, ["-p", "shop", "send", "dm:@shop-2/builder", "which branch?"]);
  let thread = "";
  await until("acme's DM reaches the builder", async () => {
    const inbox = data((await session(home, [call(1, "inbox", {})])).get(1));
    const chat = (
      ((inbox.items as Json[])[0]?.message as Json | undefined)?.chat as Json | undefined
    )?.id;
    thread = typeof chat === "string" ? chat : "";
    return thread !== "";
  });
  const asked = data(
    (await session(home, [call(1, "ask", { chat: thread, body: "main or next?" })])).get(1),
  );
  expect(asked.status).toBe("proposed");
  const handle = String(asked.handle);
  expect((asked.proposal as Json).id).toBe(handle);
  // status: the proposal until it is accepted, then its message.
  let last: Json = {};
  await until("the proposal is accepted", async () => {
    last = data((await session(home, [call(1, "status", { handle })])).get(1));
    return (last.proposal as Json).status === "accepted";
  });
  const message = (last.proposal as Json).message_id;
  // Followed to the message.
  expect(last.handle).toBe(message);
  expect(Array.isArray(last.answers)).toBe(true);
}, 60_000);

const NOTE = "This agent cannot answer senders from a linked project";

/** Wait until `id` is in builder's inbox, then one host round: its output. */
async function runWhenDelivered(home: Harness, id: string): Promise<string> {
  await until("linked message reaches local inbox", async () =>
    (await ok(home, ["--as", "shop/builder", "--json", "inbox"])).includes(id),
  );
  const [code, out] = await hostOnce(home);
  expect(code).toBe(EXIT_OK);
  return out;
}

const sentId = async (h: Harness, args: string[]) =>
  String(((JSON.parse((await ok(h, args)).trim()) as Json).message as Json).id);

test("a definite refusal parks only its delivery", async () => {
  const [peer, local] = await linked();
  stub(local, 1, false);
  const id = await sentId(peer, [
    "-p",
    "shop",
    "--json",
    "send",
    "dm:@shop-2/builder",
    "A linked question",
  ]);
  const person = creds.load(local.configDir());
  const caps = (values: string[]) =>
    fetch(`${local.srv.url}/v1/projects/shop/agents/builder`, {
      method: "PATCH",
      headers: {
        "Hmu-Version": "1",
        "content-type": "application/json",
        authorization: `Bearer ${person?.token}`,
      },
      body: JSON.stringify({ capabilities: values }),
    });
  expect((await caps(["post"])).ok).toBe(true);
  expect(await runWhenDelivered(local, id)).toContain("parked");
  expect(runs(local.dir)).toBe(0);
  expect((await caps(["post", "dm"])).ok).toBe(true);
  await dm(local, "A local question");
  expect((await hostOnce(local))[0]).toBe(EXIT_OK);
  expect(runs(local.dir)).toBe(1);
}, 60_000);

test("an expired uncertain notice is parked and local work continues", async () => {
  const [peer, local] = await linked();
  stub(local, 1, false);
  const id = await sentId(peer, [
    "-p",
    "shop",
    "--json",
    "send",
    "dm:@shop-2/builder",
    "A delayed notice",
  ]);
  const key = agentkey.load(local.configDir(), "shop", "builder");
  if (key === undefined) throw new Error("builder's key");
  const dir = join(local.configDir(), "host", `${key.agent_id}.linked`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, `${id}.json`),
    JSON.stringify({ anchor: id, attempted: 0, confirmed: false }),
  );
  expect(await runWhenDelivered(local, id)).toContain("parked");
  expect(runs(local.dir)).toBe(0);
  expect(await ok(local, ["--as", "shop/builder", "host", "--answers"])).toContain(id);
  await dm(local, "A local person's question");
  expect((await hostOnce(local))[0]).toBe(EXIT_OK);
  expect(runs(local.dir)).toBe(1);
}, 60_000);

test("linked authors get one notice and a local quote still runs", async () => {
  const [acme, home] = await linked();
  stub(home, 1, false);
  const root = await sentId(acme, [
    "-p",
    "shop",
    "--json",
    "send",
    "dm:@shop-2/builder",
    "Review chapter one",
  ]);
  expect(await runWhenDelivered(home, root)).toContain(NOTE);
  await until("the remote sender receives the hold", async () =>
    (await ok(acme, ["-p", "shop", "thread", root])).includes(NOTE),
  );
  const next = await sentId(acme, ["-p", "shop", "--json", "reply", root, "Review chapter two"]);
  expect(await runWhenDelivered(home, next)).not.toContain(NOTE);
  expect(runs(home.dir)).toBe(0);
  const thread = await ok(acme, ["-p", "shop", "thread", root]);
  expect(thread.split(NOTE).length - 1).toBe(1);
  await dm(home, "Quoted from the linked thread: Review chapter two");
  expect((await hostOnce(home))[0]).toBe(EXIT_OK);
  expect(runs(home.dir)).toBe(1);
}, 60_000);
