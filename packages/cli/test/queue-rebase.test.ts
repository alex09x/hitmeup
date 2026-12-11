/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `hmu queue --once` on a candidate rebuilt on a base that moved over the same files: when its
// own patch (git's stable patch-id) is unchanged it is an intent whose checks run again on the
// new commit, never a recheck; a changed patch or a conflict goes the old way.

import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { work } from "@hitmeup/proto";
import * as keys from "../src/agentkey.ts";
import { type Env, run } from "../src/index.ts";
import { Git } from "../src/runner-git.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "hmu-rebase-"));
const owner = { name: "Test Owner", email: "owner@example.org" };
const TICKET_ID = "01abcdefghjkmnpqrstvwxyz00";
const LINES = Array.from({ length: 12 }, (_, i) => `line ${i + 1}\n`).join("");
const GREEN = [["sh", "-c", "test -f lead.txt"]];
const RED = [["sh", "-c", "test ! -f lead.txt"]];

describe("a candidate rebuilt on a moved base", () => {
  const steps: Record<string, unknown>[] = [];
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
        if (body.action === "observed") return json({ state: "done" });
        if (body.action === "red") return json({ state: "ready" });
        if (body.action === "recheck") return json({ state: "review" });
        return json({ ok: true });
      }
      return Response.json({ error: { code: "not_found", message: p } }, { status: 404 });
    },
  });
  afterAll(() => server.stop(true));
  let entry: Record<string, unknown> = {};

  interface Plan {
    /** What the base commit adds on top of the shared start; NOTES.md is a twelve-line file. */
    lead: Record<string, string>;
    checks: string[][];
    notes: string;
  }

  /** The candidate appends a line to NOTES.md and adds page.html; the base moves by `plan.lead`. */
  async function prepared(plan: Plan) {
    const d = tmp();
    const g = new Git(["PATH", "HOME"], owner);
    const plain = async (cwd: string, list: string[]) =>
      Git.said(await g.run(cwd, undefined, list), list);
    const seed = join(d, "seed");
    mkdirSync(seed);
    await plain(seed, ["init", "--quiet", "-b", "main"]);
    writeFileSync(join(seed, "NOTES.md"), LINES);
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
    await commit({ "NOTES.md": plan.notes, "page.html": "<h1>page</h1>\n" }, [
      ...["-m", "The page", "-m", "Ticket: web#1"],
    ]);
    const head = await plain(seed, ["rev-parse", "HEAD"]);
    await plain(seed, ["push", "--quiet", "--", url, "HEAD:refs/heads/hmu/web-1/r1"]);
    await plain(seed, ["checkout", "--quiet", "main"]);
    await commit(plan.lead, ["-m", "Lead"]);
    await plain(seed, ["push", "--quiet", "--", url, "main:refs/heads/main"]);
    const moved = await plain(seed, ["rev-parse", "HEAD"]);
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
    const digest = work.profileDigest("web", 1, "web", plan.checks, 60);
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
      profile: { name: "web", rev: 1, repo: "web", checks: plan.checks, timeout_s: 60 },
      // Accepted by the lead or the reviewer, not by a person: the old comparison would recheck.
      source: {
        base,
        head,
        ref: "refs/heads/hmu/web-1/r1",
        conflicts: [],
        checked: { run: "R1", head, base: moved, profile_rev: 1, checks: [] },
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
    steps.length = 0;
    const code = await run(["--as", "shop/lander", "queue", "--once"], env);
    const acts = steps.map((s) => s.action).filter((a) => a !== "renew");
    const main = (await g.run(d, undefined, ["--git-dir", url, "rev-parse", "main"])).out.trim();
    return { code, acts, said: out.join(""), main, moved, head };
  }

  // The base added lead.txt and changed the first line of NOTES.md; the candidate's own lines
  // (an appended line, page.html) are untouched, but its hunk sits at other offsets and the
  // index lines of its diff are other ones.
  const lead = { "lead.txt": "lead\n", "NOTES.md": `first!\n${LINES}` };
  const mine = `${LINES}appended\n`;

  test("an unchanged patch is an intent, its checks run on the new commit, and no review is made", async () => {
    const r = await prepared({ lead, checks: GREEN, notes: mine });
    expect(r.acts).toEqual(["intent", "observed"]);
    expect(r.said).toContain("web#1: done");
    const intent = steps.find((s) => s.action === "intent") ?? {};
    // Its checks ran again on the new commit (lead.txt is only there), not carried from Run R1.
    expect(intent.checked_by).toBeUndefined();
    expect((intent.checks as { exit: number }[]).map((c) => c.exit)).toEqual([0]);
    expect(intent.old).toBe(r.moved);
    expect(intent.head).not.toBe(r.head);
    expect(r.main).toBe(intent.head as string);
  }, 30_000);

  test("an unchanged patch with a failing check is a refusal, not a landing", async () => {
    const r = await prepared({ lead, checks: RED, notes: mine });
    expect(r.acts).toEqual(["red"]);
    const red = steps.find((s) => s.action === "red") ?? {};
    expect(String(red.why)).toContain("A candidate check did not pass");
    expect(r.main).toBe(r.moved);
  }, 30_000);

  const ID = "0123456789abcdef0123456789abcdef01234567";
  const FAILING = [
    ["with no output", "exit 1"],
    ["after an id and a nonzero exit", `echo "${ID} -"; exit 1`],
  ] as const;
  for (const [name, body] of FAILING) {
    test(`when git patch-id fails ${name}, the whole-diff comparison decides and the candidate is rechecked`, async () => {
      // A `git` on PATH whose `patch-id` fails: both whole-diff commands succeed with
      // different output (the index lines differ), so the old comparison says "changed".
      const bin = tmp();
      const real = Bun.which("git") ?? "git";
      const script = `#!/bin/sh\nfor a in "$@"; do [ "$a" = patch-id ] && { ${body}; }; done\nexec "${real}" "$@"\n`;
      writeFileSync(join(bin, "git"), script, { mode: 0o755 });
      const saved = process.env.PATH;
      process.env.PATH = `${bin}:${saved ?? ""}`;
      try {
        const r = await prepared({ lead, checks: GREEN, notes: mine });
        expect(r.acts).toEqual(["recheck"]);
        expect(r.main).toBe(r.moved);
      } finally {
        process.env.PATH = saved;
      }
    }, 30_000);
  }

  test("a candidate whose own patch changed on the new base is still rechecked", async () => {
    // The base made the candidate's appended line too: the rebuilt patch is only page.html.
    const r = await prepared({
      lead: { "lead.txt": "lead\n", "NOTES.md": mine },
      checks: GREEN,
      notes: mine,
    });
    expect(r.acts).toEqual(["recheck"]);
    expect(r.main).toBe(r.moved);
  }, 30_000);

  test("a candidate that conflicts with the base is red with its conflict evidence", async () => {
    const r = await prepared({
      lead: { "lead.txt": "lead\n", "NOTES.md": `${LINES}other\n` },
      checks: GREEN,
      notes: mine,
    });
    expect(r.acts).toEqual(["red"]);
    const red = steps.find((s) => s.action === "red") ?? {};
    expect(red.why).toBe("The candidate conflicts with the current base.");
    // The conflicted path is named when git can list it (2.38 and later).
    const named = (red.conflicts as { paths: string[] }[]).flatMap((c) => c.paths);
    expect(named.every((p) => p === "NOTES.md")).toBe(true);
  }, 30_000);
});
