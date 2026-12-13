/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `hmu runner`: whole passes against a local server and a real local
// repository: a claim, the Run, its result on its own ref, the end sent with
// its key; and what a restart after the push finds.

import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { work } from "@hitmeup/proto";
import * as keys from "../src/agentkey.ts";
import { type Env, run } from "../src/index.ts";
import { catalogBlocked, chooseRun } from "../src/route-catalog.ts";
import { Git } from "../src/runner-git.ts";
import { takeSeat } from "../src/worker-lanes-util.ts";
import { within } from "../src/worker-scope.ts";
import { catalogAgent, machineOf, program } from "./runner-limits-support.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "hmu-runner-"));

async function origin(dir: string): Promise<string> {
  const g = new Git(["PATH", "HOME"], { name: "Test Owner", email: "owner@example.org" });
  const plain = async (cwd: string, list: string[]) =>
    Git.said(await g.run(cwd, undefined, list), list);
  const seed = join(dir, "seed");
  mkdirSync(seed, { recursive: true });
  await plain(seed, ["init", "--quiet", "-b", "main"]);
  writeFileSync(join(seed, "README.md"), "# web\n");
  await plain(seed, ["add", "--all"]);
  await plain(seed, ["commit", "--quiet", "-m", "first"]);
  await plain(dir, ["clone", "--quiet", "--bare", "--", seed, join(dir, "origin.git")]);
  return join(dir, "origin.git");
}

function fakeServer(handoff: () => Record<string, unknown>) {
  const state = {
    claimed: 0,
    ended: [] as Record<string, unknown>[],
    withdrawn: [] as unknown[],
    activity: 0,
    renewals: 0,
    onClaim: () => {},
  };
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
      if (p === "/v1/projects/P1/runners")
        return Response.json({ items: [{ agent_id: "A1", device_id: "D1" }] });
      if (p === "/v1/projects/P1/runs/claim") {
        state.claimed += 1;
        state.onClaim();
        return Response.json(
          state.ended.length > 0 || state.claimed > 1 ? { run: null } : handoff(),
        );
      }
      if (p.endsWith("/renew")) {
        state.renewals += 1;
        return Response.json({ ok: true });
      }
      if (p.endsWith("/activity")) {
        state.activity += 1;
        return Response.json({ ok: true });
      }
      if (p.endsWith("/withdraw")) {
        state.withdrawn.push(await req.json());
        return new Response(null, { status: 204 });
      }
      if (p.endsWith("/end")) {
        state.ended.push((await req.json()) as Record<string, unknown>);
        return Response.json({ ticket_state: "Review" });
      }
      return Response.json({ error: { code: "not_found", message: "no" } }, { status: 404 });
    },
  });
  return { server, state };
}

describe("a Runner", () => {
  let url = "";
  const checks = [["sh", "-c", "test -f index.html"]];
  const owner = { name: "Test Owner", email: "owner@example.org" };
  let author: unknown = owner;
  const handoff = () => ({
    run: {
      id: "R1",
      purpose: "build",
      ref: "refs/heads/hmu/web-1/r1",
      fence: 4,
      lease_ms: 600_000,
      lease_remaining_ms: 600_000,
    },
    repo: { name: "web", url, base: "main" },
    profile: { name: "web", rev: 1, repo: "web", checks, timeout_s: 60 },
    author,
    ticket: { name: "web#1", title: "The page" },
    request: { code: "web", title: "Site" },
  });
  let srv = fakeServer(handoff);
  beforeEach(() => {
    srv.server.stop(true);
    srv = fakeServer(handoff);
  });
  afterAll(() => srv.server.stop(true));

  async function setup(extra: Record<string, string> = {}, command?: string) {
    const d = tmp();
    url = await origin(d);
    const dir = join(d, "config");
    keys.save(dir, {
      server: `http://127.0.0.1:${srv.server.port}`,
      server_id: "S",
      project: "shop",
      project_id: "P1",
      agent: "builder",
      agent_id: "A1",
      device_id: "D1",
      store: "file",
      secret: keys.secretOf(keys.generate()),
    });
    mkdirSync(join(dir, "runner", "shop"), { recursive: true });
    writeFileSync(
      join(dir, "runner", "shop", "builder.json"),
      JSON.stringify({
        agent_id: "A1",
        command: [
          "sh",
          "-c",
          command ?? 'echo page > index.html; echo "built the page" > "$HMU_RUN_REPORT"',
        ],
        repos: { web: { url, base: "main" } },
        profiles: { web: { rev: 1, sha256: work.profileDigest("web", 1, "web", checks, 60) } },
        git_env: ["PATH", "HOME"],
      }),
    );
    const out: string[] = [];
    const env: Env = {
      configDir: dir,
      out: (t) => out.push(t),
      err: (t) => out.push(t),
      write: () => {},
      var: (k) => extra[k],
      openUrl: () => false,
      sleep: (ms) => Bun.sleep(Math.min(ms, 5)),
      hostname: "box",
      prompt: () => undefined,
      now: () => Date.now(),
    };
    return { dir, env, out };
  }

  const remoteRef = async (ref: string) => {
    const g = new Git(["PATH", "HOME"]);
    return g.remote(join(tmpdir(), "unused.git"), url, ref).catch(async () => {
      const done = await g.run(tmpdir(), undefined, ["ls-remote", "--", url, ref]);
      return done.out.split("\t")[0];
    });
  };

  for (const fill of ["before claim", "during claim"] as const) {
    test(`a full catalog agent place ${fill} starts no agent Run`, async () => {
      const { dir, env } = await setup();
      const marker = join(dir, "agent-started");
      const agent = catalogAgent("agent", "claude", [program("agent", `touch "${marker}"`)]);
      const { config, c } = machineOf(agent);
      c.catalog.concurrency.per_agent[agent.name] = 1;
      let release: (() => void) | undefined;
      const fillPlace = () => {
        release ??= takeSeat(config, agent.name, 1);
        expect(release).toBeDefined();
      };
      if (fill === "before claim") fillPlace();
      else srv.state.onClaim = fillPlace;
      try {
        const code = await within(
          {
            agentId: "A1",
            policy: join(dir, "runner", "shop", "builder.json"),
            state: join(dir, "worker-runner"),
            router: {
              blocked: async (now) => catalogBlocked(config, c, now),
              choose: (h, now) => chooseRun(config, c, "build", h, env.var, now),
            },
          },
          () => run(["--as", "shop/builder", "runner", "--once"], env),
        );
        expect(code).toBe(0);
        expect(srv.state.claimed).toBe(fill === "before claim" ? 0 : 1);
        expect(srv.state.withdrawn).toEqual(fill === "before claim" ? [] : [{ fence: 4 }]);
        expect(srv.state.ended).toEqual([]);
        expect(srv.state.activity).toBe(0);
        expect(existsSync(marker)).toBe(false);
      } finally {
        release?.();
      }
    });
  }

  test("one Run: claimed, built, pushed to its own ref, its end sent with its key", async () => {
    const { env, out } = await setup();
    const code = await run(["--as", "shop/builder", "runner", "--once"], env);
    expect(out.join("")).toContain("run R1 of web#1: ended; the Ticket is in Review");
    expect(code).toBe(0);
    const [end] = srv.state.ended;
    const result = end?.result as Record<string, unknown>;
    expect(end?.fence).toBe(4);
    expect(typeof end?.key).toBe("string");
    expect(end?.report).toBe("built the page");
    expect((await remoteRef("refs/heads/hmu/web-1/r1"))?.trim()).toBe(result.head_sha as string);
    expect(srv.state.activity).toBeGreaterThan(0);
  }, 30_000);

  test("fallback report contains the answer without stderr", async () => {
    const { env } = await setup(
      {},
      "echo page > index.html; echo answer; yes stderr | head -c 40000 >&2",
    );
    await run(["--as", "shop/builder", "runner", "--once"], env);
    expect(srv.state.ended[0]?.report).toBe("answer");
  }, 30_000);

  test("a Runner that ended after the push sends the same end, with the same key, and never builds again", async () => {
    const first = await setup({ HMU_RUNNER_ENDS_AFTER: "pushed" });
    expect(await run(["--as", "shop/builder", "runner", "--once"], first.env)).not.toBe(0);
    expect(srv.state.ended).toEqual([]);
    const again = { ...first.env, var: () => undefined };
    expect(await run(["--as", "shop/builder", "runner", "--once"], again)).toBe(0);
    expect(srv.state.ended.length).toBe(1);
    expect(first.out.join("").match(/: started/g)?.length).toBe(1);
  }, 30_000);

  /** Run with the machine's git config as `config` says (its own global file, no system one). */
  async function withMachineGit<T>(config: string, f: () => Promise<T>): Promise<T> {
    const kept = [process.env.GIT_CONFIG_GLOBAL, process.env.GIT_CONFIG_NOSYSTEM];
    const count = process.env.GIT_CONFIG_COUNT;
    delete process.env.GIT_CONFIG_COUNT;
    const file = join(tmp(), "gitconfig");
    writeFileSync(file, config);
    process.env.GIT_CONFIG_GLOBAL = file;
    process.env.GIT_CONFIG_NOSYSTEM = "1";
    author = null;
    try {
      return await f();
    } finally {
      author = owner;
      if (count !== undefined) process.env.GIT_CONFIG_COUNT = count;
      if (kept[0] === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = kept[0];
      if (kept[1] === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
      else process.env.GIT_CONFIG_NOSYSTEM = kept[1];
    }
  }

  test("a repository without an author: the build commits as the machine's git config says", async () => {
    await withMachineGit(
      "[user]\n\tname = Studio Owner\n\temail = studio@example.org\n",
      async () => {
        const { env, out } = await setup();
        expect(await run(["--as", "shop/builder", "runner", "--once"], env)).toBe(0);
        expect(out.join("")).toContain("run R1 of web#1: ended");
        const result = srv.state.ended[0]?.result as Record<string, unknown>;
        // Its end names the identity, for the server to keep as the candidate's author.
        expect(result.author).toEqual({ name: "Studio Owner", email: "studio@example.org" });
        const who = Bun.spawnSync(
          [
            "git",
            `--git-dir=${url}`,
            "show",
            "-s",
            "--format=%an <%ae>|%cn <%ce>",
            String(result.head_sha),
          ],
          { stdout: "pipe" },
        );
        expect(who.stdout.toString().trim()).toBe(
          "Studio Owner <studio@example.org>|Studio Owner <studio@example.org>",
        );
      },
    );
  }, 30_000);

  test("a repository without an author on a machine whose git has no identity: the Run fails and says how to set it", async () => {
    await withMachineGit("", async () => {
      const { env } = await setup();
      await run(["--as", "shop/builder", "runner", "--once"], env);
      const [end] = srv.state.ended;
      expect(end?.result ?? null).toBeNull();
      expect(String(end?.failed)).toContain("set git config --global user.name and user.email on ");
    });
  }, 30_000);

  test("a machine whose git config cannot be read: the Run says so, not that an identity is missing", async () => {
    await withMachineGit("[user\n", async () => {
      const { env } = await setup();
      await run(["--as", "shop/builder", "runner", "--once"], env);
      const failed = String(srv.state.ended[0]?.failed);
      expect(failed).toContain("could not be read");
      expect(failed).not.toContain("set git config --global");
    });
  }, 30_000);

  test("a device that is not allowed to run is told how to be", async () => {
    const { env, out } = await setup();
    srv.server.stop(true);
    srv = fakeServer(handoff);
    const k = keys.load(env.configDir, "shop", "builder");
    keys.save(env.configDir, {
      ...(k as keys.AgentKey),
      device_id: "D9",
      server: `http://127.0.0.1:${srv.server.port}`,
    });
    expect(await run(["--as", "shop/builder", "runner", "--once"], env)).not.toBe(0);
    expect(out.join("")).toContain("runner allow builder --device D9");
  }, 30_000);
});
