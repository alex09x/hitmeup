/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Credentials that end while a page of frames is being handed out, and
// projects joined while streaming with the clock running backwards
// (hitmeup-server tests/stream_auth.rs).

import { expect, test } from "bun:test";
import { ulid } from "@hitmeup/proto";
import { sendMessage } from "@hitmeup/store/src/project/messages.ts";
import { principalByName } from "@hitmeup/store/src/project/principals.ts";
import { accountById } from "@hitmeup/store/src/server/accounts.ts";
import { getProjectDb } from "../src/projects.ts";
import { testServer } from "./support.ts";
import { call, type Json, ok, type Team, team } from "./team.ts";
import { closed, connect, recv, subscribe } from "./ws.ts";

/** `n` messages to group `chat` straight into the store (no hub signal). */
function backlog(t: Team, chat: string, n: number) {
  const pdb = getProjectDb(t.srv.state.projects, t.pid);
  const alex = principalByName(pdb, "alex")?.id ?? "";
  for (let i = 0; i < n; i++) {
    const id = ulid();
    sendMessage(
      pdb,
      {
        id,
        chat_kind: "group",
        chat_id: chat,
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
}

/** A team whose stream pauses 25 ms before every frame (a slow client). */
async function slow(): Promise<Team> {
  const srv = testServer();
  srv.state.streamFrameDelayMs = 25;
  return team(srv);
}

const data = (f: Json) => f.data as Json;

/** bob's stream resumed after a backlog of 150 messages in `chat` (the project's id for #all). */
async function behind(t: Team, chat: (t: Team) => Promise<string>) {
  let bob = await connect(t.srv, t.bob);
  await subscribe(bob, ["project:shop"]);
  await t.sent(t.alex, { chat: "#*", body: "start" });
  const cursor = String((await recv(bob)).cursor);
  bob.socket.close();
  backlog(t, await chat(t), 150);
  bob = await connect(t.srv, t.bob, cursor);
  await subscribe(bob, ["project:shop"]);
  // The page is built and handing out has begun.
  expect(data(await recv(bob)).body).toBe("b0");
  return bob;
}

test("revoking mid-page stops the rest of the page", async () => {
  const t = await slow();
  const bob = await behind(t, async (x) => x.pid);
  const other = t.srv.cliToken(t.accounts[0] ?? "");
  const dev = ((await ok(t.get(t.bob, "/v1/me"))).device as Json).id;
  expect((await call(t.srv, "DELETE", `/v1/me/devices/${String(dev)}`, other)).status).toBeLessThan(
    300,
  );
  let got = 1;
  for (;;) {
    const f = await recv(bob);
    if (f.type === "error") {
      expect((f.error as Json).code).toBe("auth.invalid");
      break;
    }
    got += 1;
  }
  // At most the frame in flight when the revoke landed.
  expect(got).toBeLessThan(10);
  await closed(bob);
});

test("a project joined with the clock running back misses nothing", async () => {
  const t = await team();
  const bob = await connect(t.srv, t.bob);
  await subscribe(bob, ["inbox"]);
  const lab = await ok(call(t.srv, "POST", "/v1/projects", t.alex, { name: "lab" }));
  const account = accountById(t.srv.db, t.accounts[0] ?? "");
  if (account === null) throw new Error("no bob");
  t.srv.addProjectMember(String(lab.id), account, "member");
  t.srv.clock.advance(-50_000);
  const sent = await ok(
    call(t.srv, "POST", "/v1/projects/lab/messages", t.alex, {
      chat: "dm:@bob",
      body: "welcome back in time",
    }),
  );
  const n = await recv(bob);
  expect([n.type, data(n).message_id]).toEqual(["notice", (sent.message as Json).id]);
});

test("a retired delivery never wakes again", async () => {
  const t = await team();
  const subs = ["inbox", "project:shop"];
  let bob = await connect(t.srv, t.bob);
  await subscribe(bob, subs);
  await t.sent(t.alex, { chat: "#*", body: "mark" });
  const c0 = String((await recv(bob)).cursor);
  await t.sent(t.alex, { chat: "#ops", body: "old %developer" });
  // A live wake.
  expect(typeof (await recv(bob)).notice).toBe("object");
  bob.socket.close();
  // Leaving retires it; rejoining makes it readable, as history only.
  await t.leave("ops", "bob");
  await t.join("ops", "bob", "member");
  bob = await connect(t.srv, t.bob, c0);
  await subscribe(bob, subs);
  const f = await recv(bob);
  expect([f.type, data(f).body]).toEqual(["message.created", "old %developer"]);
  // No wake for a retired delivery.
  expect("notice" in f).toBe(false);
});

test("leaving a group mid-page stops its frames only", async () => {
  const t = await slow();
  const bob = await behind(t, async (x) =>
    String((await ok(x.get(x.alex, "/v1/projects/shop/groups/ops"))).id),
  );
  // bob leaves #ops; his device and the stream stay live.
  await t.leave("ops", "bob");
  await t.sent(t.alex, { chat: "#*", body: "still here" });
  let opsAfter = 0;
  for (;;) {
    const f = await recv(bob);
    expect(f.type).not.toBe("error");
    if (data(f).body === "still here") break;
    opsAfter += 1;
  }
  expect(opsAfter).toBeLessThan(10);
});
