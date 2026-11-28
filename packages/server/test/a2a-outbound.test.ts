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
// tests/a2a_outbound.rs): server A registers B's exposed agent (its card,
// with B's credential); a member of A DMs it; A's worker sends the request
// to B's gateway, B's agent answers final, A's worker follows the task and
// the answer arrives in A's DM, replying to the request and waking its
// sender. A refusal fails the request and says so in the DM; only owners and
// admins register; a revoked remote takes nothing; a group DM with it is
// refused.

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { projectPath } from "../src/projects.ts";
import { answers, entry, until } from "./a2a-stub.ts";
import { agent, token } from "./agent.ts";
import { fedTeam } from "./fed-support.ts";
import { call, type Json, ok, type Team } from "./team.ts";

interface Fx {
  a: Team;
  b: Team;
  builder: string;
}

/** B's builder, exposed to B's peer acme; A registers it as `bbot`. */
async function fx(): Promise<Fx> {
  const [a, b] = [await fedTeam(), await fedTeam()];
  const dev = await agent(b, b.bob, "builder", 1);
  const builder = await token(b.srv, dev);
  const v = await ok(call(b.srv, "POST", "/v1/projects/shop/a2a-peers", b.alex, { name: "acme" }));
  await ok(call(b.srv, "PUT", "/v1/projects/shop/agents/builder/a2a/acme", b.bob));
  const card = `${b.srv.state.config.public_url}/a2a/${b.pid}/${dev.agent_id}/.well-known/agent-card.json`;
  const reg = { name: "bbot", url: card, token: v.token };
  // Members don't register.
  expect((await call(a.srv, "POST", "/v1/projects/shop/a2a-remotes", a.bob, reg)).status).toBe(403);
  const r = await ok(call(a.srv, "POST", "/v1/projects/shop/a2a-remotes", a.alex, reg));
  expect(String(r.endpoint).endsWith(`/a2a/${b.pid}/${dev.agent_id}`)).toBe(true);
  expect([r.has_token, "token" in r]).toEqual([true, false]);
  return { a, b, builder };
}

test("a member asks a remote agent and its final answer comes back", async () => {
  const f = await fx();
  const request = String(
    ((await f.a.sent(f.a.alex, { chat: "dm:@bbot", body: "build main" })).message as Json).id,
  );
  // B's builder gets it, through B's gateway; A has it accepted.
  let theirs = "";
  await until(f.a, 0, "the request reaches B's builder", async () => {
    const it = (await f.b.inbox(f.builder, "")).find(
      (i) => (i.message as Json).body === "build main",
    );
    theirs = it === undefined ? "" : String((it.message as Json).id);
    return theirs !== "" && entry(f.a, request).state === "accepted";
  });
  // B's builder answers final; A follows the task (its clock moves).
  const m = await ok(f.b.get(f.builder, `/v1/projects/shop/messages/${theirs}`));
  await ok(
    f.b.send(f.builder, {
      chat: (m.chat as Json).id,
      body: "main is built",
      request: { id: theirs, final: true },
    }),
  );
  await until(
    f.a,
    5_000,
    "the answer reaches alex",
    async () => (await answers(f.a, "bbot")).length > 0,
  );
  const got = (await answers(f.a, "bbot"))[0] as Json;
  const gm = got.message as Json;
  expect([gm.body, gm.reply_to, got.attention]).toEqual(["main is built", request, "wake"]);
  expect(entry(f.a, request).state).toBe("completed");
  // Sent once (the remote's messageId idempotency holds it either way).
  const c = new Database(projectPath(f.b.srv.state.projects, f.b.pid), { readonly: true });
  expect(c.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM a2a_tasks").get()?.n).toBe(1);
  c.close();
});

test("a refusal fails the request and says so", async () => {
  const f = await fx();
  // B ends the exposure: its gateway refuses A's credential.
  await ok(call(f.b.srv, "DELETE", "/v1/projects/shop/agents/builder/a2a/acme", f.b.bob));
  const request = String(
    ((await f.a.sent(f.a.alex, { chat: "dm:@bbot", body: "anyone?" })).message as Json).id,
  );
  await until(f.a, 0, "alex is told", async () => (await answers(f.a, "bbot")).length > 0);
  const n = (await answers(f.a, "bbot"))[0]?.message as Json;
  expect(n.kind).toBe("event");
  expect(String(n.body).startsWith("A2A: the request failed")).toBe(true);
  expect(entry(f.a, request).state).toBe("failed");
});

test("a revoked remote or a group DM takes nothing", async () => {
  const f = await fx();
  // A DM of three with the remote: refused, nothing queued.
  expect((await f.a.send(f.a.alex, { chat: "dm:@bbot,@bob", body: "all of us" })).status).toBe(403);
  // The list: owners and admins; then revoked by name.
  const list = await ok(f.a.get(f.a.alex, "/v1/projects/shop/a2a-remotes"));
  expect(((list.items as Json[])[0] as Json).name).toBe("bbot");
  expect((await f.a.get(f.a.bob, "/v1/projects/shop/a2a-remotes")).status).toBe(403);
  expect(
    (await call(f.a.srv, "DELETE", "/v1/projects/shop/a2a-remotes/bbot", f.a.alex)).status,
  ).toBe(204);
  // A revoked remote is no address.
  expect((await f.a.send(f.a.alex, { chat: "dm:@bbot", body: "still there?" })).status).toBe(404);
  // A card that is not one: refused at registration.
  const bad = { name: "nobody", url: `${f.b.srv.state.config.public_url}/healthz` };
  expect((await call(f.a.srv, "POST", "/v1/projects/shop/a2a-remotes", f.a.alex, bad)).status).toBe(
    400,
  );
});
