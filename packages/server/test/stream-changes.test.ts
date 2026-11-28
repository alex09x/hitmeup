/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The stream and file cases of earlier tests (hitmeup-server
// tests/messages_changes.rs, change_rights.rs, agent_rights.rs and
// retention.rs), which waited for the stream and for blobs.

import { expect, test } from "bun:test";
import { newHub } from "../src/hub.ts";
import { run } from "../src/routes/retention.ts";
import { agent, create, token } from "./agent.ts";
import { put, sha } from "./blob-support.ts";
import { expectError } from "./support.ts";
import { call, type Json, ok, type Team, team } from "./team.ts";
import { connect, recv, silent, subscribe } from "./ws.ts";

const DAY = 86_400_000;
const msg = (id: unknown) => `/v1/projects/shop/messages/${String(id)}`;
const data = (f: Json) => f.data as Json;
const idOf = (v: Json) => (v.message as Json).id;
const cleanup = (t: Team) => run(t.srv.db, t.srv.state.projects, newHub(), t.srv.clock.nowMs());

async function upload(t: Team, tok: string, text: string): Promise<string> {
  const b = new TextEncoder().encode(text);
  expect((await put(t, tok, sha(b), b, "application/octet-stream")).status).toBe(201);
  return sha(b);
}

const setChat = (t: Team, chat: string, body: unknown) =>
  call(t.srv, "PUT", `/v1/projects/shop/chats/${chat.replace("#", "%23")}/retention`, t.alex, body);

test("the stream shows edits, deletions and pins as they are now", async () => {
  const t = await team();
  let ws = await connect(t.srv, t.bob);
  await subscribe(ws, ["project:shop"]);
  const m = (await t.sent(t.alex, { chat: "#ops", body: "v1" })).message as Json;
  const cursor = String((await recv(ws)).cursor);
  await ok(call(t.srv, "PATCH", msg(m.id), t.alex, { body: "v2" }));
  const e = await recv(ws);
  expect([e.type, data(e).body]).toEqual(["message.edited", "v2"]);
  await ok(call(t.srv, "PUT", `${msg(m.id)}/pin`, t.alex));
  const p = await recv(ws);
  expect([p.type, data(p).pinned]).toEqual(["message.pinned", true]);
  expect((await call(t.srv, "DELETE", msg(m.id), t.alex)).status).toBe(204);
  const d = await recv(ws);
  expect(d.type).toBe("message.deleted");
  expect(typeof (data(d).deleted as Json).at).toBe("string");
  ws.socket.close();
  // A replay after the deletion never brings the body back: the edit and the pin of a deleted message are skipped.
  ws = await connect(t.srv, t.bob, cursor);
  await subscribe(ws, ["project:shop"]);
  expect((await recv(ws)).type).toBe("message.deleted");
  await silent(ws);
});

test("a deleted message never wakes on resume", async () => {
  const t = await team();
  let ws = await connect(t.srv, t.bob);
  await subscribe(ws, ["inbox"]);
  await t.sent(t.alex, { chat: "dm:@bob", body: "first" });
  const cursor = String((await recv(ws)).cursor);
  ws.socket.close();
  // Woken, acked, then deleted while bob was away.
  const gone = idOf(await t.sent(t.alex, { chat: "dm:@bob", body: "oops" }));
  await ok(call(t.srv, "POST", `/v1/projects/shop/deliveries/${String(gone)}/ack`, t.bob));
  expect((await call(t.srv, "DELETE", msg(gone), t.alex)).status).toBe(204);
  const after = idOf(await t.sent(t.alex, { chat: "dm:@bob", body: "after" }));
  ws = await connect(t.srv, t.bob, cursor);
  await subscribe(ws, ["inbox"]);
  for (;;) {
    const f = await recv(ws);
    if (f.type === "notice") {
      // The deleted one never woke.
      expect(data(f).message_id).toBe(after);
      break;
    }
  }
});

test("a token without read:dm never sees a DM to its service on the stream", async () => {
  const t = await team();
  await ok(create(t, t.bob, { name: "ci", kind: "service" }));
  await t.join("ops", "ci", "member");
  const v = await ok(
    call(t.srv, "POST", "/v1/projects/shop/agents/ci/service-tokens", t.bob, {
      scope: ["post:#ops", "read:#ops"],
    }),
  );
  const ws = await connect(t.srv, String(v.token));
  await subscribe(ws, ["inbox"]);
  await t.sent(t.dave, { chat: "dm:@ci", body: "secret" });
  const marker = idOf(await t.sent(t.alex, { chat: "#ops", body: "@ci marker" }));
  // The DM's notice never reached the stream.
  expect(data(await recv(ws)).message_id).toBe(marker);
});

test("resuming an agent's stream skips what its owner may not read", async () => {
  const t = await team();
  await ok(
    call(t.srv, "POST", "/v1/projects/shop/groups", t.alex, {
      name: "sec",
      history: "from_join",
      members: ["@bob"],
    }),
  );
  const tok = await token(t.srv, await agent(t, t.bob, "builder", 1));
  await t.join("sec", "builder", "member");
  let ws = await connect(t.srv, tok);
  await subscribe(ws, ["project:shop"]);
  await t.sent(t.alex, { chat: "#sec", body: "m0" });
  const cursor = String((await recv(ws)).cursor);
  ws.socket.close();
  // bob leaves; a message is posted; bob comes back.
  await t.leave("sec", "bob");
  await t.sent(t.alex, { chat: "#sec", body: "while away" });
  await t.join("sec", "bob", "member");
  await t.sent(t.alex, { chat: "#sec", body: "after" });
  ws = await connect(t.srv, tok, cursor);
  await subscribe(ws, ["project:shop"]);
  for (;;) {
    const f = await recv(ws);
    if (f.type === "message.created") {
      expect(data(f).body).toBe("after");
      break;
    }
  }
});

test("files expire before their message", async () => {
  const t = await team();
  const id = await upload(t, t.bob, "build log");
  await ok(setChat(t, "#ops", { attachments: "1d" }));
  const m = await t.sent(t.bob, {
    chat: "#ops",
    body: "log attached",
    attachments: [{ name: "build.log", sha256: id }],
  });
  expect((await t.get(t.carol, `/v1/projects/shop/blobs/${id}`)).status).toBe(200);
  t.srv.clock.advance(DAY + 1);
  expect(cleanup(t)).toBe(1);
  const v = await ok(t.get(t.carol, msg(idOf(m))));
  expect([v.body, ((v.attachments as Json[])[0] as Json).expired]).toEqual(["log attached", true]);
  await expectError(
    await t.get(t.carol, `/v1/projects/shop/blobs/${id}`),
    404,
    "address.not_found",
  );
});

test("expiry is immediate, whether or not the cleanup ran", async () => {
  const t = await team();
  const id = await upload(t, t.alex, "deploy token");
  const body = {
    chat: "dm:@bob",
    body: "token inside",
    ttl: "1h",
    attachments: [{ name: "t.txt", sha256: id }],
  };
  const keyed = () =>
    t.srv.send("/v1/projects/shop/messages", {
      method: "POST",
      headers: {
        "Hmu-Version": "1",
        "Idempotency-Key": "k-ttl",
        authorization: `Bearer ${t.alex}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
  const m = (await (await keyed()).json()) as Json;
  // bob may read it now, and forward its file.
  expect((await t.get(t.bob, `/v1/projects/shop/blobs/${id}`)).status).toBe(200);
  await ok(call(t.srv, "PUT", `${msg(idOf(m))}/pin`, t.alex));
  // Past the ttl; NO cleanup has run.
  t.srv.clock.advance(3_600_001);
  const v = await ok(t.get(t.bob, msg(idOf(m))));
  expect([v.body, (v.deleted as Json).by]).toEqual([null, "retention"]);
  expect(((v.attachments as Json[])[0] as Json).expired).toBe(true);
  const chat = String(((m.message as Json).chat as Json).id);
  const hist = await ok(t.get(t.bob, `/v1/projects/shop/chats/${chat}/messages`));
  expect(JSON.stringify(hist)).not.toContain("token inside");
  await expectError(await t.get(t.bob, `/v1/projects/shop/blobs/${id}`), 404, "address.not_found");
  await expectError(
    await t.send(t.bob, {
      chat: "dm:@carol",
      body: "fwd",
      attachments: [{ name: "t.txt", sha256: id }],
    }),
    404,
    "address.not_found",
  );
  // Not work any more, and no pin.
  const d = (await t.inbox(t.bob, "")).find((x) => (x.message as Json).id === idOf(m)) as Json;
  expect(d.retired).toBe("expired");
  expect((await ok(t.get(t.alex, `/v1/projects/shop/chats/${chat}/pins`))).items).toEqual([]);
  // A keyed replay carries no payload either.
  const replay = (await (await keyed()).json()) as Json;
  expect((replay.message as Json).body).toBeNull();
  expect((((replay.message as Json).attachments as Json[])[0] as Json).expired).toBe(true);
  // The cleanup then makes it durable, with a real tombstone in replays.
  expect(cleanup(t)).toBe(1);
  const durable = (await (await keyed()).json()) as Json;
  const deleted = (durable.message as Json).deleted as Json;
  expect([deleted.by, typeof deleted.at]).toEqual(["retention", "string"]);
});

test("a stream learns that a file expired", async () => {
  const t = await team();
  const id = await upload(t, t.alex, "weekly report");
  await ok(setChat(t, "#ops", { attachments: "1d" }));
  const m = await t.sent(t.alex, {
    chat: "#ops",
    body: "report",
    attachments: [{ name: "r.md", sha256: id }],
  });
  const ws = await connect(t.srv, t.bob);
  await subscribe(ws, ["project:shop"]);
  t.srv.clock.advance(DAY + 1);
  expect(cleanup(t)).toBe(1);
  // The test's cleanup has its own hub: a new message wakes the stream.
  await t.sent(t.alex, { chat: "#ops", body: "next" });
  for (;;) {
    const f = await recv(ws);
    if (f.type === "message.updated") {
      expect(data(f).id).toBe(idOf(m));
      expect(((data(f).attachments as Json[])[0] as Json).expired).toBe(true);
      // The message stays.
      expect(data(f).body).toBe("report");
      break;
    }
  }
});
