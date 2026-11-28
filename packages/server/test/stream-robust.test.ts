/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Stream edge cases (hitmeup-server tests/stream_robust.rs): credentials
// ending under an open socket, one frame per event, backlogs over a page,
// round-tripping subscription names, and projects joined while streaming.

import { expect, test } from "bun:test";
import { ulid } from "@hitmeup/proto";
import { sendMessage } from "@hitmeup/store/src/project/messages.ts";
import { principalByName } from "@hitmeup/store/src/project/principals.ts";
import { accountById } from "@hitmeup/store/src/server/accounts.ts";
import { getProjectDb } from "../src/projects.ts";
import { call, type Json, ok, team } from "./team.ts";
import { closed, connect, control, open, recv, silent, subscribe, type Ws } from "./ws.ts";

const wakeBob = (body: string) => ({ chat: "#ops", body: `${body} %developer` });
const data = (f: Json) => f.data as Json;

test("revoking the device closes its stream", async () => {
  const t = await team();
  const bob = await connect(t.srv, t.bob);
  await subscribe(bob, ["inbox", "project:shop"]);
  // A second device of bob's revokes the first.
  const other = t.srv.cliToken(t.accounts[0] ?? "");
  const first = ((await ok(t.get(t.bob, "/v1/me"))).device as Json).id;
  expect(
    (await call(t.srv, "DELETE", `/v1/me/devices/${String(first)}`, other)).status,
  ).toBeLessThan(300);
  expect(((await recv(bob)).error as Json).code).toBe("auth.invalid");
  await t.sent(t.alex, wakeBob("after revoke"));
  await closed(bob);
});

test("browser logout and expiry close the stream", async () => {
  const t = await team();
  const out = t.srv.browserLogin(t.accounts[0] ?? "", "full");
  const first = await open(t.srv, out);
  if (typeof first === "number") throw new Error(`refused ${first}`);
  await subscribe(first, ["inbox"]);
  const r = await t.srv.send("/v1/auth/logout", {
    method: "POST",
    headers: { "Hmu-Version": "1", cookie: out.cookie, "hmu-csrf": out.csrf },
  });
  expect(r.status).toBe(204);
  expect(((await recv(first)).error as Json).code).toBe("auth.invalid");
  await closed(first);

  const b = t.srv.browserLogin(t.accounts[0] ?? "", "full");
  const ws = await open(t.srv, b);
  if (typeof ws === "number") throw new Error(`refused ${ws}`);
  await subscribe(ws, ["inbox"]);
  // Expiry: the next thing the stream does finds the session gone.
  t.srv.clock.advance(25 * 60 * 60 * 1000);
  const e = await control(ws, { subscribe: ["inbox"] });
  expect((e.error as Json).code).toBe("auth.invalid");
  await closed(ws);
});

test("a message and its notice are one frame", async () => {
  const t = await team();
  let bob: Ws = await connect(t.srv, t.bob);
  await subscribe(bob, ["inbox", "project:shop"]);
  const sent = await t.sent(t.alex, wakeBob("deploy?"));
  const f = await recv(bob);
  expect(f.type).toBe("message.created");
  expect((f.notice as Json).message_id).toBe((sent.message as Json).id);
  await silent(bob);
  // Handling that one frame handles the whole event: resuming from its cursor misses nothing and repeats nothing.
  bob.socket.close();
  bob = await connect(t.srv, t.bob, String(f.cursor));
  await subscribe(bob, ["inbox", "project:shop"]);
  await silent(bob);
});

test("a backlog over one page drains without new commits", async () => {
  const t = await team();
  let bob = await connect(t.srv, t.bob);
  await subscribe(bob, ["project:shop"]);
  await t.sent(t.alex, { chat: "#*", body: "start" });
  const cursor = String((await recv(bob)).cursor);
  bob.socket.close();
  // 250 messages straight into the store (2.5 pages), no hub signal.
  const pdb = getProjectDb(t.srv.state.projects, t.pid);
  const alex = principalByName(pdb, "alex")?.id ?? "";
  for (let i = 0; i < 250; i++) {
    const id = ulid();
    sendMessage(
      pdb,
      {
        id,
        chat_kind: "group",
        chat_id: t.pid,
        thread_id: id,
        reply_to: null,
        sender_id: alex,
        kind: "text",
        body: `b${i}`,
        selectors: "{}",
        refs: null,
        hops: 0,
        priority: "normal",
        deliver_by: null,
        created_at: t.srv.clock.nowMs(),
        session_id: null,
        attachments: [],
        expires_at: null,
        collect_until: null,
        remote_targets: [],
        directory: null,
        authority: null,
      },
      [],
      [],
    );
  }
  bob = await connect(t.srv, t.bob, cursor);
  await subscribe(bob, ["project:shop"]);
  for (let i = 0; i < 250; i++) expect(data(await recv(bob)).body).toBe(`b${i}`);
  await silent(bob);
});

test("acked names round-trip, and DMs are authorized", async () => {
  const t = await team();
  const dm = await t.sent(t.alex, { chat: "dm:@bob", body: "psst" });
  const dmId = String(((dm.message as Json).chat as Json).id);
  const bob = await connect(t.srv, t.bob);
  const names = (await subscribe(bob, ["chat:shop/#ops", `chat:shop/${dmId}`]))
    .subscriptions as string[];
  expect(names.length).toBe(2);
  expect((await control(bob, { unsubscribe: names })).subscriptions).toEqual([]);
  // The acked names are valid for subscribe too.
  expect((await control(bob, { subscribe: names })).subscriptions).toEqual(names);
  // carol can't follow a DM she isn't in, by any spelling.
  const carol = await connect(t.srv, t.carol);
  for (const name of [`chat:shop/${dmId}`, `chat:${t.pid}/dm:${dmId}`]) {
    expect(((await subscribe(carol, [name])).error as Json).code).toBe("address.not_found");
  }
});

test("a project joined while streaming starts at the join", async () => {
  const t = await team();
  const bob = await connect(t.srv, t.bob);
  await subscribe(bob, ["inbox"]);
  const lab = await ok(call(t.srv, "POST", "/v1/projects", t.alex, { name: "lab" }));
  const account = accountById(t.srv.db, t.accounts[0] ?? "");
  if (account === null) throw new Error("no bob");
  t.srv.addProjectMember(String(lab.id), account, "member");
  // The first event bob's stream sees from lab is this one.
  const sent = await ok(
    call(t.srv, "POST", "/v1/projects/lab/messages", t.alex, { chat: "dm:@bob", body: "welcome" }),
  );
  const n = await recv(bob);
  expect([n.type, data(n).message_id, n.project_id]).toEqual([
    "notice",
    (sent.message as Json).id,
    lab.id,
  ]);
});
