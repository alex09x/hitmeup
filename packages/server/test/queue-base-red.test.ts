/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The Queue while the base branch is red (no Rust counterpart): it claims and
// lands nothing, the board names the red commit and the run link, and it goes
// on by itself when the state is green. Entries wait; none is lost or failed.
// While the failed jobs of the base head are rerun (a rerun report) the Queue
// holds every Ticket the same way, until a green or red report.

import { expect, test } from "bun:test";
import { get, post, reqMove, send } from "./board.ts";
import { machineOf, sessionOf } from "./catalog.ts";
import { broadcaster } from "./lease-support.ts";
import { accepted, intent, observed, queueDevice, step, take } from "./queue.ts";
import { allowed, claim, end, ready, runner } from "./runs.ts";
import { call, type Json, ok, team } from "./team.ts";

const URL = "/v1/worker/projects/shop/repos/web/ci/base";
const RUN = "https://github.com/acme/shop/actions/runs/77";
const sha = (c: string) => c.repeat(40);

type Reports = { green: Report; red: Report; rerun: Report };
type Report = (head: string) => Promise<Json>;

/**
 * `github`: the base state comes from GitHub CI; `stand`: from the stand's main check (no GitHub
 * link). `before`: the reports made before the Ticket is accepted and the Queue device enrolled.
 */
async function stand(
  mode: "github" | "stand" = "github",
  before: (r: Reports) => Promise<unknown> = async () => {},
) {
  const t = await team();
  const list = allowed(await ready(t));
  if (mode === "github")
    await ok(send(t, "PUT", t.alex, "/repos/web/link", { github: "https://github.com/Acme/Shop" }));
  else {
    const value = { argv: ["prog", "check"], profile: "check" };
    await ok(send(t, "PUT", t.alex, "/settings/main_check", { value }));
  }
  const machine = await sessionOf(t.srv, await machineOf(t.srv, t.alex, 71));
  const via = mode === "stand" ? { source: "stand", log: "full" } : {};
  const report = (body: Json) =>
    call(t.srv, "POST", URL, machine, { branch: "main", ...via, ...body });
  const green = (head: string) => ok(report({ state: "green", head_sha: head }));
  const red = (head: string) =>
    ok(report({ state: "red", head_sha: head, run_url: RUN, excerpt: "FAIL a.test.ts" }));
  const rerun = (head: string) => ok(report({ state: "rerun", head_sha: head }));
  await before({ green, red, rerun });
  const [b] = await runner(t, "builder", 1);
  await accepted(t, 1, b, list);
  const lander = await queueDevice(t, "lander", 2);
  const ticket = async () => get(t, t.alex, "/requests/site/tickets/1");
  const claim = async (k: string) => ((await ok(take(t, lander, k))).entry ?? null) as Json | null;
  return { t, lander, green, red, rerun, ticket, claim, builder: b, list };
}

test("a red base stops the claim and the board names the red commit and the run", async () => {
  const s = await stand();
  await s.green(sha("a"));
  await s.red(sha("b"));
  expect(await s.claim("one")).toBeNull();
  const tk = await s.ticket();
  expect(tk.queue).toBe("base_red");
  expect(tk.state).toBe("queue");
  expect(String(tk.queue_problem)).toContain(sha("b"));
  expect(String(tk.queue_problem)).toContain(RUN);
  // Asking again changes nothing: the entry waits, whole.
  expect(await s.claim("two")).toBeNull();
  expect((await s.ticket()).state).toBe("queue");
});

test("a green base lets the waiting entry through without a manual step", async () => {
  const s = await stand();
  await s.red(sha("b"));
  expect(await s.claim("one")).toBeNull();
  await s.green(sha("c"));
  const q = await s.claim("two");
  expect(q?.name).toBe("site#1");
  expect((await s.ticket()).queue).toBe("checking");
  expect((await ok(step(s.t, s.lander, q as Json, "intent", intent("a", "b", 0)))).phase).toBe(
    "landing",
  );
  expect((await ok(step(s.t, s.lander, q as Json, "seen", observed("b", true)))).state).toBe(
    "done",
  );
});

test("a base that turns red during the check sends the entry back to waiting, not to failed", async () => {
  const s = await stand();
  await s.green(sha("a"));
  const q = (await s.claim("one")) as Json;
  await s.red(sha("b"));
  const held = await ok(step(s.t, s.lander, q, "intent", intent("a", "b", 0)));
  expect([held.state, held.phase, held.refusals]).toEqual(["queue", "waiting", 0]);
  expect((await s.ticket()).queue).toBe("base_red");
  expect(await s.claim("two")).toBeNull();
  await s.green(sha("c"));
  const again = (await s.claim("three")) as Json;
  expect(again.id).toBe(q.id);
  expect((await ok(step(s.t, s.lander, again, "intent2", intent("a", "b", 0)))).phase).toBe(
    "landing",
  );
});

test("an entry with a landing intent is not pushed when the base turns red; it waits and lands on green", async () => {
  const s = await stand();
  await s.green(sha("a"));
  const q = (await s.claim("one")) as Json;
  const landing = await ok(step(s.t, s.lander, q, "intent", intent("a", "b", 0)));
  expect(landing.phase).toBe("landing");
  await s.red(sha("b"));
  // The worker renews right before it pushes: the server sends the entry back to waiting.
  const held = await ok(step(s.t, s.lander, q, "renew", { action: "renew" }));
  expect([held.state, held.phase, held.refusals]).toEqual(["queue", "waiting", 0]);
  expect((await s.ticket()).queue).toBe("base_red");
  expect(await s.claim("two")).toBeNull();
  await s.green(sha("c"));
  const again = (await s.claim("three")) as Json;
  expect(again.id).toBe(q.id);
  expect((await ok(step(s.t, s.lander, again, "intent2", intent("a", "b", 0)))).phase).toBe(
    "landing",
  );
  expect((await ok(step(s.t, s.lander, again, "seen", observed("b", true)))).state).toBe("done");
});

/** The "fix main" Request of the red period, taken to Building, with one Ticket built and accepted. */
async function fixTicket(s: Awaited<ReturnType<typeof stand>>): Promise<string> {
  const { t } = s;
  const all = (await get(t, t.alex, "/requests")).items as Json[];
  const code = String(all.find((r) => r.title === "fix main")?.code);
  await ok(reqMove(t, t.alex, code, "shaping"));
  const rev = (await get(t, t.alex, `/requests/${code}`)).rev;
  const spec = { spec: "Goal: main is green.\nNon-goals: more.", if_rev: rev };
  await ok(send(t, "PUT", t.alex, `/requests/${code}/spec`, spec));
  await ok(reqMove(t, t.alex, code, "building"));
  const body = { title: "Fix the base", criteria: ["main is green"], profile: "web" };
  await ok(post(t, t.alex, `/requests/${code}/tickets`, body));
  const move = async (to: string) => {
    const path = `/requests/${code}/tickets/1`;
    const at = (await get(t, t.alex, path)).rev;
    return ok(post(t, t.alex, `${path}/move`, { to, if_rev: at }));
  };
  // A Ticket made in a Building Request may be Ready already.
  if ((await get(t, t.alex, `/requests/${code}/tickets/1`)).state !== "ready") await move("ready");
  // The fix main Request lives in #all: its builder's lines there need `broadcast`.
  await broadcaster(t, "builder");
  await broadcaster(t, "lander");
  const h = await ok(claim(t, s.builder, "build-fix", s.list));
  await ok(end(t, s.builder, h.run as Json, "end-fix", 0));
  await move("accepted");
  return code;
}

test("a red base skips the ordinary entry in front and lands the fix main Ticket behind it", async () => {
  const s = await stand();
  await s.green(sha("a"));
  await s.red(sha("b"));
  const code = await fixTicket(s);
  // site#1 is first in the queue order; the fix main Ticket is claimed past it, and lands.
  const q = (await s.claim("one")) as Json;
  expect(q.name).toBe(`${code}#1`);
  const landing = await ok(step(s.t, s.lander, q, "intent", intent("a", "b", 0)));
  expect(landing.phase).toBe("landing");
  expect((await ok(step(s.t, s.lander, q, "seen", observed("b", true)))).state).toBe("done");
  // The ordinary entry stayed waiting, whole, with the reason on the board; nothing else lands.
  const tk = await s.ticket();
  expect([tk.state, tk.queue]).toEqual(["queue", "base_red"]);
  expect(String(tk.queue_problem)).toContain(RUN);
  expect(await s.claim("two")).toBeNull();
  await s.green(sha("c"));
  expect(((await s.claim("three")) as Json).name).toBe("site#1");
});

test("a base made red by a stand report holds the ordinary Ticket and takes the fix main one", async () => {
  const s = await stand("stand");
  await s.green(sha("a"));
  await s.red(sha("b"));
  expect(await s.claim("one")).toBeNull();
  const tk = await s.ticket();
  expect([tk.state, tk.queue]).toEqual(["queue", "base_red"]);
  const code = await fixTicket(s);
  const q = (await s.claim("two")) as Json;
  expect(q.name).toBe(`${code}#1`);
  expect((await ok(step(s.t, s.lander, q, "intent", intent("a", "b", 0)))).phase).toBe("landing");
  expect(await s.claim("three")).toBeNull();
  expect((await s.ticket()).queue).toBe("base_red");
});

test("c3: a rerun report holds the Queue on a green base; a later green admits the Ticket", async () => {
  let held: Json = {};
  // The hold stands before the Ticket is accepted and the Queue device enrolled.
  const s = await stand("github", async (r) => {
    await r.green(sha("a"));
    held = await r.rerun(sha("b"));
  });
  expect(held).toMatchObject({ state: "rerun", head_sha: sha("b"), opened: false, closed: false });
  // Nothing admits it while the hold stands, a claim neither: it stays Accepted, with the reason.
  expect((await s.ticket()).state).toBe("accepted");
  expect(await s.claim("one")).toBeNull();
  const tk = await s.ticket();
  expect([tk.state, tk.queue]).toEqual(["accepted", "base_rerun"]);
  expect(String(tk.queue_problem)).toContain(`failed jobs of base head ${sha("b")}`);
  expect(String(tk.queue_problem)).toContain("The Queue continues when that settles.");
  const board = (await get(s.t, s.t.alex, "/board")).base_ci as Json[];
  expect(board).toMatchObject([{ state: "green", head_sha: sha("a"), rerunning: sha("b") }]);
  // A refresh of the hold changes nothing.
  await s.rerun(sha("b"));
  expect(await s.claim("two")).toBeNull();
  expect((await s.ticket()).state).toBe("accepted");
  // The green report of the head settles it: the next claim admits the Ticket and takes it.
  await s.green(sha("b"));
  const q = await s.claim("three");
  expect(q?.name).toBe("site#1");
  expect(await s.ticket()).toMatchObject({ state: "queue", queue: "checking" });
  const after = (await get(s.t, s.t.alex, "/board")).base_ci as Json[];
  expect(after).toMatchObject([{ state: "green", rerunning: null }]);
});

test("c3: a red report after the rerun shows base_red", async () => {
  const s = await stand("github", async (r) => {
    await r.green(sha("a"));
    await r.rerun(sha("b"));
  });
  expect(await s.claim("one")).toBeNull();
  expect(await s.ticket()).toMatchObject({ state: "accepted", queue: "base_rerun" });
  // Red admits the Ticket as ever, and holds it in the Queue.
  await s.red(sha("b"));
  expect(await s.claim("two")).toBeNull();
  const tk = await s.ticket();
  expect([tk.state, tk.queue]).toEqual(["queue", "base_red"]);
  expect(String(tk.queue_problem)).toContain(RUN);
});

test("c3: a hold that comes while the candidate is checked sends the entry back to waiting", async () => {
  const s = await stand();
  await s.green(sha("a"));
  const q = (await s.claim("one")) as Json;
  await s.rerun(sha("b"));
  const held = await ok(step(s.t, s.lander, q, "intent", intent("a", "b", 0)));
  expect([held.state, held.phase, held.refusals]).toEqual(["queue", "waiting", 0]);
  expect((await s.ticket()).queue).toBe("base_rerun");
  await s.green(sha("b"));
  const again = (await s.claim("two")) as Json;
  expect(again.id).toBe(q.id);
  expect((await ok(step(s.t, s.lander, again, "intent2", intent("a", "b", 0)))).phase).toBe(
    "landing",
  );
});

test("c3: the hold stops the fix main Ticket too, until the red report of the head", async () => {
  const s = await stand();
  await s.green(sha("a"));
  await s.red(sha("b"));
  const code = await fixTicket(s);
  await s.rerun(sha("c"));
  expect(await s.claim("one")).toBeNull();
  expect((await get(s.t, s.t.alex, `/requests/${code}/tickets/1`)).queue).toBe("base_rerun");
  await s.red(sha("c"));
  expect(((await s.claim("two")) as Json).name).toBe(`${code}#1`);
});
