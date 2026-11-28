/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Files at the A2A gateway (hitmeup-server tests/a2a_files.rs): a peer's
// inline and URL file parts become the request's attachments (a URL fetched
// once, through the egress policy, never on a replay); the task shows every
// attachment as a file part whose URL is signed for that peer, short-lived,
// and useless without the peer's live credential; bad files are refused
// before anything is sent.

import { afterEach, expect, test } from "bun:test";
import { a2aTaskMessages } from "@hitmeup/store/src/project/a2a-tasks.ts";
import { newEgress } from "../src/egress.ts";
import { getProjectDb } from "../src/projects.ts";
import { peer, rpc } from "./a2a-support.ts";
import { agent, session } from "./agent.ts";
import { sha } from "./blob-support.ts";
import { call, type Json, ok, type Team, team } from "./team.ts";

const INVALID = -32602;
const CONTENT_TYPE_NOT_SUPPORTED = -32005;
const b64 = (s: string) => Buffer.from(s).toString("base64");

const servers: { stop: () => void }[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.stop();
});

interface Fx {
  t: Team;
  path: string;
  token: string;
  agent: string;
  files: string;
  hits: { n: number };
}

/** A file server on loopback: `/report.txt`, and `/moved` (a redirect). */
function fileServer(hits: { n: number }): string {
  const s = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const p = new URL(req.url).pathname;
      if (p === "/report.txt") {
        hits.n += 1;
        return new Response("all green", { headers: { "content-type": "text/plain" } });
      }
      if (p === "/moved")
        return new Response(null, { status: 307, headers: { location: "/report.txt" } });
      return new Response(null, { status: 404 });
    },
  });
  servers.push({ stop: () => s.stop(true) });
  return `http://127.0.0.1:${s.port}`;
}

async function fx(): Promise<Fx> {
  const t = await team();
  t.srv.state.msgLimits = {
    ...t.srv.state.msgLimits,
    attachmentBytes: 1000,
    attachmentsPerMessage: 3,
  };
  t.srv.state.egress = newEgress(["127.0.0.0/8"]);
  const dev = await agent(t, t.bob, "builder", 1);
  const s = await session(t.srv, dev);
  const token = await peer(t, "acme");
  await peer(t, "beta");
  const hits = { n: 0 };
  return {
    t,
    path: `/a2a/${t.pid}/${dev.agent_id}`,
    token,
    agent: String(s.token),
    files: fileServer(hits),
    hits,
  };
}

const rpc2 = async (f: Fx, method: string, params: unknown) =>
  (await rpc(f.t, f.path, f.token, null, method, params))[1];

const send = (f: Fx, key: string, parts: unknown) =>
  rpc2(f, "SendMessage", {
    message: { messageId: key, role: "ROLE_USER", parts },
    configuration: { returnImmediately: true },
  });

/** GET a signed file URL of the server, with `token` if given. */
function get(f: Fx, url: string, token: string | null): Promise<Response> {
  const u = new URL(url);
  const headers: Record<string, string> =
    token === null ? {} : { authorization: `Bearer ${token}` };
  return f.t.srv.send(u.pathname + u.search, { headers });
}

const result = (v: Json) => v.result as Json;
const taskId = (v: Json) => String((result(v).task as Json).id);
const finalParts = (v: Json) => ((result(v).status as Json).message as Json).parts as Json[];

test("files travel both ways and their URLs need the peer", async () => {
  const f = await fx();
  const parts = [
    { text: "see the files" },
    { raw: b64("hello raw"), filename: "a.txt", mediaType: "text/plain" },
    { url: `${f.files}/report.txt` },
  ];
  const task = taskId(await send(f, "k-1", parts));
  expect(f.hits.n).toBe(1);
  // The agent has them, as attachments it can download.
  const m = (await f.t.inbox(f.agent, ""))[0]?.message as Json;
  const atts = m.attachments as Json[];
  expect(atts.map((a) => a.name)).toEqual(["a.txt", "report.txt"]);
  for (const [i, want] of ["hello raw", "all green"].entries()) {
    const r = await f.t.get(f.agent, `/v1/projects/shop/blobs/${atts[i]?.sha256}`);
    expect(await r.text()).toBe(want);
  }
  // A replay: the same task; the URL is not fetched again.
  expect(taskId(await send(f, "k-1", parts))).toBe(task);
  expect(f.hits.n).toBe(1);
  // The agent answers final with a file of its own.
  const bytes = new TextEncoder().encode("the answer file");
  const id = sha(bytes);
  // No content type: the file has none.
  const up = await f.t.srv.send(`/v1/projects/shop/blobs/${id}`, {
    method: "PUT",
    headers: {
      "Hmu-Version": "1",
      authorization: `Bearer ${f.agent}`,
      "content-length": String(bytes.length),
    },
    body: bytes,
  });
  expect(up.ok).toBe(true);
  await ok(
    f.t.send(f.agent, {
      chat: (m.chat as Json).id,
      body: "here",
      attachments: [{ name: "answer.txt", sha256: id }],
      request: { id: m.id, final: true },
    }),
  );
  let t = await rpc2(f, "GetTask", { id: task });
  const fin = finalParts(t);
  expect(fin[0]?.text).toBe("here");
  expect([fin[1]?.filename, fin[1]?.mediaType]).toEqual(["answer.txt", undefined]);
  const fileUrl = String(fin[1]?.url);
  // The request's files are shown too.
  expect((((result(t).history as Json[])[0] as Json).parts as Json[]).length).toBe(3);
  // With the peer's credential: the bytes, as an attachment.
  const r = await get(f, fileUrl, f.token);
  expect(r.status).toBe(200);
  expect(r.headers.get("content-disposition")).toBe("attachment");
  expect(r.headers.get("x-content-type-options")).toBe("nosniff");
  expect(await r.text()).toBe("the answer file");
  // Without it, or tampered: refused.
  expect((await get(f, fileUrl, null)).status).toBe(401);
  expect((await get(f, fileUrl.replace("sig=", "sig=00"), f.token)).status).toBe(403);
  // Expired.
  f.t.srv.clock.advance(11 * 60_000);
  expect((await get(f, fileUrl, f.token)).status).toBe(403);
  // A fresh URL works; once the exposure ends it does not.
  t = await rpc2(f, "GetTask", { id: task });
  const fresh = String(finalParts(t)[1]?.url);
  expect((await get(f, fresh, f.token)).status).toBe(200);
  await ok(call(f.t.srv, "DELETE", "/v1/projects/shop/agents/builder/a2a/acme", f.t.bob));
  expect((await get(f, fresh, f.token)).status).toBe(401);
});

test("a URL is another peer's or the message is gone", async () => {
  const f = await fx();
  const task = taskId(
    await send(f, "k-1", [{ text: "x" }, { raw: b64("bytes"), filename: "b.bin" }]),
  );
  const t = await rpc2(f, "GetTask", { id: task });
  const url = String(((((result(t).history as Json[])[0] as Json).parts as Json[])[1] as Json).url);
  // The other exposed peer: its credential is live, the URL is not its.
  const other = await peer(f.t, "gamma");
  expect((await get(f, url, other)).status).toBe(403);
  expect((await get(f, url, f.token)).status).toBe(200);
  // The message deleted (by an admin): gone.
  const msg = a2aTaskMessages(getProjectDb(f.t.srv.state.projects, f.t.pid), task)[0]?.message_id;
  expect((await call(f.t.srv, "DELETE", `/v1/projects/shop/messages/${msg}`, f.t.alex)).ok).toBe(
    true,
  );
  expect((await get(f, url, f.token)).status).toBe(404);
});

test("bad files are refused before anything is sent", async () => {
  const f = await fx();
  const cases: [unknown, number][] = [
    [[{ url: `${f.files}/moved` }], INVALID],
    [[{ url: "ftp://example.com/x" }], INVALID],
    [[{ raw: b64("x".repeat(1001)) }], INVALID],
    [[{ raw: b64("a"), filename: "../etc" }], INVALID],
    [
      [
        { raw: b64("a"), filename: "x" },
        { raw: b64("b"), filename: "x" },
      ],
      INVALID,
    ],
    [[{ raw: b64("a") }, { raw: b64("b") }, { raw: b64("c") }, { raw: b64("d") }], INVALID],
    [[{ data: { k: 1 } }], CONTENT_TYPE_NOT_SUPPORTED],
    [[{ text: "  " }], INVALID],
  ];
  for (const [i, [parts, code]] of cases.entries()) {
    const v = await send(f, `k-${i}`, parts);
    expect([i, (v.error as Json | undefined)?.code]).toEqual([i, code]);
  }
  expect(await f.t.inbox(f.agent, "")).toEqual([]);
});
