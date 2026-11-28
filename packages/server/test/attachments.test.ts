/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Files of messages (hitmeup-server tests/attachments.rs): who may attach
// and read them, and the checks inside the send's transaction.

import { expect, test } from "bun:test";
import { ulid } from "@hitmeup/proto";
import { isKind } from "@hitmeup/store";
import { UPLOAD_PIN_MS } from "@hitmeup/store/src/project/blobs.ts";
import { groupByName } from "@hitmeup/store/src/project/groups.ts";
import { sendMessage } from "@hitmeup/store/src/project/messages.ts";
import { principalByName } from "@hitmeup/store/src/project/principals.ts";
import { getProjectDb } from "../src/projects.ts";
import { collect } from "../src/routes/blobs.ts";
import { agent, create } from "./agent.ts";
import { put, sha } from "./blob-support.ts";
import { expectError } from "./support.ts";
import { call, type Json, ok, type Team, team } from "./team.ts";

const enc = (s: string) => new TextEncoder().encode(s);

async function upload(t: Team, token: string, text: string): Promise<string> {
  const b = enc(text);
  const r = await put(t, token, sha(b), b, "text/markdown");
  expect(r.status).toBe(201);
  return sha(b);
}

const blob = (t: Team, token: string, id: string) => t.get(token, `/v1/projects/shop/blobs/${id}`);
const msgPath = (v: Json) => `/v1/projects/shop/messages/${String((v.message as Json).id)}`;
const files = (name: string, id: string) => [{ name, sha256: id }];

const keyedSend = (t: Team, token: string, key: string, body: unknown) =>
  t.srv.send("/v1/projects/shop/messages", {
    method: "POST",
    headers: {
      "Hmu-Version": "1",
      "Idempotency-Key": key,
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });

const remove = async (t: Team, token: string, v: Json) => {
  expect((await call(t.srv, "DELETE", msgPath(v), token)).status).toBe(204);
};

async function serviceToken(t: Team, scope: unknown): Promise<string> {
  return String(
    (await ok(call(t.srv, "POST", "/v1/projects/shop/agents/ci/service-tokens", t.bob, { scope })))
      .token,
  );
}

/** A forward by `sender` of `src`'s file into group `chat`, straight into the store (as if every pre-check passed). */
function forward(t: Team, sender: string, chat: string, src: Json, id: string, now: number) {
  const db = getProjectDb(t.srv.state.projects, t.pid);
  const m = ulid();
  return sendMessage(
    db,
    {
      id: m,
      chat_kind: "group",
      chat_id: chat,
      thread_id: m,
      reply_to: null,
      sender_id: sender,
      kind: "text",
      body: "fwd",
      selectors: "{}",
      refs: null,
      hops: 0,
      priority: "normal",
      deliver_by: null,
      created_at: now,
      session_id: null,
      attachments: [{ name: "f.md", sha256: id, source: String((src.message as Json).id) }],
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

function denied(f: () => unknown): boolean {
  try {
    f();
  } catch (e) {
    return isKind(e, "attachment_denied");
  }
  return false;
}

test("files go where their message can be read", async () => {
  const t = await team();
  const plan = "# Plan\n1. build\n2. ship\n";
  const id = await upload(t, t.bob, plan);
  const sent = await t.sent(t.bob, {
    chat: "#ops",
    body: "Plan attached.",
    attachments: files("plan.md", id),
  });
  const a = ((sent.message as Json).attachments as Json[])[0] as Json;
  expect([a.name, a.size]).toEqual(["plan.md", enc(plan).length]);
  // carol (in #ops) sees and reads it; dave (not in #ops) can't.
  const m = await ok(t.get(t.carol, msgPath(sent)));
  expect(((m.attachments as Json[])[0] as Json).sha256).toBe(id);
  expect(await (await blob(t, t.carol, id)).text()).toBe(plan);
  await expectError(await blob(t, t.dave, id), 404, "address.not_found");
  // dave can't attach content he only knows the SHA of.
  await expectError(
    await t.send(t.dave, { chat: "dm:@alex", body: "look", attachments: files("x.md", id) }),
    404,
    "address.not_found",
  );
  // carol, who can read it, may forward it to dave; then dave reads it.
  await t.sent(t.carol, { chat: "dm:@dave", body: "fyi", attachments: files("plan.md", id) });
  expect((await blob(t, t.dave, id)).status).toBe(200);
});

test("attachment lists are checked", async () => {
  const t = await team();
  const id = await upload(t, t.bob, "x");
  const eleven = Array.from({ length: 11 }, (_, i) => ({ name: `f${i}`, sha256: id }));
  await expectError(
    await t.send(t.bob, { chat: "#ops", body: "many", attachments: eleven }),
    400,
    "request.invalid",
  );
  for (const bad of [
    { name: "../etc/passwd", sha256: id },
    { name: "invoice‮fdp.exe", sha256: id },
    { name: "zero​width.txt", sha256: id },
    { name: "ok", sha256: "abc" },
  ]) {
    await expectError(
      await t.send(t.bob, { chat: "#ops", body: "bad", attachments: [bad] }),
      400,
      "request.invalid",
    );
  }
});

test("a deleted message takes its files", async () => {
  const t = await team();
  const id = await upload(t, t.bob, "secret plan");
  const sent = await t.sent(t.bob, { chat: "#ops", body: "oops", attachments: files("p.md", id) });
  expect((await blob(t, t.carol, id)).status).toBe(200);
  await remove(t, t.bob, sent);
  await expectError(await blob(t, t.carol, id), 404, "address.not_found");
  // Nothing needs the bytes after the upload pin: collected.
  expect(collect(t.srv.db, t.srv.state.projects, t.srv.clock.nowMs() + UPLOAD_PIN_MS + 1)).toBe(1);
  await expectError(await blob(t, t.bob, id), 404, "address.not_found");
});

test("the source is checked again when the send commits", async () => {
  const t = await team();
  const id = await upload(t, t.bob, "design notes");
  const src = await t.sent(t.bob, { chat: "#ops", body: "notes", attachments: files("n.md", id) });
  // The source is deleted before carol's send commits; the content is still ready.
  await remove(t, t.bob, src);
  const db = getProjectDb(t.srv.state.projects, t.pid);
  const carol = principalByName(db, "carol")?.id ?? "";
  const chat = String(((src.message as Json).chat as Json).id);
  expect(denied(() => forward(t, carol, chat, src, id, t.srv.clock.nowMs()))).toBe(true);
});

test("an older readable reference is found behind many others", async () => {
  const t = await team();
  const id = await upload(t, t.bob, "runbook");
  await t.sent(t.bob, { chat: "#ops", body: "runbook", attachments: files("runbook.md", id) });
  for (let i = 0; i < 55; i++) {
    await t.sent(t.bob, {
      chat: "dm:@dave",
      body: `copy ${i}`,
      attachments: files("runbook.md", id),
    });
  }
  // carol reads only the #ops one, the oldest of 56 references.
  expect((await blob(t, t.carol, id)).status).toBe(200);
});

test("a keyed forward replays after its source is gone", async () => {
  const t = await team();
  const id = await upload(t, t.bob, "spec v1");
  const src = await t.sent(t.bob, {
    chat: "#ops",
    body: "spec",
    attachments: files("spec.md", id),
  });
  const fwd = { chat: "dm:@dave", body: "fyi", attachments: files("spec.md", id) };
  const r = await keyedSend(t, t.carol, "fwd-1", fwd);
  expect(r.status).toBe(201);
  const first = (await r.json()) as Json;
  // Both references go: the source and the copy itself.
  await remove(t, t.bob, src);
  await remove(t, t.carol, first);
  const again = await keyedSend(t, t.carol, "fwd-1", fwd);
  // The stored reply, not a 404.
  expect(again.status).toBe(201);
  const v = (await again.json()) as Json;
  const m = v.message as Json;
  expect(m.id).toBe((first.message as Json).id);
  expect(((m.attachments as Json[])[0] as Json).expired).toBe(true);
  expect(m.body).toBeNull();
  // Without the key it is a new send, and nothing gives carol the file.
  await expectError(await t.send(t.carol, fwd), 404, "address.not_found");
});

test("names are unique, and credentials keep their ceiling", async () => {
  const t = await team();
  const a = await upload(t, t.bob, "log a");
  const b = await upload(t, t.bob, "log b");
  const two = [
    { name: "log.txt", sha256: a },
    { name: "log.txt", sha256: b },
  ];
  await expectError(
    await t.send(t.bob, { chat: "#ops", body: "two logs", attachments: two }),
    400,
    "request.invalid",
  );
  // A service uploads with a post grant; its read-only token can't fetch that upload by ownership alone.
  await ok(create(t, t.bob, { name: "ci", kind: "service" }));
  await t.join("ops", "ci", "member");
  const writer = await serviceToken(t, ["post:#ops"]);
  const reader = await serviceToken(t, ["read:#ops"]);
  const own = await upload(t, writer, "ci artifact");
  expect((await blob(t, writer, own)).status).toBe(200);
  await expectError(await blob(t, reader, own), 404, "address.not_found");
});

test("the in-transaction check is the full read rule", async () => {
  const t = await team();
  const db = getProjectDb(t.srv.state.projects, t.pid);
  const who = (n: string) => principalByName(db, n)?.id ?? "";
  const ops = groupByName(db, "ops")?.id ?? "";
  const id = await upload(t, t.alex, "ops notes");
  const src = await t.sent(t.alex, { chat: "#ops", body: "notes", attachments: files("f.md", id) });
  const now = t.srv.clock.nowMs();
  // An agent keeps its seat, but its owner left #ops.
  await agent(t, t.bob, "builder", 1);
  await t.join("ops", "builder", "member");
  // Allowed while the owner sits.
  expect(denied(() => forward(t, who("builder"), ops, src, id, now))).toBe(false);
  await t.leave("ops", "bob");
  expect(denied(() => forward(t, who("builder"), ops, src, id, now))).toBe(true);
  // A member made sponsor has no seat to read from.
  await t.join("ops", "carol", "sponsor");
  expect(denied(() => forward(t, who("carol"), ops, src, id, now))).toBe(true);
  // from_join: leaving and joining again puts the source before the seat.
  await ok(
    call(t.srv, "POST", "/v1/projects/shop/groups", t.alex, {
      name: "fj",
      history: "from_join",
      members: ["@dave"],
    }),
  );
  const fj = groupByName(db, "fj")?.id ?? "";
  const src2 = await t.sent(t.alex, { chat: "#fj", body: "notes", attachments: files("f.md", id) });
  expect(denied(() => forward(t, who("dave"), fj, src2, id, now))).toBe(false);
  await t.leave("fj", "dave");
  await t.join("fj", "dave", "member");
  expect(denied(() => forward(t, who("dave"), fj, src2, id, now))).toBe(true);
});

test("a replay never crosses credentials", async () => {
  const t = await team();
  await ok(create(t, t.bob, { name: "ci", kind: "service" }));
  await t.join("ops", "ci", "member");
  const dm = await serviceToken(t, ["post:dm", "read:dm"]);
  const ops = await serviceToken(t, ["post:#ops", "read:#ops"]);
  const body = { chat: "dm:@dave", body: "private build secret" };
  expect((await keyedSend(t, dm, "same-key", body)).status).toBe(201);
  // Same principal, same key, same request: the #ops-only token gets no replay.
  const r = await keyedSend(t, ops, "same-key", body);
  expect(r.status).toBe(403);
  expect(await r.text()).not.toContain("private build secret");
});
