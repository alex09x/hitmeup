/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A chat take (the host's take of an answer) that returns while the worker
// holds its long lanes (the wait of `hmu worker drain --full`) starts no chat
// agent: the host ends as a stopped lane does, posts nothing and acks
// nothing, and the delivery's lease lapses.

import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as keys from "../src/agentkey.ts";
import { serveHost } from "../src/host.ts";
import { hostConfigPath } from "../src/host-config.ts";
import { laneStop, Stop } from "../src/host-stop.ts";
import type { Env } from "../src/index.ts";

/** A local server with one wake message M1 whose take is answered once `release` is called. */
function server() {
  const log: string[] = [];
  let release = () => {};
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const s = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const p = new URL(req.url).pathname;
      log.push(`${req.method} ${p}`);
      if (p === "/v1/agent-auth/challenge")
        return Response.json({ challenge: "C", expires_at: "2030-01-01T00:00:00Z" });
      if (p === "/v1/agent-auth/session")
        return Response.json({
          token: "tok",
          expires_at: "2030-01-01T00:00:00Z",
          session: { id: "S1", alias: "s1", generation: 0 },
        });
      const m = {
        id: "M1",
        chat: { kind: "group", name: "ops" },
        from: { name: "alex", kind: "user" },
        body: "hi",
      };
      if (p === "/v1/inbox") return Response.json({ items: [{ attention: "wake", message: m }] });
      if (p.endsWith("/deliveries/M1/take")) {
        await gate;
        return Response.json({ state: "taken" });
      }
      if (p.endsWith("/messages/M1") && req.method === "GET") return Response.json(m);
      return Response.json({ ok: true });
    },
  });
  return { s, log, release: () => release() };
}

const srv = server();
afterAll(() => srv.s.stop(true));

test("c4: a chat take that returns during the hold starts no chat agent and posts nothing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hmu-chat-take-"));
  keys.save(dir, {
    server: `http://127.0.0.1:${srv.s.port}`,
    server_id: "S",
    project: "shop",
    project_id: "P1",
    agent: "bot",
    agent_id: "A1",
    device_id: "D1",
    store: "file",
    secret: keys.secretOf(keys.generate()),
  });
  const work = mkdtempSync(join(tmpdir(), "hmu-chat-work-"));
  mkdirSync(join(dir, "host", "shop"), { recursive: true });
  writeFileSync(
    hostConfigPath(dir, "shop", "bot"),
    JSON.stringify({
      agent_id: "A1",
      command: ["sh", "-c", `touch ${work}/started; echo the answer`],
      cwd: work,
    }),
  );
  const out: string[] = [];
  const env: Env = {
    configDir: dir,
    out: (t) => out.push(t),
    err: (t) => out.push(t),
    write: () => {},
    var: () => undefined,
    openUrl: () => false,
    sleep: (ms) => Bun.sleep(Math.min(ms, 5)),
    hostname: "box",
    prompt: () => undefined,
    now: () => Date.now(),
  };
  // The chat lane's own Stop follows the worker's (a long lane: it follows the hold).
  const worker = new Stop(false);
  const [own, unlink] = laneStop(worker, "stop", true);
  const done = serveHost(env, "shop/bot", false, own);
  const waitFor = async (f: () => boolean) => {
    const t = Date.now();
    while (!f()) {
      if (Date.now() - t > 20_000) throw new Error("never happened");
      await Bun.sleep(20);
    }
  };
  // The take is asked and not answered yet; the wait of a `--full` drain begins.
  await waitFor(() => srv.log.some((l) => l.endsWith("/deliveries/M1/take")));
  worker.hold();
  expect(own.noNewWork).toBe(true);
  srv.release();
  await done;
  unlink();
  expect(existsSync(join(work, "started"))).toBe(false);
  expect(srv.log.some((l) => l.includes("/ack"))).toBe(false);
  expect(srv.log.some((l) => l.startsWith("POST") && l.endsWith("/messages"))).toBe(false);
  expect(out.join("")).toContain("stopped M1: the worker is draining; no answer is run");
});
