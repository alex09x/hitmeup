/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Outbound A2A between two real servers (hitmeup-server
// tests/a2a_outbound_across.rs): B's final answer with a file reaches A (A
// fetches B's signed URL with the credential registered for B); the hop
// count travels and B adds one; a file bigger than a receiver takes inline
// is refused when sent; an answer obeys the asking agent's wake policy; an
// agent removed while its task runs gets nothing.

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { message } from "@hitmeup/store/src/project/message-reads.ts";
import { INLINE_MAX } from "../src/a2a/parts.ts";
import { getProjectDb, projectPath } from "../src/projects.ts";
import { entry, until } from "./a2a-stub.ts";
import { agent, type Device, token } from "./agent.ts";
import { fedTeam } from "./fed-support.ts";
import { call, type Json, ok, type Team } from "./team.ts";

interface Fx {
  a: Team;
  b: Team;
  builder: string;
}

async function fx(): Promise<Fx> {
  const [a, b] = [await fedTeam(), await fedTeam()];
  const dev = await agent(b, b.bob, "builder", 1);
  const builder = await token(b.srv, dev);
  const v = await ok(call(b.srv, "POST", "/v1/projects/shop/a2a-peers", b.alex, { name: "acme" }));
  await ok(call(b.srv, "PUT", "/v1/projects/shop/agents/builder/a2a/acme", b.bob));
  const card = `${b.srv.state.config.public_url}/a2a/${b.pid}/${dev.agent_id}/.well-known/agent-card.json`;
  await ok(
    call(a.srv, "POST", "/v1/projects/shop/a2a-remotes", a.alex, {
      name: "bbot",
      url: card,
      token: v.token,
    }),
  );
  return { a, b, builder };
}

/** B's builder's request with `body` (A's worker running until it is there): its id. */
async function atB(f: Fx, body: string): Promise<string> {
  let id = "";
  await until(f.a, 0, "the request reaches B", async () => {
    const it = (await f.b.inbox(f.builder, "")).find((i) => (i.message as Json).body === body);
    id = it === undefined ? "" : String((it.message as Json).id);
    return id !== "";
  });
  return id;
}

/** B's builder answers request `id` finally, with `extra` fields. */
async function finishAtB(f: Fx, id: string, body: string, extra: Json = {}): Promise<void> {
  const m = await ok(f.b.get(f.builder, `/v1/projects/shop/messages/${id}`));
  await ok(
    f.b.send(f.builder, {
      chat: (m.chat as Json).id,
      body,
      request: { id, final: true },
      ...extra,
    }),
  );
}

async function upload(t: Team, who: string, bytes: Uint8Array): Promise<string> {
  const sha = createHash("sha256").update(bytes).digest("hex");
  const r = await t.srv.send(`/v1/projects/shop/blobs/${sha}`, {
    method: "PUT",
    headers: {
      "Hmu-Version": "1",
      authorization: `Bearer ${who}`,
      "content-length": String(bytes.length),
    },
    body: new Uint8Array(bytes),
  });
  expect(r.ok).toBe(true);
  return sha;
}

/** The first of `who`'s items (in any state) that `pick` takes. */
const itemOf = async (t: Team, who: string, pick: (i: Json) => boolean) =>
  (await t.inbox(who, "?all=true")).find(pick);

test("a final file and the hops come across", async () => {
  const f = await fx();
  await f.a.sent(f.a.alex, { chat: "dm:@bbot", body: "report please" });
  const theirs = await atB(f, "report please");
  // alex's 0, plus one at B.
  expect(message(getProjectDb(f.b.srv.state.projects, f.b.pid), theirs)?.hops).toBe(1);
  const sha = await upload(f.b, f.builder, new TextEncoder().encode("the report"));
  await finishAtB(f, theirs, "here", { attachments: [{ name: "report.txt", sha256: sha }] });
  const fromBbot = (i: Json) => ((i.message as Json).from as Json).name === "bbot";
  await until(
    f.a,
    5_000,
    "the answer reaches alex",
    async () => (await itemOf(f.a, f.a.alex, fromBbot)) !== undefined,
  );
  const got = (await itemOf(f.a, f.a.alex, fromBbot))?.message as Json;
  const att = (got.attachments as Json[])[0] as Json;
  expect(att.name).toBe("report.txt");
  expect(await (await f.a.get(f.a.alex, `/v1/projects/shop/blobs/${att.sha256}`)).text()).toBe(
    "the report",
  );
});

test("a file too big to go inline is refused when sent", async () => {
  const f = await fx();
  const sha = await upload(f.a, f.a.alex, new Uint8Array(INLINE_MAX + 1).fill(122));
  const body = { chat: "dm:@bbot", body: "big", attachments: [{ name: "big.bin", sha256: sha }] };
  const r = await f.a.send(f.a.alex, body);
  expect(r.status).toBe(400);
  expect(JSON.stringify(await r.json())).toContain("inline");
});

/** A's agent `name` (bob's, seed `seed`), signed in: [device, token]. */
async function asker(f: Fx, name: string, seed: number): Promise<[Device, string]> {
  const d = await agent(f.a, f.a.bob, name, seed);
  return [d, await token(f.a.srv, d)];
}

test("an answer obeys the asker's wake policy and a removed asker gets nothing", async () => {
  const f = await fx();
  const [, quiet] = await asker(f, "quiet", 2);
  await ok(
    call(f.a.srv, "PATCH", "/v1/projects/shop/agents/quiet", f.a.bob, { wake_from: ["owner"] }),
  );
  await f.a.sent(quiet, { chat: "dm:@bbot", body: "from quiet" });
  await finishAtB(f, await atB(f, "from quiet"), "done quietly");
  const isQuiet = (i: Json) => (i.message as Json).body === "done quietly";
  await until(
    f.a,
    5_000,
    "the answer reaches quiet",
    async () => (await itemOf(f.a, quiet, isQuiet)) !== undefined,
  );
  // Owner-only: the remote wakes no one.
  expect((await itemOf(f.a, quiet, isQuiet))?.attention).toBe("passive");
  // An asker removed while its task runs: the answer is not delivered.
  const [goneDev, gone] = await asker(f, "gone", 3);
  const request = String(
    ((await f.a.sent(gone, { chat: "dm:@bbot", body: "from gone" })).message as Json).id,
  );
  const theirs = await atB(f, "from gone");
  await ok(call(f.a.srv, "DELETE", `/v1/projects/shop/members/${goneDev.agent_id}`, f.a.alex));
  await finishAtB(f, theirs, "too late");
  await until(f.a, 5_000, "the entry ends", () => entry(f.a, request).state !== "accepted");
  const c = new Database(projectPath(f.a.srv.state.projects, f.a.pid), { readonly: true });
  expect(
    c.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM messages WHERE body='too late'").get()?.n,
  ).toBe(0);
  c.close();
});
