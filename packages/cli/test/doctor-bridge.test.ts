/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `hmu doctor` (the Rust tests of doctor.rs) and `hmu bridge opencode`
// against a local hitmeup server and a fake OpenCode server.

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as keys from "../src/agentkey.ts";
import { parseModel } from "../src/bridge.ts";
import { rfc3339, STALE_MS, tier } from "../src/doctor.ts";
import { Ledger, State } from "../src/hook-ledger.ts";
import { type Env, EXIT_OK, run } from "../src/index.ts";

const state = (o: Partial<State>) => Object.assign(new State(), o);

describe("doctor", () => {
  test("times are UTC RFC 3339", () => {
    expect(rfc3339(0)).toBe("1970-01-01T00:00:00Z");
    expect(rfc3339(951_782_400_000)).toBe("2000-02-29T00:00:00Z");
    expect(rfc3339(1_794_863_489_999)).toBe("2026-11-16T21:11:29Z");
  });

  test("armed needs a deadline ahead, a live waiter and a recent look", () => {
    const live = () => true;
    const s = state({ armed_until: 1_000_000, waiter_pid: 42, looked_at: 100_000 });
    expect(tier(s, 110_000, live)[0]).toBe("armed");
    expect(tier(s, 110_000, live)[1].startsWith("armed until ")).toBe(true);
    expect(tier(s, 1_000_000, live)[0]).toBe("t1");
    expect(tier(s, 110_000, () => false)[0]).toBe("gone");
    expect(tier(s, 100_000 + STALE_MS + 1, live)[0]).toBe("stuck");
    expect(tier(state({ armed_until: 200_000 }), 1000, live)[0]).toBe("stuck");
    expect(tier(new State(), 0, live)[0]).toBe("t1");
  });

  test("a model is provider/model of plain names", () => {
    expect(parseModel("anthropic/claude-haiku-4-5")).toEqual(["anthropic", "claude-haiku-4-5"]);
    expect(parseModel("openrouter/meta/llama-3")).toEqual(["openrouter", "meta/llama-3"]);
    for (const bad of ["nomodel", "/m", "p/", "p/m x", "p/m;rm"])
      expect(parseModel(bad)).toBeUndefined();
  });
});

describe("bridge", () => {
  const posts: unknown[] = [];
  const opencode = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const u = new URL(req.url);
      if (req.method === "GET")
        return Response.json([
          { info: { role: "assistant", providerID: "anthropic", modelID: "haiku" }, parts: [] },
        ]);
      posts.push(await req.json());
      return Response.json({
        info: { id: "msg_1", role: "assistant", sessionID: u.pathname.split("/")[2] },
      });
    },
  });
  const hitmeup = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const u = new URL(req.url);
      if (u.pathname === "/v1/agent-auth/challenge")
        return Response.json({ challenge: "C", expires_at: "2030-01-01T00:00:00Z" });
      if (u.pathname === "/v1/agent-auth/session") {
        return Response.json({
          token: "tok",
          expires_at: "2030-01-01T00:00:00Z",
          session: { id: "S1", alias: "s1", generation: 0 },
        });
      }
      return Response.json({
        items: [
          {
            state: "pending",
            retired: null,
            message: { id: "M1", priority: "urgent", from: { name: "bob" }, chat: { kind: "dm" } },
          },
        ],
      });
    },
  });
  afterAll(() => {
    opencode.stop(true);
    hitmeup.stop(true);
  });

  test("one notice to the given session, with the session's model; a second bridge posts nothing again", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hmu-bridge-"));
    keys.save(dir, {
      server: `http://127.0.0.1:${hitmeup.port}`,
      server_id: "S",
      project: "shop",
      project_id: "P1",
      agent: "bot",
      agent_id: "A1",
      device_id: "D1",
      store: "file",
      secret: keys.secretOf(keys.generate()),
    });
    let out = "";
    const env: Env = {
      configDir: dir,
      out: (s) => {
        out += s;
      },
      err: () => {},
      write: () => {},
      var: () => undefined,
      openUrl: () => false,
      sleep: async () => {},
      hostname: "laptop",
      prompt: () => undefined,
      now: () => 1_000_000,
    };
    const args = [
      "--as",
      "shop/bot",
      "bridge",
      "opencode",
      "--url",
      `http://127.0.0.1:${opencode.port}`,
      "--session",
      "ses_1",
      "--once",
    ];
    expect(await run(args, env)).toBe(EXIT_OK);
    expect(posts).toHaveLength(1);
    const p = posts[0] as { parts: { text: string }[]; model: unknown };
    expect(p.model).toEqual({ providerID: "anthropic", modelID: "haiku" });
    expect(p.parts[0]?.text).toMatch(
      /^hitmeup: 1 new for @bot, first from @bob in a DM\. .* \[deliveries: M1\] \(ref [0-9a-f]{16}\)$/,
    );
    expect(out).toContain("woke ses_1:");
    expect(Ledger.open(dir, "A1", "ses_1").load().offered).toEqual(["M1"]);
    expect(await run(args, env)).toBe(EXIT_OK);
    expect(posts).toHaveLength(1);
    expect(
      await run(
        args.map((a, i) => (i === 5 ? "ftp://x" : a)),
        env,
      ),
    ).toBe(1);
  });
});
