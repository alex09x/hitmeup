/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `hmu queue --once` with an accepted already-done candidate: under the claim
// the Queue fetches main and compares it with the candidate's head. Equal: the
// confirm end names that head; different: the main-moved end. Nothing is made
// in the repository (no branch, commit, merge or push). Ordinary candidates
// land as before. The claim is the landing lock: the mock server hands out one
// entry at a time, as the store's claim does, and two Queue workers run against
// it to show how a landing and the confirm check order themselves.

import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { work } from "@hitmeup/proto";
import * as keys from "../src/agentkey.ts";
import { type Env, run } from "../src/index.ts";
import { Git } from "../src/runner-git.ts";

const owner = { name: "Test Owner", email: "owner@example.org" };
const TICKET_ID = "01abcdefghjkmnpqrstvwxyz00";
const EVIDENCE = "index.html:1 has the heading; test/page.test.ts checks it.";

/** An entry of the mock lane: its hand-off and whether an end has settled it. */
interface Slot {
  id: number;
  entry: Record<string, unknown>;
  settled: boolean;
  /** The other members of its batch, handed out with it (a claim that asked for a batch). */
  batch?: Record<string, unknown>[];
}

describe("hmu queue --once, already-done candidates", () => {
  const steps: Record<string, unknown>[] = [];
  const claims: Record<string, unknown>[] = [];
  // What the server saw, in order: claims taken, claims refused (the lane busy), steps but renewals.
  const events: string[] = [];
  let lane: Slot[] = [];
  // The slot whose lease is live. As in the store's claim, nothing else is handed out meanwhile,
  // until an end that settles it (observed, confirm, main-moved) frees the lane.
  let held: number | null = null;
  // Called with each step's entry id and body, before the server answers.
  let onStep: (id: number, body: Record<string, unknown>) => Promise<void> = async () => {};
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
      if (p === "/v1/projects/P1/queue/claim") {
        claims.push((await req.json()) as Record<string, unknown>);
        const next = lane.find((s) => !s.settled);
        if (held !== null || next === undefined) {
          if (held !== null) events.push("busy");
          return json({ entry: null, why: "Another entry is in flight." });
        }
        held = next.id;
        events.push(`claim:${next.id}`);
        return json({ entry: next.entry, ...(next.batch ? { batch: next.batch } : {}) });
      }
      const m = /^\/v1\/projects\/P1\/queue\/(\d+)\/step$/.exec(p);
      if (m !== null) {
        const id = Number(m[1]);
        const body = (await req.json()) as Record<string, unknown>;
        steps.push(body);
        if (body.action !== "renew") events.push(`${id}:${String(body.action)}`);
        await onStep(id, body);
        const settle = (v: unknown) => {
          const slot = lane.find((s) => s.id === id);
          if (slot) slot.settled = true;
          held = null;
          return json(v);
        };
        if (body.action === "intent") return json({ phase: "landing", state: "landing" });
        if (body.action === "observed") return settle({ state: "done" });
        if (body.action === "confirm") return settle({ state: "done", phase: "done" });
        if (body.action === "main_moved") return settle({ state: "review", phase: "retired" });
        // A renewal keeps a claimed entry in checking (a batch pass reads the phase).
        if (body.action === "renew") return json({ ok: true, phase: "checking" });
        return json({ ok: true });
      }
      return Response.json({ error: { code: "not_found", message: p } }, { status: 404 });
    },
  });
  afterAll(() => server.stop(true));

  const g = new Git(["PATH", "HOME"], owner);
  const plain = async (cwd: string, list: string[]) =>
    Git.said(await g.run(cwd, undefined, list), list);

  /** A bare origin whose main is at one commit, and the Queue policy and keys for it. */
  async function world() {
    steps.length = 0;
    claims.length = 0;
    events.length = 0;
    lane = [];
    held = null;
    onStep = async () => {};
    const d = mkdtempSync(join(tmpdir(), "hmu-queue-done-"));
    const seed = join(d, "seed");
    mkdirSync(seed);
    await plain(seed, ["init", "--quiet", "-b", "main"]);
    writeFileSync(join(seed, "index.html"), "<h1>page</h1>\n");
    await plain(seed, ["add", "--all"]);
    await plain(seed, ["commit", "--quiet", "-m", "first"]);
    const url = join(d, "origin.git");
    await plain(d, ["clone", "--quiet", "--bare", "--", seed, url]);
    const main = await plain(seed, ["rev-parse", "HEAD"]);
    /** A Queue worker: its own agent, keys, state and output. Several run side by side. */
    const worker = (agent: string, n: number) => {
      const config = join(d, `config-${agent}`);
      keys.save(config, {
        server: `http://127.0.0.1:${server.port}`,
        server_id: "S",
        project: "shop",
        project_id: "P1",
        agent,
        agent_id: `A${n}`,
        device_id: `D${n}`,
        store: "file",
        secret: keys.secretOf(keys.generate()),
      });
      mkdirSync(join(config, "queue", "shop"), { recursive: true });
      writeFileSync(
        join(config, "queue", "shop", `${agent}.json`),
        JSON.stringify({
          agent_id: `A${n}`,
          repo: "web",
          url,
          base: "main",
          profiles: { web: { rev: 1, sha256: work.profileDigest("web", 1, "web", [], 60) } },
          git_env: ["PATH", "HOME"],
        }),
      );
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
      return { out, queue: () => run(["--as", `shop/${agent}`, "queue", "--once"], env) };
    };
    const first = worker("lander", 9);
    const second = worker("rival", 10);
    /** Land one commit on origin's main, as a person's push would. */
    const advance = async (name: string) => {
      writeFileSync(join(seed, name), `${name}\n`);
      await plain(seed, ["add", "--all"]);
      await plain(seed, ["commit", "--quiet", "-m", name]);
      await plain(seed, ["push", "--quiet", "--", url, "main:refs/heads/main"]);
      return plain(seed, ["rev-parse", "HEAD"]);
    };
    const refs = async () => (await g.run(d, undefined, ["ls-remote", "--", url])).out;
    const common = (id: number) => ({
      id,
      fence: 3,
      name: `web#${id}`,
      title: "The page",
      ticket_id: TICKET_ID,
      phase: "checking",
      lease_ms: 600_000,
      author: owner,
      repo: { name: "web", url, base: "main" },
      profile: { name: "web", rev: 1, repo: "web", checks: [], timeout_s: 60 },
    });
    /** Queue an accepted already-done candidate at `head`: no ref, no commit. */
    const done = (id: number, head: string, more: Record<string, unknown> = {}) => {
      const source = {
        base: head,
        head,
        ref: null,
        conflicts: [],
        already_done: { evidence: EVIDENCE },
      };
      const slot: Slot = { id, settled: false, entry: { ...common(id), source, ...more } };
      lane.push(slot);
      return slot;
    };
    /** Queue an ordinary candidate: one commit on a pushed branch, based on `main`. */
    const ordinary = async (id: number) => {
      await plain(seed, ["checkout", "--quiet", "-B", `cand${id}`, main]);
      writeFileSync(join(seed, `page${id}.html`), "<h1>page</h1>\n");
      await plain(seed, ["add", "--all"]);
      await plain(seed, ["commit", "--quiet", "-m", "The page", "-m", `Ticket: web#${id}`]);
      const head = await plain(seed, ["rev-parse", "HEAD"]);
      const ref = `refs/heads/hmu/web-${id}/r1`;
      await plain(seed, ["push", "--quiet", "--", url, `HEAD:${ref}`]);
      await plain(seed, ["checkout", "--quiet", "main"]);
      const checked = { run: "R1", head, base: main, profile_rev: 1, checks: [] };
      const source = { base: main, head, ref, conflicts: [], checked };
      lane.push({ id, settled: false, entry: { ...common(id), source } });
      return head;
    };
    return { d, seed, url, main, first, second, advance, refs, done, ordinary };
  }

  const actions = () => steps.map((s) => s.action).filter((a) => a !== "renew");
  const mainOf = async (w: { refs: () => Promise<string> }) =>
    /([0-9a-f]{40})\trefs\/heads\/main$/m.exec(await w.refs())?.[1];

  test("main equals the candidate head: a confirm end naming it, and nothing made in the repository", async () => {
    const w = await world();
    w.done(7, w.main);
    const before = await w.refs();
    expect(await w.first.queue()).toBe(0);
    expect(actions()).toEqual(["confirm"]);
    expect(steps.find((s) => s.action === "confirm")).toMatchObject({
      action: "confirm",
      head_sha: w.main,
      fence: 3,
    });
    expect(w.first.out.join("")).toContain("web#7: done");
    // No branch, no commit, no push: the remote is as it was, and no recovery ref was staged.
    expect(await w.refs()).toBe(before);
    expect(before.split("\n").filter(Boolean)).toHaveLength(2);
    expect(before).not.toContain("hmu/");
  }, 30_000);

  test("main differs from the candidate head: a main-moved end with the new head, and no confirm", async () => {
    const w = await world();
    w.done(7, w.main);
    const moved = await w.advance("other.html");
    const before = await w.refs();
    expect(await w.first.queue()).toBe(0);
    expect(actions()).toEqual(["main_moved"]);
    expect(steps.find((s) => s.action === "main_moved")).toMatchObject({ base: moved, fence: 3 });
    expect(steps.some((s) => s.action === "confirm")).toBe(false);
    expect(w.first.out.join("")).toContain("web#7: review");
    expect(await w.refs()).toBe(before);
  }, 30_000);

  test("a landing running at the same time is wholly before the fetch: the check gets the lane only after it, and sees main moved", async () => {
    const w = await world();
    // The landing is ahead in the lane; the already-done entry is behind it.
    const landing = await w.ordinary(8);
    w.done(9, w.main);
    const rival: number[] = [];
    // While the landing holds the lane (its intent is sent), a second Queue worker asks for the
    // next entry: it is refused, so it has fetched nothing and confirmed nothing.
    onStep = async (id, body) => {
      if (id === 8 && body.action === "intent") rival.push(await w.second.queue());
    };
    expect(await w.first.queue()).toBe(0);
    expect(rival).toEqual([0]);
    expect(await mainOf(w)).toBe(landing);
    expect(events).toEqual(["claim:8", "8:intent", "busy", "8:observed"]);
    // Only after the landing is settled does the check run: main is the landed head, not the
    // candidate's, so it ends main-moved with that head and never a confirm.
    expect(await w.second.queue()).toBe(0);
    expect(events.slice(4)).toEqual(["claim:9", "9:main_moved"]);
    expect(steps.find((s) => s.action === "main_moved")).toMatchObject({ base: landing });
    expect(steps.some((s) => s.action === "confirm")).toBe(false);
  }, 60_000);

  test("a landing running at the same time is wholly after the confirm: it cannot start before the confirm named the fetched head", async () => {
    const w = await world();
    // The already-done entry is ahead in the lane; an ordinary landing is behind it.
    w.done(9, w.main);
    const landing = await w.ordinary(10);
    const rival: number[] = [];
    // The second worker asks for the landing before the check fetches (at its lease renewal) and
    // again after the fetch, while the confirm is on its way: both times the lane is busy.
    onStep = async (id, body) => {
      if (id === 9 && (body.action === "renew" || body.action === "confirm"))
        rival.push(await w.second.queue());
    };
    expect(await w.first.queue()).toBe(0);
    expect(rival).toEqual([0, 0]);
    expect(await mainOf(w)).toBe(w.main);
    expect(events).toEqual(["claim:9", "busy", "9:confirm", "busy"]);
    expect(steps.filter((s) => s.action === "confirm")).toEqual([
      expect.objectContaining({ head_sha: w.main }),
    ]);
    // The lane is free after the confirm: now the landing runs, and main moves to its head.
    expect(await w.second.queue()).toBe(0);
    expect(await mainOf(w)).toBe(landing);
    expect(events.slice(4)).toEqual(["claim:10", "10:intent", "10:observed"]);
  }, 60_000);

  test("an ordinary candidate is queued as before: intent, then the observed landing, never a confirm", async () => {
    const w = await world();
    const head = await w.ordinary(7);
    expect(await w.first.queue()).toBe(0);
    expect(actions()).toEqual(["intent", "observed"]);
    expect(steps.some((s) => s.action === "confirm" || s.action === "main_moved")).toBe(false);
    expect(await mainOf(w)).toBe(head);
  }, 30_000);

  test("already-done members of a batch are each confirmed against main under the claim, never prepared", async () => {
    const w = await world();
    const lead = w.done(7, w.main, { batch_id: 7, batch_pos: 0 });
    lead.batch = [{ ...lead.entry, id: 8, name: "web#8", batch_pos: 1 }];
    const before = await w.refs();
    expect(await w.first.queue()).toBe(0);
    expect(events).toEqual(["claim:7", "7:confirm", "8:confirm"]);
    expect(steps.filter((s) => s.action === "confirm")).toEqual([
      expect.objectContaining({ head_sha: w.main, fence: 3 }),
      expect.objectContaining({ head_sha: w.main, fence: 3 }),
    ]);
    const out = w.first.out.join("");
    expect(out).toContain("web#7: done");
    expect(out).toContain("web#8: done");
    expect(out).toContain("batch of 2: landed 2, returned 0, rebuilt 0, no check run");
    expect(await w.refs()).toBe(before);
  }, 30_000);

  test("a claim saved without the batch flag replays without it; the next claim asks for a batch", async () => {
    const w = await world();
    w.done(7, w.main);
    w.done(9, w.main);
    // An older worker sent this claim (no flag) and stopped before it heard the answer.
    const state = join(w.d, "config-lander", "queue-state", "shop", "lander");
    mkdirSync(state, { recursive: true });
    const key = "a".repeat(32);
    writeFileSync(join(state, "claim.json"), JSON.stringify({ key, repo: "web", allowed: [] }));
    expect(await w.first.queue()).toBe(0);
    expect(await w.first.queue()).toBe(0);
    expect(claims.map((c) => [c.key === key, c.batch])).toEqual([
      [true, false],
      [false, true],
    ]);
    expect(actions()).toEqual(["confirm", "confirm"]);
  }, 30_000);
});
