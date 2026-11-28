/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Chat notices on a browser's work stream (hitmeup-server
// tests/web_chat_stream.rs): content-free, only for what the person may
// read, sharing the work cursor.

import { expect, test } from "bun:test";
import { write } from "@hitmeup/store/src/conn.ts";
import { A2A_SELECTORS } from "@hitmeup/store/src/project/a2a-task-states.ts";
import { notify } from "../src/hub.ts";
import { getProjectDb } from "../src/projects.ts";
import { post } from "./board.ts";
import { events, openFeed } from "./feed.ts";
import type { BrowserLogin } from "./support.ts";
import { call, type Json, ok, type Team, team } from "./team.ts";

type Frame = [kind: string, id: string, data: Json];

/** A browser's open work stream: its frames that carry data. */
const logins = new Map<string, BrowserLogin>();

/** The browser session of account `account` of the team: one per account, as a browser keeps it. */
function session(t: Team, account: number): BrowserLogin {
  const id = t.accounts[account] ?? "";
  const key = `${t.pid}/${id}`;
  let login = logins.get(key);
  if (login === undefined) {
    login = t.srv.browserLogin(id, "full");
    logins.set(key, login);
  }
  return login;
}

async function feed(t: Team, account: number, cursor?: string) {
  const login = session(t, account);
  const extra: Record<string, string> = cursor === undefined ? {} : { "Last-Event-ID": cursor };
  const r = await openFeed(t.srv, login, extra);
  expect(r.status).toBe(200);
  const next = events(r);
  const frame = async (ms: number): Promise<Frame | null> => {
    for (;;) {
      const ev = await next(ms);
      if (ev === null) return null;
      const field = (p: string) =>
        ev
          .split("\n")
          .find((l) => l.startsWith(p))
          ?.slice(p.length) ?? "";
      const data = field("data: ");
      if (data === "") continue;
      return [field("event: "), field("id: "), JSON.parse(data) as Json];
    }
  };
  const f = {
    next: async (): Promise<Frame> => {
      const got = await frame(5000);
      if (got === null) throw new Error("expected an SSE event");
      return got;
    },
    silent: async () => expect(await frame(150)).toBeNull(),
    /** A chat notice: no board project, no object, the chat's project. */
    chat: async (): Promise<string> => {
      const [kind, cursor, data] = await f.next();
      expect(kind).toBe("work");
      expect(data).toEqual({ projects: [], objects: [], chat_projects: [t.pid] });
      expect(cursor).not.toBe("");
      return cursor;
    },
  };
  return f;
}

/** The same browser opening the stream again from `cursor`. */
const reopen = (t: Team, cursor: string) => feed(t, 0, cursor);

test("authorized mutations are content free and work still arrives", async () => {
  const t = await team();
  const bob = await feed(t, 0);
  const dave = await feed(t, 2);
  expect((await bob.next())[0]).toBe("ready");
  expect((await dave.next())[0]).toBe("ready");
  const sent = await t.sent(t.alex, { chat: "#ops", body: "private %developer" });
  const id = String((sent.message as Json).id);
  await bob.chat();
  const path = `/v1/projects/shop/messages/${id}`;
  const steps: [string, string, string, unknown][] = [
    ["PATCH", path, t.alex, { body: "changed %developer" }],
    ["PUT", `${path}/pin`, t.alex, undefined],
    ["POST", `/v1/projects/shop/deliveries/${id}/ack`, t.bob, undefined],
    ["DELETE", path, t.alex, undefined],
  ];
  for (const [method, p, token, body] of steps) {
    await ok(call(t.srv, method, p, token, body));
    await bob.chat();
  }
  // Inaccessible traffic produces neither a frame nor a cursor.
  await dave.silent();
  const request = await ok(
    post(t, t.alex, "/requests", { chat: "#all", title: "Work", code: "stream" }),
  );
  const [kind, , work] = await bob.next();
  expect(kind).toBe("work");
  expect(work.projects).toEqual([t.pid]);
  expect(work.chat_projects).toEqual([t.pid]);
  expect(((work.objects as Json[])[0] as Json).name).toBe(request.code);
  const [, , other] = await dave.next();
  expect(other.chat_projects).toEqual([t.pid]);
});

test("grants reset old cursors and the history floor filters later edits", async () => {
  const t = await team();
  await ok(
    call(t.srv, "POST", "/v1/projects/shop/groups", t.alex, { name: "fj", history: "from_join" }),
  );
  const old = await t.sent(t.alex, { chat: "#fj", body: "before join" });
  const bob = await feed(t, 0);
  const [, cursor] = await bob.next();
  await t.join("fj", "bob", "member");
  expect((await bob.next())[0]).toBe("reset");
  const stale = await reopen(t, cursor);
  expect((await stale.next())[0]).toBe("reset");
  const path = `/v1/projects/shop/messages/${String((old.message as Json).id)}`;
  await ok(call(t.srv, "PATCH", path, t.alex, { body: "still before join" }));
  await bob.silent();
  await t.sent(t.alex, { chat: "#fj", body: "after join" });
  await bob.chat();
  await t.leave("fj", "bob");
  expect((await bob.next())[0]).toBe("reset");
  await t.sent(t.alex, { chat: "#fj", body: "after leave" });
  await bob.silent();
  // A first DM invalidates the participant's directory without moving unrelated work cursors.
  await t.sent(t.alex, { chat: "dm:@bob", body: "a DM" });
  await bob.chat();
  await t.sent(t.alex, { chat: "dm:@bob", body: "another DM" });
  await bob.chat();
});

test("replay shares the work cursor and suppresses device-only handoffs", async () => {
  const t = await team();
  const first = await feed(t, 0);
  const [, cursor] = await first.next();
  const hidden = await t.sent(t.alex, { chat: "#ops", body: "device only" });
  // Model an already committed A2A request without invoking its handoff.
  write(getProjectDb(t.srv.state.projects, t.pid), (c) =>
    c.run("UPDATE messages SET selectors=? WHERE id=?", [
      A2A_SELECTORS,
      String((hidden.message as Json).id),
    ]),
  );
  let bob = await reopen(t, cursor);
  expect((await bob.next())[0]).toBe("ready");
  await bob.silent();
  await t.sent(t.alex, { chat: "#ops", body: "offline change" });
  await ok(post(t, t.alex, "/requests", { chat: "#all", title: "Offline work", code: "offline" }));
  bob = await reopen(t, cursor);
  expect((await bob.next())[0]).toBe("ready");
  const [kind, resumed, data] = await bob.next();
  expect(kind).toBe("work");
  expect(data.projects).toEqual([t.pid]);
  expect(data.chat_projects).toEqual([t.pid]);
  expect(resumed).not.toBe(cursor);
  bob = await reopen(t, resumed);
  expect((await bob.next())[0]).toBe("ready");
  await bob.silent();
  t.srv.clock.advance(25 * 3600 * 1000);
  notify(t.srv.state.hub, "");
  expect(await bob.next()).toEqual(["access", "", {}]);
});

test("replay pages do not skip work and retention gaps reset", async () => {
  const t = await team();
  const sent = await t.sent(t.alex, { chat: "#ops", body: "existing" });
  const first = await feed(t, 0);
  const [, cursor] = await first.next();
  const db = getProjectDb(t.srv.state.projects, t.pid);
  // A backlog longer than a page, each a real readable message: work
  // committed after it must survive the paging.
  write(db, (c) =>
    c.run(
      `WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<140)
       INSERT INTO events(type,object_id,audience,payload,created_at)
       SELECT 'message.edited',?,'project','{}',0 FROM n`,
      [String((sent.message as Json).id)],
    ),
  );
  await ok(post(t, t.alex, "/requests", { chat: "#all", title: "After backlog", code: "backlog" }));
  let bob = await reopen(t, cursor);
  expect((await bob.next())[0]).toBe("ready");
  await bob.chat();
  const [, next, data] = await bob.next();
  expect(data.projects).toEqual([t.pid]);
  expect(data.chat_projects).toEqual([t.pid]);
  write(db, (c) => c.run("UPDATE events SET seq=seq+100000"));
  bob = await reopen(t, next);
  expect((await bob.next())[0]).toBe("ready");
  expect((await bob.next())[0]).toBe("reset");
});
