/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The message commands in-process against a recording local server: what
// each sends, what it prints, attachments up and down, and the refusals.

import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Env, EXIT_OK, run } from "../src/index.ts";

interface Seen {
  method: string;
  path: string;
  body: unknown;
}
const seen: Seen[] = [];
const blobs = new Map<string, Uint8Array>();
const msg = {
  id: "M1",
  thread: "M0",
  chat: { kind: "group", name: "ops" },
  from: { name: "bob", kind: "agent" },
  body: "hello",
  created_at: "t",
  attachments: [{ name: "log.txt", size: 5, sha256: "", expired: false }],
};
const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    const u = new URL(req.url);
    const path = u.pathname + u.search;
    if (req.method === "PUT" && u.pathname.includes("/blobs/")) {
      const bytes = new Uint8Array(await req.arrayBuffer());
      blobs.set(u.pathname.split("/").at(-1) as string, bytes);
      seen.push({ method: "PUT", path, body: bytes.length });
      return Response.json({ sha256: "x" });
    }
    if (req.method === "GET" && u.pathname.includes("/blobs/")) {
      return new Response(blobs.get(u.pathname.split("/").at(-1) as string)?.slice() ?? "");
    }
    const text = await req.text();
    seen.push({ method: req.method, path, body: text ? JSON.parse(text) : undefined });
    if (u.pathname === "/v1/projects/shop/messages") {
      return Response.json({
        message: { id: "M9", chat: { kind: "group", name: "ops" } },
        recipients: 2,
        notified: [{ name: "bob", reason: "mentioned" }],
      });
    }
    if (u.pathname.startsWith("/v1/projects/shop/messages/M1")) {
      const sha = [...blobs.keys()][0] ?? "";
      return Response.json({ ...msg, attachments: [{ ...msg.attachments[0], sha256: sha }] });
    }
    if (u.pathname.endsWith("/deliveries/M1/read")) {
      return Response.json(
        { error: { code: "address.not_found", message: "No delivery." } },
        { status: 404 },
      );
    }
    if (u.pathname.endsWith("/ack"))
      return Response.json({ message_id: u.pathname.split("/").at(-2) });
    if (u.pathname === "/v1/projects/shop/threads/M0") return Response.json({ items: [msg] });
    if (u.pathname === "/v1/projects")
      return Response.json({ items: [{ id: "P1", name: "shop" }] });
    return Response.json({ ok: true });
  },
});
afterAll(() => server.stop(true));

let out = "";
let errText = "";
const dir = mkdtempSync(join(tmpdir(), "hmu-msg-"));
let vars: Record<string, string> = {};
const env = (): Env => ({
  configDir: dir,
  out: (s) => {
    out += s;
  },
  err: (s) => {
    errText += s;
  },
  write: (b) => {
    out += new TextDecoder().decode(b);
  },
  var: (k) => vars[k],
  openUrl: () => false,
  sleep: async () => {},
  hostname: "laptop",
  prompt: () => undefined,
  now: () => 0,
});
beforeEach(() => {
  out = "";
  errText = "";
  vars = { HMU_TOKEN: "t", HMU_SERVER: `http://127.0.0.1:${server.port}`, HMU_PROJECT: "shop" };
});
const hmu = (...args: string[]) => run(args, env());
const last = () => seen.at(-1) as Seen;

describe("message commands", () => {
  test("send uploads files first and sends the Rust request", async () => {
    const f = join(dir, "log.txt");
    writeFileSync(f, "12345");
    expect(await hmu("send", "#ops", "hi", "@bob", "--file", f, "--ttl", "1h", "--key", "k")).toBe(
      EXIT_OK,
    );
    const sha = createHash("sha256").update("12345").digest("hex");
    expect(seen.at(-2)).toEqual({ method: "PUT", path: `/v1/projects/shop/blobs/${sha}`, body: 5 });
    expect(last().body).toEqual({
      chat: "#ops",
      body: "hi @bob",
      notify: null,
      wake: null,
      priority: null,
      reply_to: null,
      attachments: [{ name: "log.txt", sha256: sha }],
      ttl: "1h",
    });
    expect(out).toBe("sent M9 to #ops: 2 recipients, woke @bob (mentioned)\n");
  });

  test("ask sends a selector as its group with notify", async () => {
    await hmu("ask", "#ops:agents", "who", "is", "free?", "--collect", "2m");
    expect(last().body).toEqual({
      chat: "#ops",
      body: "who is free?",
      notify: "#ops:agents",
      collect: "2m",
    });
  });

  test("read marks read, tolerates no delivery, and prints a file raw", async () => {
    expect(await hmu("read", "M1")).toBe(EXIT_OK);
    expect(out.startsWith("M1 in #ops from @bob at t\nhello\nattached log.txt (5 bytes)")).toBe(
      true,
    );
    expect(out.endsWith('-> hmu -p shop reply M1 "…"\n')).toBe(true);
    out = "";
    expect(await hmu("read", "M1", "--file", "log.txt")).toBe(EXIT_OK);
    expect(out).toBe("12345");
    expect(await hmu("read", "M1", "--file", "other")).toBe(1);
    expect(errText).toContain('the message has no attachment "other"');
  });

  test("ack, thread, inbox and a missing project", async () => {
    await hmu("ack", "M1", "M2");
    expect(out).toBe("acked M1\nacked M2\n");
    out = "";
    await hmu("thread", "M1");
    expect(out).toBe("t M1 @bob: hello\n");
    await hmu("inbox", "--wake", "--limit", "5");
    expect(
      seen.some((s) => s.path === "/v1/inbox?state=unacked&attention=wake&project=shop&limit=5"),
    ).toBe(true);
    vars.HMU_PROJECT = "";
    errText = "";
    expect(await hmu("trace", "M1")).toBe(1);
    expect(errText).toBe("hmu: which project? Pass --project <name> or set HMU_PROJECT.\n");
    expect(await hmu("-p", "shop", "pin", "M1", "--off")).toBe(EXIT_OK);
    expect(last()).toMatchObject({ method: "DELETE", path: "/v1/projects/shop/messages/M1/pin" });
  });

  test("reply goes to the parent's chat and thread", async () => {
    await hmu("reply", "M1", "on", "it");
    expect(last().body).toEqual({ chat: "#ops", body: "on it", reply_to: "M1" });
    await hmu("reply", "M1", "done", "--final", "--failed");
    expect(last().body).toMatchObject({ request: { id: "M1", final: true, state: "failed" } });
    expect(await hmu("reply", "M1", "x", "--failed")).toBe(1);
  });

  test("retention reads or sets the project's or a chat's values", async () => {
    await hmu("retention", "set", "#ops", "--messages", "30d");
    expect(last()).toMatchObject({
      method: "PUT",
      path: "/v1/projects/shop/chats/%23ops/retention",
      body: { messages: "30d", attachments: null },
    });
    await hmu("retention", "show");
    expect(last()).toMatchObject({ method: "GET", path: "/v1/projects/shop/retention" });
  });
});
