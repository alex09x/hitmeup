/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The follower's handshake and refusals against a scripted stream server
// (crates/hitmeup-desktop-core/tests/follow_handshake.rs): an upgrade then
// silence ends within the idle limit; a first frame that is not the
// confirmation is a protocol error (a heartbeat may come first); a refusal at
// subscribe or later is thrown as the server's error with its fields, an
// expired cursor forgotten.

import { afterAll, expect, test } from "bun:test";
import { Client, ClientError } from "@hitmeup/client";
import { follow } from "../src/follow.ts";
import type { Change } from "../src/live.ts";
import { Live } from "../src/live-load.ts";

type Frame = Record<string, unknown>;

/** A stream server that, after the upgrade and the subscribe frame, sends `frames` and then stays open and silent: its URL. */
function scripted(frames: Frame[]): string {
  const srv = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req, s) =>
      s.upgrade(req, { data: undefined }) ? undefined : new Response("no", { status: 400 }),
    websocket: {
      message(ws) {
        for (const f of frames) ws.send(JSON.stringify(f));
      },
    },
  });
  afterAll(() => srv.stop(true));
  return `http://127.0.0.1:${srv.port}`;
}

async function run(frames: Frame[], live: Live): Promise<[unknown, Change[]]> {
  const client = new Client(scripted(frames)).withToken("t");
  const seen: Change[] = [];
  try {
    await follow(client, live, ["inbox"], 600, (c) => seen.push(c));
    return [undefined, seen];
  } catch (e) {
    return [e, seen];
  }
}

const ok = { type: "subscribed", subscriptions: ["inbox"] };
const kindOf = (e: unknown) => (e as ClientError).kind;

test("an upgrade then silence ends within the idle limit", async () => {
  const t = performance.now();
  const [e, seen] = await run([], new Live());
  expect(kindOf(e)).toBe("transport");
  expect(performance.now() - t).toBeLessThan(5_000);
  expect(seen).toEqual([]);
});

test("only the confirmation confirms a subscription", async () => {
  const live = new Live();
  const other = { type: "notice", cursor: "c", project_id: "P", data: {} };
  expect(kindOf((await run([other], live))[0])).toBe("protocol");
  // A heartbeat first is fine; then the confirmation, then resync.
  const beat = { type: "heartbeat", cursor: "c0" };
  const [e, seen] = await run([beat, ok], live);
  // Silent afterwards.
  expect(kindOf(e)).toBe("transport");
  expect(seen).toEqual([{ kind: "subscribed", subscriptions: ["inbox"] }, { kind: "resync" }]);
});

test("a refusal is the server's error at subscribe or later", async () => {
  const live = new Live();
  live.setContext(["inbox"]);
  live.apply({ type: "heartbeat", cursor: "old" });
  const expired = {
    type: "error",
    error: {
      code: "stream.cursor_expired",
      message: "too old",
      retryable: false,
      refetch: true,
      retry_after_s: 7,
    },
  };
  const [e, seen] = await run([expired], live);
  if (!(e instanceof ClientError) || e.server === undefined) throw new Error(String(e));
  expect([e.server.code, e.server.refetch, e.server.retry_after_s]).toEqual([
    "stream.cursor_expired",
    true,
    7,
  ]);
  expect(seen.map((c) => (c.kind === "error" ? c.error.code : c.kind))).toEqual([
    "stream.cursor_expired",
  ]);
  // An expired cursor is forgotten.
  expect(live.cursor()).toBeUndefined();
  // Later, on a working connection.
  const n = {
    message_id: "m1",
    project_id: "P",
    chat: "ops",
    preview: "hi",
    seq: 1,
    created_at: "2026-11-17T12:00:01Z",
  };
  const notice = { type: "notice", cursor: "c1", project_id: "P", data: n };
  const revoked = {
    type: "error",
    error: { code: "auth.invalid", message: "revoked", retryable: false },
  };
  const [e2, seen2] = await run([ok, notice, revoked], live);
  expect((e2 as ClientError).server?.code).toBe("auth.invalid");
  expect(seen2.length).toBe(4);
  const last = seen2[3];
  expect(last?.kind === "error" && last.error.code).toBe("auth.invalid");
  // The notice before it applied.
  expect(live.forYou().length).toBe(1);
});
