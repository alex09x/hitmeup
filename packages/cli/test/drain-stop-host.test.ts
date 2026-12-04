/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The drain beside the stop (host-stop.ts), and the Host under it: a drain
// takes no new answer, an answer already begun is run, posted and acked as
// without it, and a real stop still cuts the run.

import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as keys from "../src/agentkey.ts";
import { serveHost } from "../src/host.ts";
import { hostConfigPath } from "../src/host-config.ts";
import { Stop } from "../src/host-stop.ts";
import type { Env } from "../src/index.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "hmu-drain-"));

describe("a Stop with a drain", () => {
  test("a drain is reported, set once, and wakes its waiters once", async () => {
    const stop = new Stop(false);
    expect([stop.isDraining, stop.isSet, stop.noNewWork]).toEqual([false, false, false]);
    let woken = 0;
    stop.onDrain(() => woken++);
    const waiting = stop.draining();
    stop.drain();
    stop.drain();
    await waiting;
    expect(woken).toBe(1);
    expect([stop.isDraining, stop.isSet, stop.noNewWork]).toEqual([true, false, true]);
    // Later waiters and subscribers are served at once.
    await stop.draining();
    stop.onDrain(() => woken++);
    expect(woken).toBe(2);
  });

  test("a drain cancels nothing; a stop does, and is a drain's end", async () => {
    const stop = new Stop(false);
    let stopped = 0;
    stop.onStop(() => stopped++);
    stop.drain();
    expect(stopped).toBe(0);
    expect(stop.isSet).toBe(false);
    // A sleep under a drain still waits for its time, not for the drain.
    expect(await stop.sleep(Bun.sleep(20))).toBe(false);
    stop.trigger();
    expect([stopped, stop.isSet, stop.isDraining]).toEqual([1, true, true]);
    // A stop alone also closes the taking of new work, and is no drain.
    const alone = new Stop(false);
    alone.trigger();
    expect([alone.isDraining, alone.noNewWork]).toEqual([false, true]);
  });
});

/** A local server with one wake message M1 and a log of what the host asked. */
function fakeServer() {
  const log: string[] = [];
  const state = { acked: false, sends: [] as Record<string, unknown>[] };
  const server = Bun.serve({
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
      if (p === "/v1/inbox")
        return Response.json({ items: state.acked ? [] : [{ attention: "wake", message: m }] });
      if (p.endsWith("/deliveries/M1/take"))
        return Response.json({ state: state.acked ? "acked" : "taken" });
      if (p.endsWith("/deliveries/M1/ack")) {
        state.acked = true;
        return Response.json({ state: "acked" });
      }
      if (p.endsWith("/messages/M1") && req.method === "GET") return Response.json(m);
      if (p.endsWith("/messages") && req.method === "POST") {
        state.sends.push((await req.json()) as Record<string, unknown>);
        return Response.json({ message: { id: "R1" } });
      }
      return Response.json({ ok: true });
    },
  });
  return { server, log, state };
}

describe("a hosted pass under a drain", () => {
  let srv = fakeServer();
  beforeEach(() => {
    srv.server.stop(true);
    srv = fakeServer();
  });
  afterAll(() => srv.server.stop(true));

  /** A host whose command waits for `go`, after it said `started`. */
  const setup = () => {
    const dir = tmp();
    keys.save(dir, {
      server: `http://127.0.0.1:${srv.server.port}`,
      server_id: "S",
      project: "shop",
      project_id: "P1",
      agent: "bot",
      agent_id: "A1",
      device_id: "D1",
      store: "file",
      secret: keys.secretOf(keys.generate()),
    });
    const work = tmp();
    mkdirSync(join(dir, "host", "shop"), { recursive: true });
    const script = `echo ran >> ${work}/runs; touch ${work}/started; while [ ! -f ${work}/go ]; do sleep 0.05; done; echo the answer`;
    writeFileSync(
      hostConfigPath(dir, "shop", "bot"),
      JSON.stringify({ agent_id: "A1", command: ["sh", "-c", script], cwd: work }),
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
    return { work, env, out };
  };

  const until = async (f: () => boolean) => {
    const t = Date.now();
    while (!f()) {
      if (Date.now() - t > 20_000) throw new Error("never happened");
      await Bun.sleep(20);
    }
  };

  test("a host that is draining takes nothing and returns", async () => {
    const { work, env, out } = setup();
    const stop = new Stop(false);
    stop.drain();
    await serveHost(env, "shop/bot", false, stop);
    expect(srv.log.some((l) => l.includes("/deliveries/"))).toBe(false);
    expect(existsSync(join(work, "runs"))).toBe(false);
    expect(srv.state.sends).toEqual([]);
    expect(srv.state.acked).toBe(false);
    expect(out.join("")).toContain("drained: the host takes no new answers");
  });

  test("a drain during a run lets it finish, post and ack, then the host returns", async () => {
    const { work, env, out } = setup();
    const stop = new Stop(false);
    const done = serveHost(env, "shop/bot", false, stop);
    await until(() => existsSync(join(work, "started")));
    stop.drain();
    // The run is not cut: it is still going, and nothing is posted yet.
    await Bun.sleep(150);
    expect(srv.state.sends).toEqual([]);
    writeFileSync(join(work, "go"), "");
    await done;
    expect(readFileSync(join(work, "runs"), "utf8")).toBe("ran\n");
    expect(srv.state.sends.map((s) => s.body)).toEqual(["the answer"]);
    expect(srv.state.acked).toBe(true);
    expect(out.join("")).toContain("answered M1 from @alex");
    expect(out.join("")).toContain("drained: the host takes no new answers");
    expect(out.join("")).not.toContain("stopped");
  });

  test("a stop during a run still cuts it and posts nothing", async () => {
    const { work, env, out } = setup();
    const stop = new Stop(false);
    const done = serveHost(env, "shop/bot", false, stop);
    await until(() => existsSync(join(work, "started")));
    stop.drain();
    stop.trigger();
    await done;
    expect(srv.state.sends).toEqual([]);
    expect(srv.state.acked).toBe(false);
    expect(out.join("")).toContain("the host was stopped; nothing posted");
  });
});
