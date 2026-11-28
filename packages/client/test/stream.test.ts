/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The event stream against a local WebSocket server: the headers of the
// upgrade, frames in order, subscribe, silence, close, and a refused upgrade
// read as the server's error.

import { afterAll, describe, expect, test } from "bun:test";
import { Client, type ClientError, EventStream } from "../src/index.ts";

let upgrade: { version: string | null; auth: string | null; cursor: string | null } | undefined;
const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch(req, srv) {
    const u = new URL(req.url);
    const auth = req.headers.get("Authorization");
    if (auth !== "Bearer good") {
      const error = { code: "auth.invalid", message: "Unknown token." };
      return Response.json({ error }, { status: 401 });
    }
    upgrade = {
      version: req.headers.get("Hmu-Version"),
      auth,
      cursor: u.searchParams.get("cursor"),
    };
    return srv.upgrade(req, { data: undefined }) ? undefined : new Response("no", { status: 426 });
  },
  websocket: {
    open(ws) {
      ws.send(JSON.stringify({ type: "hello" }));
    },
    message(ws, m) {
      const frame = JSON.parse(String(m)) as {
        subscribe?: string[];
        quiet?: boolean;
        bye?: boolean;
      };
      if (frame.subscribe) ws.send(JSON.stringify({ type: "subscribed", items: frame.subscribe }));
      if (frame.bye) ws.close();
    },
  },
});
afterAll(() => server.stop(true));
const origin = `http://127.0.0.1:${server.port}`;

describe("event stream", () => {
  test("frames come in order, then undefined once the server closes", async () => {
    const s = await EventStream.open(new Client(origin).withToken("good"), "c#1");
    expect(upgrade).toEqual({ version: "1", auth: "Bearer good", cursor: "c#1" });
    expect(await s.next()).toEqual({ type: "hello" });
    expect(await s.subscribe(["#ops"])).toEqual({ type: "subscribed", items: ["#ops"] });
    s.send({ bye: true });
    expect(await s.next()).toBeUndefined();
    expect(await s.next()).toBeUndefined();
  });

  test("silence past the idle limit is a transport error", async () => {
    const s = await EventStream.open(new Client(origin).withToken("good"));
    await s.next();
    let e: unknown;
    try {
      await s.nextWithin(50);
    } catch (x) {
      e = x;
    }
    expect((e as ClientError).message).toBe(
      "cannot reach the server: nothing from the server for 50 ms",
    );
    s.close();
  });

  test("a refused upgrade is the server's error", async () => {
    let e: unknown;
    try {
      await EventStream.open(new Client(origin).withToken("bad"));
    } catch (x) {
      e = x;
    }
    expect((e as ClientError).code).toBe("auth.invalid");
    expect((e as ClientError).isAuth).toBe(true);
    expect((e as ClientError).server?.status).toBe(401);
  });
});
