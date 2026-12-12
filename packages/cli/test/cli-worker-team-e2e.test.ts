/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// One account, one worker machine, two projects (crates/hmu/tests/
// cli_worker_team.rs with cli_worker_team/agents.rs, parallel.rs and
// rebind.rs): the worker's five roles land work in both without
// per-project agent commands; the owner allows a catalog agent's exact
// command; builds run side by side up to the catalog's limit; a template
// switch keeps the planned Ticket.

import { expect, setDefaultTimeout, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { EXIT_OK } from "../src/index.ts";
import { Harness } from "./harness.ts";
import { ok } from "./hosting.ts";
import { agent, git, results } from "./runner-support.ts";
import {
  ANY_OS,
  catalogPath,
  events,
  read,
  setup,
  show,
  step,
  team,
  total,
  web,
} from "./worker-team-support.ts";

// Worker passes run many agents: minutes, not seconds.
setDefaultTimeout(480_000);

type Json = Record<string, unknown>;
const runsOf = (t: Json) => (t.runs as Json[] | undefined) ?? [];

/** Every file under `dir` but locks, with its bytes, sorted by path. */
function snapshot(dir: string): [string, string][] {
  const out: [string, string][] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...snapshot(p));
    else if (name !== "lock") out.push([p, readFileSync(p).toString("base64")]);
  }
  return out.sort(([a], [b]) => (a < b ? -1 : 1));
}

async function deliver(h: Harness, project: string, origin: string): Promise<void> {
  const initial = git(h.dir, ["--git-dir", origin, "rev-parse", "main"]);
  await ok(h, ["-p", project, "request", "new", "#dev", "Deliver one file", "--code", "site"]);
  let draft: Json = {};
  for (let i = 0; i < 30; i++) {
    await step(h);
    draft = await show(h, project, "request", "site");
    if ((draft.shape as Json | undefined)?.status === "draft") break;
  }
  expect((draft.shape as Json).status).toBe("draft");
  // Repeated dispatch must not cross the person's acceptance.
  for (let i = 0; i < 10; i++) await step(h);
  expect(git(h.dir, ["--git-dir", origin, "rev-parse", "main"])).toBe(initial);
  // An unaccepted plan started no build.
  expect(results(origin)).toEqual([]);
  // The plan review ran meanwhile (the fixture's reviewer gives no decision, so a
  // person decides) and moved the revision: accept the one that is there now.
  draft = await show(h, project, "request", "site");
  await ok(h, [
    "-p",
    project,
    "request",
    "move",
    "site",
    "building",
    "--if-rev",
    String(draft.rev),
  ]);
  let ticket: Json = {};
  let queued = false;
  for (let i = 0; i < 80; i++) {
    await step(h);
    ticket = await show(h, project, "ticket", "site#1");
    queued ||= ticket.state === "queue";
    if (ticket.state === "done") break;
  }
  // It went through the Queue.
  expect(queued).toBe(true);
  expect(ticket.state).toBe("done");
  const runs = runsOf(ticket);
  expect(runs.length).toBeGreaterThanOrEqual(2);
  const build = runs.find((r) => r.purpose === "build") as Json;
  const review = runs.find((r) => r.purpose === "review") as Json;
  // The review is by another principal and family.
  expect(build.by).not.toBe(review.by);
  expect(build.family).not.toBe(review.family);
  expect([build.mode, review.mode]).toEqual([undefined, undefined]);
  expect(review.candidate).toBe(build.id);
  expect((((review.verdict as Json).criteria as Json[])[0] as Json).outcome).toBe("met");
  const head = git(h.dir, ["--git-dir", origin, "rev-parse", "main"]);
  expect(head).not.toBe(initial);
  expect(git(h.dir, ["--git-dir", origin, "show", "main:delivered.txt"])).toBe("worker acceptance");
  expect(git(h.dir, ["--git-dir", origin, "diff", "--name-only", initial, "main"])).toBe(
    "delivered.txt",
  );
  // The Queue lands the exact reviewed build.
  expect(build.head_sha).toBe(head);
  expect(ticket.accepted_candidate).toBe(build.id);
}

test("one account, one worker, two projects land without per-project agent commands", async () => {
  const h = await Harness.start();
  const origin = await setup(h);
  await events(h);
  const legacyPaths = [
    "agents/shop/builder.json",
    "agents/shop/planner.json",
    "agents/shop/reviewer.json",
    "agents/shop/lander.json",
    "agents/shop/host.json",
    "runner/shop/builder.json",
    "runner/shop/planner.json",
    "runner/shop/reviewer.json",
    "queue/shop/lander.json",
    "host/shop/host.json",
    "worker/machine.json",
    "worker/policy.json",
  ];
  const legacy = legacyPaths.map((p) => [p, read(h, p).toString("base64")] as const);
  await team(h, "shop", origin, true);
  await deliver(h, "shop", origin);
  // A completed native journal of the first project, kept as it is.
  const installed = JSON.parse(read(h, "worker/installed.json").toString()) as Json[];
  const old = installed.find(
    (s) => (s.grant as Json).project === "shop" && (s.role as Json).role === "build",
  ) as Json;
  const journal = join(
    h.configDir(),
    "worker-state/shop/build",
    String((old.role as Json).agent_id),
    String((old.role as Json).device_id),
  );
  // The journal is kept as it is; the Runner keeps no copy of the repository in it.
  const oldState = snapshot(journal);
  expect(existsSync(join(journal, "repos"))).toBe(false);
  const oldHead = git(h.dir, ["--git-dir", origin, "rev-parse", "main"]);
  const second = join(h.dir, "second.git");
  git(h.dir, ["clone", "--quiet", "--bare", "--", join(h.dir, "seed"), second]);
  await web(h, "POST", "/v1/projects", { name: "second" });
  // No agent, enroll, allow or trust commands for this project: the account
  // API makes the team, and the same machine approvals apply.
  await team(h, "second", second, false);
  const teams = JSON.parse(await ok(h, ["--json", "worker", "teams"])) as Json;
  const items = teams.items as Json[];
  expect(items.length).toBe(2);
  for (const item of items) {
    const roles = item.roles as Json[];
    expect(roles.length).toBe(5);
    expect(roles.every((r) => r.eligible === true)).toBe(true);
  }
  await deliver(h, "second", second);
  const t = await web(h, "GET", "/v1/projects/second/worker-team");
  const host = (t.roles as Json[]).find((r) => r.role === "chat") as Json;
  const sent = await web(h, "POST", "/v1/projects/second/messages", {
    chat: "#dev",
    body: `@${host.agent} Please reply.`,
  });
  await step(h);
  const page = await web(h, "GET", `/v1/projects/second/threads/${(sent.message as Json).id}`);
  // The same worker answers a chat wake.
  expect(
    (page.items as Json[]).some(
      (m) =>
        (m.from as Json).id === host.agent_id &&
        String(m.body ?? "").includes("local fixture reply"),
    ),
  ).toBe(true);
  // The second project changed nothing of the first's.
  expect(snapshot(journal)).toEqual(oldState);
  expect(git(h.dir, ["--git-dir", origin, "rev-parse", "main"])).toBe(oldHead);
  for (const [path, bytes] of legacy)
    expect([path, read(h, path).toString("base64")]).toEqual([path, bytes]);
});

function agentBody(rev: unknown, args: string[]): Json {
  return {
    if_rev: rev,
    name: "claude",
    command: { program: "/opt/acp/claude-agent-acp", args },
    family: "anthropic",
    description: "Claude Code over ACP.",
    enabled: true,
    models: [{ id: "claude-sonnet-5-5", enabled: true }],
    fallback_model: "claude-sonnet-5-5",
  };
}

test("the owner allows an agent's exact command, and a change needs it again", async () => {
  const h = await Harness.start();
  h.vars = { ...ANY_OS };
  expect(await h.login()).toBe(0);
  h.out.take();
  await ok(h, ["worker", "enroll", "--name", "agents-mac"]);
  const path = catalogPath(h);
  const approvals = () => {
    const f = join(h.configDir(), "worker/policy.json");
    return existsSync(f)
      ? ((JSON.parse(readFileSync(f, "utf8")) as Json).trust as Json).agents
      : null;
  };
  const kept = () => JSON.parse(read(h, "worker/catalog.json").toString()) as Json;
  const first = (v: Json) => ((v.agents as Json[])[0] ?? {}) as Json;
  const made = await web(
    h,
    "POST",
    path,
    agentBody((await web(h, "GET", path)).rev, ["--verbose"]),
  );
  const digest = String(first(made).digest);
  expect(first(made).approval).toBe("awaiting");
  // Not confirmed (no `yes` typed): shown, and nothing is kept.
  expect(await h.run(["worker", "trust", "agent", "claude"])).not.toBe(0);
  const shown = h.out.take();
  for (const s of [
    "program:  /opt/acp/claude-agent-acp",
    "arg 1:    --verbose",
    "command:  /opt/acp/claude-agent-acp --verbose",
    digest,
  ])
    expect(shown).toContain(s);
  expect(approvals()).toBeNull();
  expect(first(await web(h, "GET", path)).approval).toBe("awaiting");
  // Confirmed: only this digest is kept, and the web shows it approved.
  expect(await ok(h, ["worker", "trust", "agent", "claude", "--yes"])).toContain(
    "command:  /opt/acp/claude-agent-acp --verbose",
  );
  expect(approvals()).toEqual({ claude: digest });
  expect(first(await web(h, "GET", path)).approval).toBe("approved");
  expect((first(kept().catalog as Json).command as Json).args).toEqual(["--verbose"]);
  // The web changes the arguments: waiting again, and the machine's earlier
  // approval does not cover the new command.
  const changed = await web(
    h,
    "PUT",
    `${path}/claude`,
    agentBody((await web(h, "GET", path)).rev, ["--verbose", "--yolo"]),
  );
  const fresh = String(first(changed).digest);
  expect(fresh).not.toBe(digest);
  expect(first(changed).approval).toBe("awaiting");
  await ok(h, ["worker", "report"]);
  expect(first(await web(h, "GET", path)).approval).toBe("awaiting");
  expect((first(kept().catalog as Json).command as Json).args).toEqual(["--verbose", "--yolo"]);
  expect(kept().awaiting).toEqual(["claude"]);
  // Allowed again: the new digest replaces the old one.
  expect(await ok(h, ["worker", "trust", "agent", "claude", "--yes"])).toContain(
    "--verbose --yolo",
  );
  expect(approvals()).toEqual({ claude: fresh });
  expect(first(await web(h, "GET", path)).approval).toBe("approved");
  // An agent the catalog does not have is refused.
  expect(await h.run(["worker", "trust", "agent", "nobody", "--yes"])).not.toBe(0);
});

const lines = (log: string) =>
  existsSync(log)
    ? readFileSync(log, "utf8")
        .split("\n")
        .filter((l) => l !== "")
    : [];

async function builds(h: Harness): Promise<number> {
  let n = 0;
  for (const name of ["site#1", "site#2", "site#3"]) {
    const t = await show(h, "shop", "ticket", name);
    if (runsOf(t).some((r) => r.purpose === "build")) n++;
  }
  return n;
}

test("two builds run at once, and a third waits for the limit", async () => {
  const h = await Harness.start();
  const origin = await setup(h);
  const log = join(h.dir, "builds.log");
  const place = join(h.dir, "where.log");
  agent(
    h.dir,
    "build",
    `echo "$(pwd -P) $(git rev-parse --path-format=absolute --git-common-dir)" >> '${place}'\necho start >> '${log}'\nsleep 4\necho end >> '${log}'\nprintf 'worker acceptance\\n' > delivered.txt`,
  );
  agent(
    h.dir,
    "shape",
    `
t() { printf '{"title":"Deliver %s","criteria":["delivered.txt contains worker acceptance"],"profile":"web"}' "$1"; }
printf '{"kind":"draft","spec":"Deliver three times.","assumptions":[],"tickets":[%s,%s,%s]}' "$(t one)" "$(t two)" "$(t three)" > "$HMU_SHAPE_RESULT"`,
  );
  await total(h, 2);
  await team(h, "shop", origin, true);
  await ok(h, ["-p", "shop", "request", "new", "#dev", "Deliver three", "--code", "site"]);
  let draft: Json = {};
  for (let i = 0; i < 30; i++) {
    await step(h);
    draft = await show(h, "shop", "request", "site");
    if ((draft.shape as Json | undefined)?.status === "draft") break;
  }
  expect((draft.shape as Json).status).toBe("draft");
  await ok(h, ["-p", "shop", "request", "move", "site", "building", "--if-rev", String(draft.rev)]);
  // The worktrees folder on a disk that is not mounted: nothing is taken,
  // and nothing falls back to the internal disk.
  const wtPath = join(h.dir, "worktrees");
  writeFileSync(join(h.configDir(), "worker/routing.json"), JSON.stringify({ worktrees: wtPath }));
  expect(await ok(h, ["worker", "run", "--once"])).toContain(
    `nothing taken: the worktrees folder ${wtPath} is not there (is its disk mounted?)`,
  );
  expect(await builds(h)).toBe(0);
  mkdirSync(wtPath);
  const wt = realpathSync(wtPath);
  // Short of space there: nothing is taken, and the reason is reported.
  expect(
    await h.run(["worker", "run", "--once"], { ...h.vars, HMU_WORKER_FREE_BYTES: "1000" }),
  ).toBe(EXIT_OK);
  expect(h.out.take()).toContain(
    "nothing taken: only 0.0 GB free on the worktrees volume, under the floor of 10 GB",
  );
  expect(await builds(h)).toBe(0);
  let t = await web(h, "GET", "/v1/projects/shop/team");
  expect(String(((t.machines as Json[])[0] as Json).blocked).startsWith("only 0.0 GB free")).toBe(
    true,
  );
  // With space, two builds at once: both start before either ends.
  const code = await h.runRealTime(["worker", "run", "--once"]);
  const said = `exit ${code}\n${h.out.take()}\n${h.err.take()}`;
  expect([lines(log), said]).toEqual([["start", "start", "end", "end"], said]);
  expect(code).toBe(EXIT_OK);
  // The third waits for a place.
  expect(await builds(h)).toBe(2);
  // Each in a repository of its own on the worktrees disk: not a worktree of the project's
  // repository, and no copy of that repository is kept there.
  const worked = lines(place);
  expect(worked.length).toBe(2);
  for (const w of worked) {
    const [dir, common] = w.split(" ");
    expect(String(dir).startsWith(join(wt, "shop/web/runs"))).toBe(true);
    expect(String(common).replace(/\/$/, "")).toBe(join(String(dir), ".git"));
  }
  expect(worked[0]).not.toBe(worked[1]);
  expect(existsSync(join(wt, "shop/web/clone"))).toBe(false);
  // Settled: their folders are gone, and the project's repository has no worktree.
  const runsDir = join(wt, "shop/web/runs");
  expect(existsSync(runsDir) ? readdirSync(runsDir) : []).toEqual([]);
  expect(git(h.dir, ["--git-dir", origin, "worktree", "list"]).split("\n").length).toBe(1);
  t = await web(h, "GET", "/v1/projects/shop/team");
  const machine = (t.machines as Json[])[0] as Json;
  expect([machine.running, machine.max, machine.blocked ?? null]).toEqual([2, 2, null]);
  // The next pass takes the third (beside the reviews of the first two).
  for (let i = 0; i < 10 && (await builds(h)) < 3; i++) {
    expect(await h.runRealTime(["worker", "run", "--once"])).toBe(EXIT_OK);
    h.out.take();
    h.err.take();
  }
  expect(await builds(h)).toBe(3);
  expect(lines(log).filter((l) => l === "start").length).toBe(3);
});

/** Plan one Request and accept the plan, with no build yet. */
async function plan(h: Harness, code: string): Promise<void> {
  await ok(h, ["-p", "shop", "request", "new", "#dev", "Deliver one file", "--code", code]);
  let draft: Json = {};
  for (let i = 0; i < 30; i++) {
    await step(h);
    draft = await show(h, "shop", "request", code);
    if ((draft.shape as Json | undefined)?.status === "draft") break;
  }
  expect((draft.shape as Json).status).toBe("draft");
  await ok(h, ["-p", "shop", "request", "move", code, "building", "--if-rev", String(draft.rev)]);
}

test("a template switch keeps the planned ticket and plans new ones with the new template", async () => {
  const h = await Harness.start();
  const origin = await setup(h);
  await team(h, "shop", origin, true);
  await plan(h, "site");
  const initial = git(h.dir, ["--git-dir", origin, "rev-parse", "main"]);
  const file = join(h.dir, "checks-2.json");
  writeFileSync(
    file,
    JSON.stringify({ checks: [["/usr/bin/true"], ["/usr/bin/true"]], timeout_s: 600 }),
  );
  await ok(h, ["worker", "trust", "template", "web-2", "--file", file]);
  await ok(h, ["worker", "report"]);
  const moved = JSON.parse(
    await ok(h, [
      "--json",
      "worker",
      "adopt",
      "shop",
      "--repo",
      "web",
      "--template",
      "web-2",
      "--group",
      "dev",
      "--rebind-template",
    ]),
  ) as Json;
  expect((moved.profile as Json).name).toBe("web-2");
  let ticket: Json = {};
  for (let i = 0; i < 80; i++) {
    await step(h);
    ticket = await show(h, "shop", "ticket", "site#1");
    if (ticket.state === "done") break;
  }
  expect([ticket.state, ticket.profile]).toEqual(["done", "web"]);
  expect(git(h.dir, ["--git-dir", origin, "rev-parse", "main"])).not.toBe(initial);
  // The Coordinator accepts only an offered template: now the new one.
  agent(
    h.dir,
    "shape",
    `printf '%s' '{"kind":"draft","spec":"Deliver one file.","assumptions":[],"tickets":[{"title":"Deliver file","criteria":["delivered.txt contains worker acceptance"],"profile":"web-2"}]}' > "$HMU_SHAPE_RESULT"`,
  );
  await plan(h, "next");
  expect((await show(h, "shop", "ticket", "next#1")).profile).toBe("web-2");
});
