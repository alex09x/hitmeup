/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `hmu queue` under a drain, against a local server and a real local
// repository: a drain takes no new candidate, a check already begun is landed
// and recorded as without it, and a real stop still cuts it.

import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { work } from "@hitmeup/proto";
import * as keys from "../src/agentkey.ts";
import { Stop } from "../src/host-stop.ts";
import type { Env } from "../src/index.ts";
import { serveQueue } from "../src/queue.ts";
import { Git } from "../src/runner-git.ts";
import * as kept from "../src/runner-state.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "hmu-drain-queue-"));
const owner = { name: "Test Owner", email: "owner@example.org" };

describe("the Queue under a drain", () => {
  const steps: string[] = [];
  let claims = 0;
  const queries: string[] = [];
  /** What the server does as a claim comes: the test's hook. */
  let onClaim: () => void = () => {};
  let entry: Record<string, unknown> | null = null;
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const p = new URL(req.url).pathname;
      if (p === "/v1/agent-auth/challenge")
        return Response.json({ challenge: "C", expires_at: "2030-01-01T00:00:00Z" });
      if (p === "/v1/agent-auth/session")
        return Response.json({
          token: "tok",
          expires_at: "2030-01-01T00:00:00Z",
          session: { id: "S1", alias: "s1", generation: 0 },
        });
      if (p === "/v1/projects/P1/queue/claim") {
        claims++;
        queries.push(new URL(req.url).search);
        onClaim();
        return Response.json({ entry });
      }
      if (p === "/v1/projects/P1/queue/7/step") {
        const body = (await req.json()) as Record<string, unknown>;
        steps.push(String(body.action));
        if (body.action === "intent") return Response.json({ phase: "landing", state: "landing" });
        if (body.action === "observed") return Response.json({ state: "done" });
        return Response.json({ ok: true });
      }
      return Response.json({ error: { code: "not_found", message: p } }, { status: 404 });
    },
  });
  afterAll(() => server.stop(true));

  /** A Queue device with a real remote holding a candidate the Runner checked. */
  async function prepared(checks: string[][] = []) {
    const d = tmp();
    const g = new Git(["PATH", "HOME"], owner);
    const plain = async (cwd: string, list: string[]) =>
      Git.said(await g.run(cwd, undefined, list), list);
    const seed = join(d, "seed");
    mkdirSync(seed);
    await plain(seed, ["init", "--quiet", "-b", "main"]);
    writeFileSync(join(seed, "README.md"), "# web\n");
    await plain(seed, ["add", "--all"]);
    await plain(seed, ["commit", "--quiet", "-m", "first"]);
    const url = join(d, "origin.git");
    await plain(d, ["clone", "--quiet", "--bare", "--", seed, url]);
    const base = await plain(seed, ["rev-parse", "HEAD"]);
    writeFileSync(join(seed, "index.html"), "<h1>page</h1>\n");
    await plain(seed, ["add", "--all"]);
    await plain(seed, ["commit", "--quiet", "-m", "The page", "-m", "Ticket: web#1"]);
    const head = await plain(seed, ["rev-parse", "HEAD"]);
    await plain(seed, ["push", "--quiet", "--", url, "HEAD:refs/heads/hmu/web-1/r1"]);
    const config = join(d, "config");
    keys.save(config, {
      server: `http://127.0.0.1:${server.port}`,
      server_id: "S",
      project: "shop",
      project_id: "P1",
      agent: "lander",
      agent_id: "A9",
      device_id: "D9",
      store: "file",
      secret: keys.secretOf(keys.generate()),
    });
    mkdirSync(join(config, "queue", "shop"), { recursive: true });
    writeFileSync(
      join(config, "queue", "shop", "lander.json"),
      JSON.stringify({
        agent_id: "A9",
        repo: "web",
        url,
        base: "main",
        profiles: { web: { rev: 1, sha256: work.profileDigest("web", 1, "web", checks, 60) } },
        git_env: ["PATH", "HOME"],
      }),
    );
    entry = {
      id: 7,
      fence: 3,
      name: "web#1",
      title: "The page",
      ticket_id: "01abcdefghjkmnpqrstvwxyz00",
      phase: "checking",
      lease_ms: 600_000,
      author: owner,
      repo: { name: "web", url, base: "main" },
      profile: { name: "web", rev: 1, repo: "web", checks, timeout_s: 60 },
      source: {
        base,
        head,
        ref: "refs/heads/hmu/web-1/r1",
        conflicts: [],
        // With checks of its own the candidate was not checked by a Runner: the Queue runs them.
        ...(checks.length === 0
          ? { checked: { run: "R1", head, base, profile_rev: 1, checks: [] } }
          : {}),
      },
    };
    const out: string[] = [];
    const env: Env = {
      configDir: config,
      out: (t) => out.push(t),
      err: (t) => out.push(t),
      write: () => {},
      var: (k) => (k === "HMU_WORKER_ANY_OS" ? "1" : undefined),
      openUrl: () => false,
      sleep: (ms) => Bun.sleep(Math.min(ms, 5)),
      hostname: "box",
      prompt: () => undefined,
      now: () => Date.now(),
    };
    return { env, out, url, head, g, d };
  }

  const reset = () => {
    steps.length = 0;
    claims = 0;
    queries.length = 0;
    onClaim = () => {};
  };

  test("a draining Queue in an ordinary lane replays a saved claim, replay-only", async () => {
    reset();
    const { env, out } = await prepared();
    entry = null;
    const state = join(env.configDir, "queue-state", "shop", "lander");
    kept.queueAsking(state, (key) => ({ key }));
    const stop = new Stop(false);
    stop.drain();
    await serveQueue(env, "shop/lander", false, stop);
    expect(claims).toBe(1);
    expect(queries).toEqual(["?replay_only=true"]);
    expect(out.join("")).toContain("drained: the Queue takes no new work");
  }, 30_000);

  test("a Queue that is draining claims nothing and returns", async () => {
    reset();
    const { env, out } = await prepared();
    const stop = new Stop(false);
    stop.drain();
    await serveQueue(env, "shop/lander", false, stop);
    expect(claims).toBe(0);
    expect(steps).toEqual([]);
    expect(out.join("")).toContain("drained: the Queue takes no new work");
  }, 30_000);

  test("a drain as a check begins does not cut it: it lands and is recorded, then no new claim", async () => {
    reset();
    const { env, out, url, head, g, d } = await prepared();
    const stop = new Stop(false);
    onClaim = () => stop.drain();
    await serveQueue(env, "shop/lander", false, stop);
    expect(claims).toBe(1);
    expect(steps.filter((a) => a !== "renew")).toEqual(["intent", "observed"]);
    const said = out.join("");
    expect(said).toContain("web#1: checked by Run R1; its checks are not run again");
    expect(said).toContain("web#1: done");
    expect(said).toContain("drained: the Queue takes no new work");
    expect((await g.run(d, undefined, ["ls-remote", "--", url])).out).toContain(
      `${head}\trefs/heads/main`,
    );
  }, 30_000);

  /** A check that says `started`, then waits for `go` (at most about 30 seconds). */
  const slowCheck = (d: string) => [
    [
      "/bin/sh",
      "-c",
      `touch ${d}/started; i=0; while [ ! -f ${d}/go ] && [ $i -lt 600 ]; do sleep 0.05; i=$((i+1)); done`,
    ],
  ];
  const until = async (f: () => boolean) => {
    const t = Date.now();
    while (!f()) {
      if (Date.now() - t > 20_000) throw new Error("never happened");
      await Bun.sleep(50);
    }
  };

  test("a drain while a check is running does not cut it: it lands and is recorded", async () => {
    reset();
    const d = tmp();
    const { env, out, url, head, g } = await prepared(slowCheck(d));
    const stop = new Stop(false);
    const done = serveQueue(env, "shop/lander", false, stop);
    await until(() => existsSync(join(d, "started")));
    stop.drain();
    // The check is not cut by the drain: it still goes on.
    await Bun.sleep(300);
    expect(steps.filter((a) => a !== "renew")).toEqual([]);
    writeFileSync(join(d, "go"), "");
    await done;
    expect(claims).toBe(1);
    expect(steps.filter((a) => a !== "renew")).toEqual(["intent", "observed"]);
    const said = out.join("");
    expect(said).toContain("web#1: done");
    expect(said).toContain("drained: the Queue takes no new work");
    expect((await g.run(d, undefined, ["ls-remote", "--", url])).out).toContain(
      `${head}\trefs/heads/main`,
    );
  }, 60_000);

  test("a stop while a check is running still cuts it", async () => {
    reset();
    const d = tmp();
    const { env, out, url, head, g } = await prepared(slowCheck(d));
    const stop = new Stop(false);
    const done = serveQueue(env, "shop/lander", false, stop);
    await until(() => existsSync(join(d, "started")));
    stop.drain();
    stop.trigger();
    await done;
    expect(claims).toBe(1);
    expect(steps).not.toContain("intent");
    expect(steps).not.toContain("observed");
    expect(out.join("")).not.toContain("web#1: done");
    expect((await g.run(d, undefined, ["ls-remote", "--", url])).out).not.toContain(
      `${head}\trefs/heads/main`,
    );
  }, 60_000);

  test("a stop as a check begins still cuts it", async () => {
    reset();
    const { env, out, url, head, g, d } = await prepared();
    const stop = new Stop(false);
    onClaim = () => {
      stop.drain();
      stop.trigger();
    };
    await serveQueue(env, "shop/lander", false, stop);
    expect(claims).toBe(1);
    expect(steps).not.toContain("intent");
    expect(steps).not.toContain("observed");
    expect(out.join("")).not.toContain("web#1: done");
    expect((await g.run(d, undefined, ["ls-remote", "--", url])).out).not.toContain(
      `${head}\trefs/heads/main`,
    );
  }, 30_000);
});
