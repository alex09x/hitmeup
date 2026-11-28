/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `hmu watch`: the Rust tests of watch.rs and watch_fmt.rs, and a watch
// against a local stream that drops it once and resumes from the checkpoint.

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Env, EXIT_OK, Failure, fail, run } from "../src/index.ts";
import { classifySignin, frameError } from "../src/watch.ts";
import { watchLine } from "../src/watch-fmt.ts";

const refused = (status: number, code: string, after?: number) =>
  new Failure(3, "m", code, {
    code,
    message: "m",
    hint: null,
    retryable: false,
    refetch: false,
    retry_after_s: after ?? null,
    docs: null,
    status,
  });

describe("watch rules", () => {
  test("error frames retry when transient", () => {
    const f = (e: unknown) => frameError({ type: "error", error: e });
    expect(f({ code: "server.internal", message: "m" })).toEqual({ kind: "retry" });
    expect(f({ code: "rate_limit.auth", message: "m", retry_after_s: 4 })).toEqual({
      kind: "retry",
      afterMs: 4000,
    });
    expect(f({ code: "auth.invalid", message: "m" }).kind).toBe("auth");
    expect(f({ code: "scope.forbidden", message: "m" }).kind).toBe("fatal");
  });

  test("a busy or down server at sign-in is retried", () => {
    expect(classifySignin(refused(503, "server.unavailable"))).toEqual({ kind: "retry" });
    expect(classifySignin(refused(429, "rate.limited", 7))).toEqual({
      kind: "retry",
      afterMs: 7000,
    });
    expect(classifySignin(fail("client.transport", "refused"))).toEqual({ kind: "retry" });
    expect(classifySignin(refused(401, "auth.device_revoked")).kind).toBe("fatal");
    expect(classifySignin(fail("client.config", "x")).kind).toBe("fatal");
  });

  test("notices are one pointer line with a complete command", () => {
    const names = new Map([["P1", "shop"]]);
    const f = {
      type: "notice",
      data: {
        message_id: "M1",
        project_id: "P1",
        from_name: "ci",
        chat: "ops",
        preview: "build\nfailed",
      },
    };
    expect(watchLine(f, names)).toBe(
      'hmu M1 from @ci in #ops  "build failed"  -> hmu -p shop read M1',
    );
    const dm = {
      type: "notice",
      data: { message_id: "M2", project_id: "P9", from_name: "a", chat: "dm", preview: "p" },
    };
    expect(watchLine(dm, names)?.endsWith('in a DM  "p"  -> hmu -p P9 read M2')).toBe(true);
    const both = {
      type: "message.created",
      data: { id: "M3" },
      notice: { message_id: "M3", from_name: "a", chat: "x", preview: "p" },
    };
    expect(watchLine(both, names)?.startsWith("hmu M3")).toBe(true);
    expect(watchLine({ type: "heartbeat" }, names)).toBeUndefined();
  });
});

describe("watch against a stream", () => {
  const cursors: (string | null)[] = [];
  let connections = 0;
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req, srv) {
      const u = new URL(req.url);
      if (u.pathname === "/v1/me") {
        return Response.json({
          account: { id: "A1", username: "u", display_name: "U", created_at: "t" },
          device: {
            id: "D",
            name: "n",
            client: "c",
            kind: "cli",
            created_at: "t",
            last_seen_at: null,
            current: true,
          },
          projects: [],
        });
      }
      if (u.pathname === "/v1/projects")
        return Response.json({ items: [{ id: "P1", name: "shop" }] });
      cursors.push(u.searchParams.get("cursor"));
      return srv.upgrade(req, { data: { cursor: u.searchParams.get("cursor") } })
        ? undefined
        : new Response("no", { status: 400 });
    },
    websocket: {
      message(ws, m) {
        const frame = JSON.parse(String(m)) as { subscribe?: string[] };
        if (!frame.subscribe) return;
        connections += 1;
        ws.send(JSON.stringify({ type: "subscribed", subscriptions: ["inbox"] }));
        const from = Number((ws.data as { cursor: string | null }).cursor ?? 0);
        const event = (n: number) =>
          JSON.stringify({
            type: "notice",
            cursor: String(n),
            data: {
              message_id: `M${n}`,
              project_id: "P1",
              from_name: "bot",
              chat: "ops",
              preview: `n${n}`,
            },
          });
        ws.send(event(from + 1));
        ws.send(JSON.stringify({ type: "heartbeat", cursor: String(from + 1) }));
        // The first connection drops after one event; later ones send two.
        if (connections === 1) ws.close();
        else ws.send(event(from + 2));
      },
    },
  });
  afterAll(() => server.stop(true));
  let out = "";
  const slept: number[] = [];
  const env: Env = {
    configDir: mkdtempSync(join(tmpdir(), "hmu-watch-")),
    out: (s) => {
      out += s;
    },
    err: () => {},
    write: () => {},
    var: (k) => ({ HMU_TOKEN: "t", HMU_SERVER: `http://127.0.0.1:${server.port}` })[k],
    openUrl: () => false,
    sleep: async (ms) => {
      slept.push(ms);
    },
    hostname: "laptop",
    prompt: () => undefined,
    now: () => 0,
  };

  test("a dropped stream is resumed from the last handled cursor, and a new watch from the checkpoint", async () => {
    expect(await run(["watch", "--count", "2"], env)).toBe(EXIT_OK);
    expect(out).toBe(
      'hmu M1 from @bot in #ops  "n1"  -> hmu -p shop read M1\nhmu M2 from @bot in #ops  "n2"  -> hmu -p shop read M2\n',
    );
    expect(slept).toEqual([1000]);
    expect(cursors).toEqual([null, "1"]);
    out = "";
    // The next watch starts from the saved position: it reconnects at once from there.
    expect(await run(["watch", "--count", "1", "--json"], env)).toBe(EXIT_OK);
    expect(cursors.slice(2)).toEqual([null, "2"]);
    expect(JSON.parse(out)).toMatchObject({ type: "notice", cursor: "3" });
  });
});
