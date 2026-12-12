/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The Queue lands accepted Tickets (crates/hmu/tests/cli_queue.rs with
// cli_queue/landing.rs, shape.rs and delegation.rs): a conflict resolved and
// every fix round landed as one commit; a lost push answer recovered; one
// sentence shaped into Tickets that land in order; peer work admitted.

import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { manualClock } from "@hitmeup/server/src/clock.ts";
import { EXIT_OK } from "../src/index.ts";
import { session } from "../src/io.ts";
import { Harness } from "./harness.ts";
import { ok } from "./hosting.ts";
import {
  agent,
  git,
  pass,
  passAs,
  policy,
  policyFor,
  results,
  shop,
  shopRepo,
} from "./runner-support.ts";

// Process tests run real commands and servers.
setDefaultTimeout(120_000);

/** The Queue worker is for macOS; its tests run it anywhere. */
const ANY_OS = { HMU_WORKER_ANY_OS: "1" };

type Json = Record<string, unknown>;

const info = async (h: Harness, name: string) =>
  JSON.parse(await ok(h, ["-p", "shop", "--json", "ticket", "show", name])) as Json;

async function accept(h: Harness, name: string): Promise<Json> {
  const v = await info(h, name);
  await ok(h, ["-p", "shop", "ticket", "accept", name, "--if-rev", String(v.rev)]);
  return v;
}

/** One Queue pass: its status and what it printed. */
async function queueSaid(h: Harness, crash: boolean): Promise<[number, string]> {
  const vars = crash
    ? { ...h.vars, ...ANY_OS, HMU_QUEUE_ENDS_AFTER_PUSH: "1" }
    : { ...h.vars, ...ANY_OS };
  const status = await h.run(["--as", "shop/lander", "queue", "--once"], vars);
  return [status, h.out.take()];
}
const queue = async (h: Harness, crash: boolean) => (await queueSaid(h, crash))[0];

const keys = (h: Harness, actor: string) =>
  JSON.parse(readFileSync(join(h.configDir(), "agents/shop", `${actor}.json`), "utf8")) as Json;

async function enrollQueue(h: Harness, origin: string): Promise<void> {
  await ok(h, ["-p", "shop", "agent", "new", "lander"]);
  await ok(h, ["agent", "enroll", "shop/lander"]);
  await ok(h, ["-p", "shop", "group", "add", "dev", "lander"]);
  const k = keys(h, "lander");
  const message = await ok(h, [
    "-p",
    "shop",
    "queue",
    "enroll",
    "lander",
    "--repo",
    "web",
    "--device",
    String(k.device_id),
  ]);
  expect(message).toContain("exclusive Queue write access");
  const profile = JSON.parse(
    await ok(h, ["-p", "shop", "--json", "profile", "show", "web"]),
  ) as Json;
  const file = join(h.configDir(), "queue/shop/lander.json");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(
    file,
    JSON.stringify({
      agent_id: k.agent_id,
      repo: "web",
      url: origin,
      base: "main",
      profiles: { web: { rev: profile.rev, sha256: profile.sha256 } },
      git_env: ["HOME", "PATH"],
    }),
  );
}

async function allow(h: Harness, name: string, family: string): Promise<void> {
  await ok(h, [
    "-p",
    "shop",
    "runner",
    "allow",
    name,
    "--device",
    String(keys(h, name).device_id),
    "--family",
    family,
  ]);
}

async function agentWithPolicy(
  h: Harness,
  name: string,
  role: string,
  family: string,
  command: string,
) {
  await ok(h, ["-p", "shop", "agent", "new", name, "--roles", role]);
  await ok(h, ["agent", "enroll", `shop/${name}`]);
  await ok(h, ["-p", "shop", "group", "add", "dev", name]);
  await allow(h, name, family);
  policyFor(h, name, command);
  for (const what of ["repo", "profile"])
    await ok(h, ["--as", `shop/${name}`, "runner", "trust", what, "web", "--yes"]);
}

/** Whether git has `merge-tree --write-tree` (2.38 and later), which conflict resolution uses. */
const writeTree = (() => {
  const m = /(\d+)\.(\d+)/.exec(Bun.spawnSync(["git", "--version"]).stdout.toString());
  return m !== null && (Number(m[1]) > 2 || (Number(m[1]) === 2 && Number(m[2]) >= 38));
})();

const run = (t: Json, n = 0) => (t.runs as Json[])[n] as Json;
const g = (h: Harness, origin: string, ...args: string[]) =>
  git(h.dir, ["--git-dir", origin, ...args]);

test.skipIf(!writeTree)(
  "a queue conflict is resolved and all fix rounds land as one commit",
  async () => {
    const h = await Harness.start();
    const build = agent(
      h.dir,
      "conflict-writer",
      `
case "$1" in
  *"Resolve a conflict with the current base"*)
    grep -q 'NOTES.md' ../conflicted-paths.txt || exit 6
    grep -q '^<<<<<<< ' NOTES.md && grep -qx hitmeup ../base/NOTES.md &&
      grep -q 'no scripts' ../candidate/NOTES.md || exit 7
    case "$1" in *"Base lines that must stay"*"hitmeup"*) ;; *) exit 8 ;; esac
    printf '%s\\n' 'The hitmeup page has no scripts.' > NOTES.md ;;
  *"Review findings and reasons"*"Base lines that must stay"*)
    printf '%s\\n' 'The page is ready.' hitmeup 'The hitmeup page has no scripts.' > NOTES.md ;;
  *"Ticket site#2:"*) echo 'The hitmeup page has no scripts.' > NOTES.md ;;
  *) printf '%s\\n' 'The page is ready.' hitmeup > NOTES.md ;;
esac`,
    );
    const origin = await shop(h, build, [["test", "-f", "NOTES.md"]]);
    policy(h, build);
    expect((await pass(h))[0]).toBe(EXIT_OK);
    const one = await accept(h, "site#1");
    const firstSha = String(run(one).head_sha);
    await ok(h, [
      "-p",
      "shop",
      "ticket",
      "new",
      "site",
      "Second change",
      "--profile",
      "web",
      "--criterion",
      "The page has no scripts",
    ]);
    expect((await pass(h))[0]).toBe(EXIT_OK);
    const two = await accept(h, "site#2");
    const earlier = String(run(two).head_sha);
    await enrollQueue(h, origin);
    expect(await queue(h, false)).toBe(EXIT_OK);
    expect(await queue(h, false)).toBe(EXIT_OK);
    const back = await info(h, "site#2");
    // The first conflict with a base that moved on starts a rebase Run, which is no fix round.
    expect([back.state, back.fix_round]).toEqual(["ready", 0]);
    expect(await ok(h, ["-p", "shop", "chat", "#dev"])).toContain(
      "site#2: Queue refused the candidate",
    );
    await ok(h, ["-p", "shop", "agent", "new", "reviewer", "--roles", "reviewer"]);
    await ok(h, ["agent", "enroll", "shop/reviewer"]);
    await ok(h, ["-p", "shop", "group", "add", "dev", "reviewer"]);
    for (const [actor, family] of [
      ["builder", "build-family"],
      ["reviewer", "review-family"],
    ] as const)
      await allow(h, actor, family);
    const reviewer = agent(
      h.dir,
      "conflict-reviewer",
      `
grep -q 'no scripts' NOTES.md || exit 9
case "$1" in *"preserve_base"*"conflicts"*) ;; *"conflicts"*"preserve_base"*) ;; *) exit 10 ;; esac
if grep -qx hitmeup NOTES.md; then
  printf '%s' '{"criteria":[{"id":"c1","outcome":"met"},{"id":"preserve_base","outcome":"met"}]}' > "$HMU_RUN_VERDICT"
else
  case "$1" in *"-hitmeup"*) ;; *) exit 11 ;; esac
  printf '%s' '{"criteria":[{"id":"c1","outcome":"met"},{"id":"preserve_base","outcome":"not_met","reason":"The base line hitmeup was dropped."}]}' > "$HMU_RUN_VERDICT"
fi`,
    );
    policyFor(h, "reviewer", reviewer);
    for (const kind of ["repo", "profile"])
      await ok(h, ["--as", "shop/reviewer", "runner", "trust", kind, "web", "--yes"]);
    expect((await pass(h))[0]).toBe(EXIT_OK);
    const fixed = await info(h, "site#2");
    expect(fixed.state).toBe("review");
    const bad = String(run(fixed).head_sha);
    const conflicts = (run(fixed).facts as Json).conflicts as Json[];
    expect(String(conflicts[0]?.diff)).toContain("-hitmeup");
    expect((await passAs(h, "shop/reviewer"))[0]).toBe(EXIT_OK);
    const returned = await info(h, "site#2");
    expect([returned.state, returned.fix_round]).toEqual(["ready", 1]);
    const criteria = (run(returned).verdict as Json).criteria as Json[];
    expect(criteria.some((c) => c.id === "preserve_base" && c.outcome === "not_met")).toBe(true);
    expect(g(h, origin, "rev-parse", "main")).toBe(firstSha);
    expect((await pass(h))[0]).toBe(EXIT_OK);
    const repaired = await info(h, "site#2");
    expect(repaired.state).toBe("review");
    const head = String(run(repaired).head_sha);
    expect((await passAs(h, "shop/reviewer"))[0]).toBe(EXIT_OK);
    expect((await info(h, "site#2")).state).toBe("queue");
    // Every fix round's result was pushed as a Run branch before the landing.
    const before = results(origin);
    expect(before.some(([, sha]) => sha === earlier)).toBe(true);
    expect(before.some(([, sha]) => sha === bad)).toBe(true);
    expect(await queue(h, false)).toBe(EXIT_OK);
    expect((await info(h, "site#2")).state).toBe("done");
    expect(g(h, origin, "rev-parse", "main")).toBe(head);
    expect(g(h, origin, "rev-parse", `${bad}^1`)).toBe(firstSha);
    expect(g(h, origin, "show", "-s", "--format=%P", head)).toBe(firstSha);
    expect(g(h, origin, "rev-list", "--count", `${firstSha}..${head}`)).toBe("1");
    // The landing closed the Request: the same Queue pass cleaned its Run branches.
    const refs = results(origin);
    expect(refs.some(([, sha]) => sha === earlier)).toBe(false);
    expect(refs.some(([, sha]) => sha === bad)).toBe(false);
    expect(g(h, origin, "show", "main:NOTES.md")).toBe(
      "The page is ready.\nhitmeup\nThe hitmeup page has no scripts.",
    );
  },
);

test("the queue recovers a lost push answer and lands the next ticket on the new base", async () => {
  const h = await Harness.start();
  const builder = agent(
    h.dir,
    "writer",
    "case \"$1\" in *'Ticket site#2:'*) echo second > second.txt ;; *) echo first > first.txt ;; esac",
  );
  const checkPaths = `test -d "$HOME" && test -n "$HMU_CHECK_BASE" && test -n "$HMU_CHECK_HEAD" || exit 1
if test -f second.txt; then file=second.txt; else file=first.txt; fi
printf '%s\\0' "$file" | cmp - "$HMU_CHECK_CHANGED_PATHS"`;
  const origin = await shop(h, builder, [["/bin/sh", "-c", checkPaths]]);
  policy(h, builder);
  expect((await pass(h))[0]).toBe(EXIT_OK);
  const first = await accept(h, "site#1");
  const firstSha = String(run(first).head_sha);
  // Ready at once: its Request is building and nothing blocks it.
  await ok(h, ["-p", "shop", "ticket", "new", "site", "Second change", "--profile", "web"]);
  expect((await pass(h))[0]).toBe(EXIT_OK);
  const second = await accept(h, "site#2");
  const secondSha = String(run(second).head_sha);
  expect(g(h, origin, "show", "-s", "--format=%B", secondSha)).toBe(
    "Second change\n\nTicket: site#2",
  );
  // The Queue's new merge commit must still use the build's original pair.
  await ok(h, [
    "-p",
    "shop",
    "repo",
    "set",
    "web",
    "--url",
    origin,
    "--author-name",
    "Changed Owner",
    "--author-email",
    "changed@example.org",
  ]);
  await enrollQueue(h, origin);
  // The base did not move: the commit the Runner checked lands on its checks.
  const [code, said] = await queueSaid(h, true);
  expect(code).not.toBe(EXIT_OK);
  expect(said).toContain(`site#1: checked by Run ${run(first).id}; its checks are not run again`);
  expect(h.err.take()).toContain("ended after the base update");
  expect((await info(h, "site#1")).queue).toBe("landing");
  expect(g(h, origin, "rev-parse", "main")).toBe(firstSha);
  // The successful head is in history, and the recovery ref is no longer
  // needed to prove it.
  const tree = g(h, origin, "rev-parse", "main^{tree}");
  const advanced = g(
    h,
    origin,
    "commit-tree",
    tree,
    "-p",
    firstSha,
    "-m",
    "Advance the fixture base",
  );
  g(h, origin, "update-ref", "refs/heads/main", advanced, firstSha);
  const recovery = g(h, origin, "for-each-ref", "--format=%(refname)", "refs/heads/hmu/queue");
  g(h, origin, "update-ref", "-d", recovery);
  expect(await queue(h, false)).toBe(EXIT_OK);
  expect((await info(h, "site#1")).state).toBe("done");
  expect((await info(h, "site#2")).state).toBe("queue");
  await ok(h, ["-p", "shop", "ticket", "edit", "site#2", "--title", "Later board label"]);
  // The base moved past the Runner's: the Queue checks its merge itself.
  const [code2, said2] = await queueSaid(h, false);
  expect(code2).toBe(EXIT_OK);
  expect(said2).not.toContain("checked by Run");
  expect((await info(h, "site#2")).state).toBe("done");
  expect(g(h, origin, "log", "-1", "--format=%an|%ae|%cn|%ce", "main")).toBe(
    "Test Owner|owner@example.org|Test Owner|owner@example.org",
  );
  expect(g(h, origin, "show", "-s", "--format=%B", "main")).toBe("Second change\n\nTicket: site#2");
  // Both Tickets landed, so the Request is closed: the Queue's cleaning has
  // deleted its Run branches and no recovery ref is left.
  const held = results(origin);
  expect(held.some(([name]) => name.startsWith("refs/heads/hmu/queue/"))).toBe(false);
  expect(held.some(([, sha]) => sha === secondSha || sha === firstSha)).toBe(false);
  expect(g(h, origin, "rev-parse", "main^1")).toBe(advanced);
  expect(g(h, origin, "show", "-s", "--format=%P", "main")).toBe(advanced);
  expect(g(h, origin, "rev-list", "--count", `${advanced}..main`)).toBe("1");
  // The reviewed attempt is not main's head: the Queue made its own merge.
  expect(g(h, origin, "rev-parse", "main")).not.toBe(secondSha);
});

test("the landing check removes {changed_paths} and runs the whole suite", async () => {
  const h = await Harness.start();
  const build = agent(h.dir, "writer", "echo page > page.txt");
  const seen = join(h.dir, "landing-args.txt");
  // Fails when it gets any argument (the literal placeholder included); records each run.
  const script = `echo "args=$#" >> '${seen}'; test "$#" -eq 0`;
  const origin = await shop(h, build, [["/bin/sh", "-c", script, "check", "{changed_paths}"]]);
  policy(h, build);
  expect((await pass(h))[0]).toBe(EXIT_OK);
  await accept(h, "site#1");
  // Move the base so that the Queue checks its own merge instead of trusting the Runner's.
  const main = g(h, origin, "rev-parse", "main");
  const tree = g(h, origin, "rev-parse", "main^{tree}");
  const next = g(h, origin, "commit-tree", tree, "-p", main, "-m", "Advance the base");
  g(h, origin, "update-ref", "refs/heads/main", next, main);
  await enrollQueue(h, origin);
  const before = readFileSync(seen, "utf8").split("\n").filter(Boolean).length;
  const [code, said] = await queueSaid(h, false);
  expect(code).toBe(EXIT_OK);
  expect(said).not.toContain("checked by Run");
  expect((await info(h, "site#1")).state).toBe("done");
  const runs = readFileSync(seen, "utf8").split("\n").filter(Boolean);
  expect(runs.length).toBeGreaterThan(before);
  expect(new Set(runs)).toEqual(new Set(["args=0"]));
});

const BRIEF = "Add a Team note and link to it from the landing page.";
const request = async (h: Harness, code = "site") =>
  JSON.parse(await ok(h, ["-p", "shop", "--json", "request", "show", code])) as Json;

test("one sentence reaches the queue with a generated dependency order", async () => {
  const h = await Harness.start();
  const build = agent(
    h.dir,
    "build-plan",
    `
case "$1" in
  *"Ticket site#1:"*) printf '# Team\\n' > TEAM.md ;;
  *"Ticket site#2:"*) test -f TEAM.md || exit 11; printf '<a href="TEAM.md">Team</a>\\n' > index.html ;;
  *) exit 12 ;;
esac`,
  );
  const origin = await shopRepo(h, build, [["true"]]);
  await allow(h, "builder", "build-family");
  policy(h, build);
  const coordinator = agent(
    h.dir,
    "shape-plan",
    `
test -r README.md || exit 21
! test -e .git || exit 22
if grep -q '"round":0' ../coordinator.json; then
  printf '%s' '{"kind":"questions","questions":[{"text":"What should the link say?","options":["Team","People"],"recommended":1}]}' > "$HMU_SHAPE_RESULT"
else
  grep -q '"answers":\\[1\\]' ../coordinator.json || exit 24
  printf '%s' '{"kind":"draft","spec":"Add a Team note and link to it.","assumptions":["Use a relative link."],"tickets":[{"title":"Write the Team note","criteria":["The note has a heading."],"profile":"web"},{"title":"Link to the Team note","criteria":["The page links to the note."],"profile":"web","blocked_by":[1]}]}' > "$HMU_SHAPE_RESULT"
fi`,
  );
  await agentWithPolicy(h, "planner", "coordinator", "plan-family", coordinator);
  const reviewer = agent(
    h.dir,
    "review-plan",
    `
case "$1" in *"exactly these ids: c1."*) ;; *) exit 31 ;; esac
printf '%s' '{"criteria":[{"id":"c1","outcome":"met"}]}' > "$HMU_RUN_VERDICT"`,
  );
  await agentWithPolicy(h, "reviewer", "reviewer", "review-family", reviewer);
  await enrollQueue(h, origin);
  // This test is the person's flow: a person answers the round and moves the plan.
  // Since fa83b48e (question round as input of the plan review Run) the default
  // plan_approval `auto` sends a round to the status `review` when a reviewer of
  // another family exists; `person` keeps the old status `questions`.
  await session(h.env()).client.call("PUT", "/v1/projects/shop/settings/plan_approval", {
    body: { value: "person" },
  });
  const made = await ok(h, ["-p", "shop", "request", "new", "#dev", BRIEF, "--code", "site"]);
  expect(made).toContain("The Coordinator can take it");
  expect(made).toContain("request move site shaping");
  const noRefs = results(origin);
  const shape = () => ok(h, ["--as", "shop/planner", "runner", "--shape", "--once"]);
  await shape();
  const q = await request(h);
  expect((q.shape as Json).status).toBe("questions");
  expect(q.tickets).toEqual([]);
  expect(await ok(h, ["-p", "shop", "waiting"])).toContain("What should the link say?");
  await ok(h, [
    "-p",
    "shop",
    "request",
    "answer",
    "site",
    "--round",
    "1",
    "--if-rev",
    String(q.rev),
    "1a",
  ]);
  await shape();
  const draft = await request(h);
  expect((draft.shape as Json).status).toBe("draft");
  expect(String(draft.spec)).toContain("## Assumptions");
  expect(results(origin)).toEqual(noRefs);
  const shown = await ok(h, ["-p", "shop", "request", "show", "site"]);
  expect(shown).toContain("Waits for planned Tickets 1.");
  expect(shown).toContain("c1: The page links to the note.");
  await ok(h, ["-p", "shop", "request", "move", "site", "building", "--if-rev", String(draft.rev)]);
  expect((await info(h, "site#2")).state).toBe("backlog");
  for (const n of [1, 2]) {
    const name = `site#${n}`;
    expect((await info(h, name)).state).toBe("ready");
    expect((await pass(h))[0]).toBe(EXIT_OK);
    expect((await passAs(h, "shop/reviewer"))[0]).toBe(EXIT_OK);
    expect((await info(h, name)).state).toBe("queue");
    expect(await queue(h, false)).toBe(EXIT_OK);
    expect((await info(h, name)).state).toBe("done");
  }
  expect(g(h, origin, "show", "main:TEAM.md")).toBe("# Team");
  expect(g(h, origin, "show", "main:index.html")).toContain("Team");
});

const takeDelegated = (h: Harness, a: string) =>
  ok(h, ["--as", `shop/${a}`, "runner", "--delegated", "--once"]);

async function item(h: Harness, id: unknown, state: string): Promise<Json> {
  for (let i = 0; i < 160; i++) {
    const list = JSON.parse(await ok(h, ["-p", "shop", "--json", "delegation", "list"])) as Json;
    const v = (list.items as Json[]).find((x) => x.id === id && x.state === state);
    if (v !== undefined) return v;
    await Bun.sleep(150);
  }
  throw new Error(`the delegation never reached ${state}`);
}

// Historical linked execution, pending the machine-owner consent decision
// (ignored in Rust): a_real_peer_commit_is_checked_reviewed_and_landed_at_the_origin
// and a_peer_plan_returns_only_its_checked_cumulative_commit.
test.skip("a real peer commit is checked, reviewed and landed at the origin", () => {});
test.skip("a peer plan returns only its checked cumulative commit", () => {});

test("admitted peer work stays pending on a plain machine", async () => {
  const clock = manualClock();
  const a = await Harness.start(clock);
  const b = await Harness.start(clock);
  const gate = [["test", "-f", "index.html"]];
  const noBuild = agent(a.dir, "cannot-build", "exit 73");
  const origin = await shop(a, noBuild, gate);
  policy(a, noBuild);
  const write = agent(b.dir, "peer-build", "printf '<h1>Delegated page</h1>\\n' > index.html");
  await shopRepo(b, write, gate);
  policy(b, write);
  await ok(b, ["-p", "shop", "repo", "set", "web", "--url", origin]);
  await ok(b, ["--as", "shop/builder", "runner", "trust", "repo", "web", "--yes"]);
  const raw = await ok(a, ["-p", "shop", "link", "invite"]);
  const invite = raw.split("\n").find((l) => l.startsWith("hmu-link:")) ?? "";
  expect(await b.run(["-p", "shop", "link", "accept", invite])).toBe(EXIT_OK);
  b.out.take();
  for (const h of [a, b])
    await ok(h, [
      "-p",
      "shop",
      "delegation",
      "map",
      "shop-2",
      "web",
      "--repo",
      "web",
      "--chat",
      "#dev",
    ]);
  const base = g(a, origin, "rev-parse", "main");
  const t = await info(a, "site#1");
  const d = JSON.parse(
    await ok(a, [
      "-p",
      "shop",
      "--json",
      "delegation",
      "offer",
      "site#1",
      "--peer",
      "shop-2",
      "--mapping",
      "web",
      "--base",
      base,
      "--if-rev",
      String(t.rev),
    ]),
  ) as Json;
  const peer = await item(b, d.id, "offered");
  await ok(b, [
    "-p",
    "shop",
    "delegation",
    "admit",
    "shop-2",
    String(d.id),
    "--generation",
    "1",
    "--if-rev",
    String(peer.request_rev),
    "--profile",
    "web",
    "--single",
  ]);
  const out = await takeDelegated(b, "builder");
  expect(out).toContain("consent");
  const peerTicket = await info(b, `${peer.request}#1`);
  expect(peerTicket.state).toBe("ready");
  expect(peerTicket.runs).toEqual([]);
  expect(g(a, origin, "rev-parse", "main")).toBe(base);
});
