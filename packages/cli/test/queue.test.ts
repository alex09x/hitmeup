/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `hmu queue --once` against a local server and a real local repository:
// a candidate the Runner checked lands on the base as a fast-forward, the
// remote is read back, the landing recorded, and its recovery ref removed.

import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { work } from "@hitmeup/proto";
import * as keys from "../src/agentkey.ts";
import { type Env, run } from "../src/index.ts";
import { Git } from "../src/runner-git.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "hmu-queue-"));
const owner = { name: "Test Owner", email: "owner@example.org" };
const TICKET_ID = "01abcdefghjkmnpqrstvwxyz00";

describe("hmu queue --once", () => {
  const steps: Record<string, unknown>[] = [];
  let entry: Record<string, unknown> = {};
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const p = new URL(req.url).pathname;
      const json = (v: unknown) => Response.json(v);
      if (p === "/v1/agent-auth/challenge")
        return json({ challenge: "C", expires_at: "2030-01-01T00:00:00Z" });
      if (p === "/v1/agent-auth/session")
        return json({
          token: "tok",
          expires_at: "2030-01-01T00:00:00Z",
          session: { id: "S1", alias: "s1", generation: 0 },
        });
      if (p === "/v1/projects/P1/queue/claim") return json({ entry });
      if (p === "/v1/projects/P1/queue/7/step") {
        const body = (await req.json()) as Record<string, unknown>;
        steps.push(body);
        if (body.action === "intent") return json({ phase: "landing", state: "landing" });
        if (body.action === "observed" || body.action === "contained")
          return json({ state: "done" });
        if (body.action === "red") return json({ state: "ready" });
        if (body.action === "recheck") return json({ state: "review" });
        return json({ ok: true });
      }
      return Response.json({ error: { code: "not_found", message: p } }, { status: 404 });
    },
  });
  afterAll(() => server.stop(true));

  test("a checked candidate fast-forwards the base, is read back, recorded, and its recovery ref goes", async () => {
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
    const digest = work.profileDigest("web", 1, "web", [], 60);
    mkdirSync(join(config, "queue", "shop"), { recursive: true });
    writeFileSync(
      join(config, "queue", "shop", "lander.json"),
      JSON.stringify({
        agent_id: "A9",
        repo: "web",
        url,
        base: "main",
        profiles: { web: { rev: 1, sha256: digest } },
        git_env: ["PATH", "HOME"],
      }),
    );
    entry = {
      id: 7,
      fence: 3,
      name: "web#1",
      title: "The page",
      ticket_id: TICKET_ID,
      phase: "checking",
      lease_ms: 600_000,
      author: owner,
      repo: { name: "web", url, base: "main" },
      profile: { name: "web", rev: 1, repo: "web", checks: [], timeout_s: 60 },
      source: {
        base,
        head,
        ref: "refs/heads/hmu/web-1/r1",
        conflicts: [],
        checked: { run: "R1", head, base, profile_rev: 1, checks: [] },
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
    const code = await run(["--as", "shop/lander", "queue", "--once"], env);
    const said = out.join("");
    expect(said).toContain("web#1: checked by Run R1; its checks are not run again");
    expect(said).toContain("web#1: done");
    expect(code).toBe(0);
    // The lease is renewed first and as the checks go on (the test's sleep is short).
    expect(steps[0]?.action).toBe("renew");
    expect(steps.map((s) => s.action).filter((a) => a !== "renew")).toEqual(["intent", "observed"]);
    expect(steps.find((s) => s.action === "intent")).toMatchObject({
      old: base,
      head,
      checked_by: "R1",
      fence: 3,
    });
    const remote = (await g.run(d, undefined, ["ls-remote", "--", url])).out;
    expect(remote).toContain(`${head}\trefs/heads/main`);
    expect(remote).not.toContain("refs/heads/hmu/queue/");
  }, 30_000);

  type Scenario = "accepted" | "unaccepted" | "conflict" | "contained";

  /** A real repository whose candidate, for `scenario`, meets a base that moved (or already holds it). */
  async function prepared(scenario: Scenario, extra: Record<string, unknown> = {}) {
    const d = tmp();
    const g = new Git(["PATH", "HOME"], owner);
    const plain = async (cwd: string, list: string[]) =>
      Git.said(await g.run(cwd, undefined, list), list);
    const seed = join(d, "seed");
    mkdirSync(seed);
    await plain(seed, ["init", "--quiet", "-b", "main"]);
    writeFileSync(join(seed, "NOTES.md"), "x\n");
    await plain(seed, ["add", "--all"]);
    await plain(seed, ["commit", "--quiet", "-m", "first"]);
    const url = join(d, "origin.git");
    await plain(d, ["clone", "--quiet", "--bare", "--", seed, url]);
    const base = await plain(seed, ["rev-parse", "HEAD"]);
    const commit = async (files: Record<string, string>, m: string[]) => {
      for (const [file, text] of Object.entries(files)) writeFileSync(join(seed, file), text);
      await plain(seed, ["add", "--all"]);
      await plain(seed, ["commit", "--quiet", ...m]);
    };
    await plain(seed, ["checkout", "--quiet", "-b", "cand"]);
    // The agent's resolution touches NOTES.md; the lead's commit on the base touches it too.
    const mine = scenario === "conflict" ? "agent\n" : "x\nshared\n";
    const page = { "NOTES.md": mine, "page.html": "<h1>page</h1>\n" };
    await commit(page, ["-m", "The page", "-m", "Ticket: web#1"]);
    const head = await plain(seed, ["rev-parse", "HEAD"]);
    await plain(seed, ["push", "--quiet", "--", url, "HEAD:refs/heads/hmu/web-1/r1"]);
    if (scenario === "contained") await plain(seed, ["push", "--quiet", "--", url, "HEAD:main"]);
    else {
      await plain(seed, ["checkout", "--quiet", "main"]);
      const lead = scenario === "conflict" ? "lead\n" : "x\nshared\n";
      await commit({ "NOTES.md": lead }, ["-m", "Lead"]);
      await plain(seed, ["push", "--quiet", "--", url, "main:refs/heads/main"]);
    }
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
        profiles: { web: { rev: 1, sha256: work.profileDigest("web", 1, "web", [], 60) } },
        git_env: ["PATH", "HOME"],
      }),
    );
    const evidence = [{ base, paths: ["NOTES.md"], diff: "-x\n+shared\n" }];
    entry = {
      id: 7,
      fence: 3,
      name: "web#1",
      title: "The page",
      ticket_id: TICKET_ID,
      phase: "checking",
      lease_ms: 600_000,
      author: owner,
      repo: { name: "web", url, base: "main" },
      profile: { name: "web", rev: 1, repo: "web", checks: [], timeout_s: 60 },
      source: {
        base,
        head,
        ref: "refs/heads/hmu/web-1/r1",
        conflicts: scenario === "accepted" ? evidence : [],
        person_accepted: scenario === "accepted",
        checked: { run: "R1", head, base, profile_rev: 1, checks: [] },
        ...((extra.source as object | undefined) ?? {}),
      },
      ...Object.fromEntries(Object.entries(extra).filter(([k]) => k !== "source")),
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
    steps.length = 0;
    const code = await run(["--as", "shop/lander", "queue", "--once"], env);
    const acts = steps.map((s) => s.action).filter((a) => a !== "renew");
    return { code, acts, said: out.join(""), url, d, g };
  }

  test("a conflict resolution a person accepted lands on a moved base as an intent", async () => {
    const r = await prepared("accepted");
    expect(r.code).toBe(0);
    expect(r.acts).toEqual(["intent", "observed"]);
    expect(r.said).toContain("web#1: done");
    const intent = steps.find((s) => s.action === "intent") ?? {};
    expect((intent as { checked_by?: unknown }).checked_by).toBeUndefined();
    const remote = (await r.g.run(r.d, undefined, ["ls-remote", "--", r.url])).out;
    expect(remote).toContain(`${String(intent.head)}\trefs/heads/main`);
  }, 30_000);

  test("the reviewer's landing note lands once in the body, after the Ticket line and before Fixes", async () => {
    const note = "Wording as the reviewer asked.";
    const r = await prepared("accepted", {
      source: { landing_note: note },
      issue: 5,
      issue_final: true,
    });
    expect(r.acts).toEqual(["intent", "observed"]);
    const body = await Git.said(
      await r.g.run(r.d, undefined, ["--git-dir", r.url, "log", "-1", "--format=%B", "main"]),
      ["log"],
    );
    expect(body.trimEnd()).toBe(`The page\n\nTicket: web#1\n\n${note}\nFixes #5`);
    expect(body.split(note).length).toBe(2);
  }, 30_000);

  test("a landing note with an attribution line is refused, not landed", async () => {
    const r = await prepared("accepted", {
      source: { landing_note: "Fine.\nCo-Authored-By: Someone <a@b.example>" },
    });
    expect(r.acts).toEqual(["red"]);
    const red = steps.find((s) => s.action === "red") ?? {};
    expect(String(red.why)).toContain("landing note");
  }, 30_000);

  test("the same resolution without a person's Accept is checked again, not landed", async () => {
    const r = await prepared("unaccepted");
    expect(r.acts).toEqual(["recheck"]);
  }, 30_000);

  test("a candidate the base already holds is reported as landed, with no intent", async () => {
    const r = await prepared("contained");
    expect(r.code).toBe(0);
    expect(r.acts).toEqual(["contained"]);
    const sent = steps.find((s) => s.action === "contained") ?? {};
    const remote = (await r.g.run(r.d, undefined, ["ls-remote", "--", r.url])).out;
    expect(remote).toContain(`${String(sent.base)}\trefs/heads/main`);
    expect(r.said).toContain("web#1: done");
  }, 30_000);

  test("a candidate that conflicts with the moved base is red, not a Review", async () => {
    const r = await prepared("conflict");
    expect(r.acts).toEqual(["red"]);
    const red = steps.find((s) => s.action === "red") ?? {};
    expect(red.why).toBe("The candidate conflicts with the current base.");
    expect(red.manual).toBeUndefined();
    expect(r.said).toContain("web#1: ready");
    // It names the base the candidate did not merge with and the conflicted file; git before
    // 2.38 cannot list the conflicted paths (`merge-tree --write-tree`), so it names none.
    const remote = (await r.g.run(r.d, undefined, ["ls-remote", "--", r.url, "refs/heads/main"]))
      .out;
    const v = /(\d+)\.(\d+)/.exec(Bun.spawnSync(["git", "--version"]).stdout.toString());
    const listed = v !== null && (Number(v[1]) > 2 || (Number(v[1]) === 2 && Number(v[2]) >= 38));
    expect(red.conflicts).toEqual(
      listed ? [{ base: remote.split("\t")[0], paths: ["NOTES.md"], diff: null }] : [],
    );
  }, 30_000);
});
