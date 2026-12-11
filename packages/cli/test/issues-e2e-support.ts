/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Shared by the end-to-end tests of the issue flow (issues-*.e2e.test.ts):
// project shop whose repository `web` is linked to the fake GitHub, the
// worker's poller run against that fake and the real server, and the crew of
// agents (Coordinator, builder, reviewer, Queue) as shell scripts.

import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getProjectDb } from "@hitmeup/server/src/projects.ts";
import { approvePlan } from "@hitmeup/server/test/plan-approve.ts";
import { workPlanReviewPending } from "@hitmeup/store/src/project/work-plan-review.ts";
import { github } from "../src/github.ts";
import { creds } from "../src/index.ts";
import { login } from "../src/worker-auth.ts";
import { issueRepos, pollIssues } from "../src/worker-issues.ts";
import { loadMachine } from "../src/worker-state.ts";
import { type FakeGithub, fakeGh, startFakeGithub } from "./fake-github.ts";
import type { Harness } from "./harness.ts";
import { ok } from "./hosting.ts";
import { projectId } from "./messaging-support.ts";
import { agent, policyFor, shopRepo } from "./runner-support.ts";

export type Json = Record<string, unknown>;
export const S = ["-p", "shop"];
export const AS = ["--as", "shop/builder"];

/** The words of an issue that no agent may read before approval. */
export const MARK = "zxq-marker-9920";

/** `method path` of project shop (or of any `/v1` path with `raw`) as the owner; the status and the JSON. */
export async function api(
  h: Harness,
  method: string,
  path: string,
  body?: unknown,
  token: string = String(creds.load(h.configDir())?.token),
): Promise<[number, Json]> {
  const r = await fetch(`${h.srv.url}/v1/projects/shop${path}`, {
    method,
    headers: {
      "Hmu-Version": "1",
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return [r.status, (await r.json().catch(() => ({}))) as Json];
}

/** Settings of the link of repository web; the status is expected to be 200. */
export async function setLink(h: Harness, fake: FakeGithub, settings: Json): Promise<void> {
  const [status] = await api(h, "PUT", "/repos/web/link", {
    github: `https://github.com/${fake.repo}`,
    ...settings,
  });
  if (status !== 200) throw new Error(`link refused: ${status}`);
}

/** Turn grouping on or off in project shop (its override of the global setting). */
export async function setGrouping(h: Harness, on: boolean): Promise<void> {
  const [status] = await api(h, "PUT", "/settings/grouping", { value: on });
  if (status !== 200) throw new Error(`grouping setting refused: ${status}`);
}

/** The issue batches of shop. */
export async function batches(h: Harness): Promise<Json[]> {
  const [, v] = await api(h, "GET", "/issue-batches");
  return v.items as Json[];
}

/** Every Request of shop as a person sees it. */
export async function requests(h: Harness): Promise<Json[]> {
  const v = JSON.parse(await ok(h, ["--json", ...S, "request", "list"])) as Json;
  return (v.items ?? v) as Json[];
}

/** The Request `code` as a person sees it. */
export async function show(h: Harness, code: string): Promise<Json> {
  return JSON.parse(await ok(h, ["--json", ...S, "request", "show", code])) as Json;
}

/** The Request made from issue `n`, if any. */
export async function ofIssue(h: Harness, n: number): Promise<Json | undefined> {
  return (await requests(h)).find((r) => r.issue_number === n);
}

/** The worker's poller: the machine with the GitHub login (the fake) and the state it keeps. */
export interface Poller {
  /** One poll of every repository with intake on: how many issues were handed in. */
  poll(): Promise<number>;
  /** What the poller said about failures. */
  said: string[];
  /** Lose the kept ETags, as a machine does that is reinstalled. */
  forget(): void;
}

const clocks = new Map<string, { now: number }>();

export function poller(h: Harness, fake: FakeGithub): Poller {
  const gh = fakeGh(h.dir, "machine-token");
  const env = (n: string) => ({ HMU_GITHUB_API: fake.apiBase, HMU_GH: gh })[n];
  let n = 0;
  const config = () => {
    const d = join(h.dir, `worker-state-${n}`);
    mkdirSync(join(d, "worker"), { recursive: true, mode: 0o700 });
    chmodSync(join(d, "worker"), 0o700);
    return d;
  };
  let dir = config();
  // One clock per harness: a second poller in the same state directory must read later than the
  // first, or its poll is not yet due by the project's interval.
  const clock = clocks.get(h.dir) ?? { now: 1_700_000_000_000 };
  clocks.set(h.dir, clock);
  const said: string[] = [];
  return {
    said,
    forget() {
      n += 1;
      dir = config();
    },
    async poll() {
      // The machine is enrolled once, as `hmu worker enroll` does; each poll opens its session.
      if (loadMachine(h.configDir()) === undefined)
        await ok(h, ["worker", "enroll", "--name", "mac"]);
      const m = loadMachine(h.configDir());
      if (m === undefined) throw new Error("the machine did not enroll");
      const [c] = await login(m);
      // Each poll is a later refresh than the one before, past any interval (7 days).
      clock.now += 8 * 86_400_000;
      return pollIssues(
        c,
        dir,
        await issueRepos(c),
        env,
        (l) => said.push(l),
        () => clock.now,
      );
    },
  };
}

/**
 * Read the open issues of the fake GitHub as the poller does and hand them to
 * the server's issue route with the group `chat` named. The poller names no
 * group, so its Requests are in `#all`; the tests that put the Requests in the
 * crew's group `#dev` hand the issues in through here.
 */
export async function handIn(h: Harness, fake: FakeGithub, chat: string): Promise<number> {
  const g = github({ repo: fake.repo, apiBase: fake.apiBase, gh: fakeGh(h.dir, "machine-token") });
  const { issues } = await g.issues();
  for (const i of issues) {
    const [status] = await api(h, "POST", "/repos/web/issues", {
      chat,
      number: i.number,
      title: i.title,
      text: i.body,
      url: i.url,
      author: i.author,
    });
    if (status >= 300) throw new Error(`issue #${i.number} refused: ${status}`);
  }
  return issues.length;
}

/** The machine's keys of agent `name`. */
const keys = (h: Harness, name: string) =>
  JSON.parse(readFileSync(join(h.configDir(), "agents/shop", `${name}.json`), "utf8")) as Json;

async function allow(h: Harness, name: string, family: string): Promise<void> {
  const device = String(keys(h, name).device_id);
  await ok(h, [...S, "runner", "allow", name, "--device", device, "--family", family]);
}

async function crewMember(h: Harness, name: string, role: string, family: string, cmd: string) {
  await ok(h, [...S, "agent", "new", name, "--roles", role]);
  await ok(h, ["agent", "enroll", `shop/${name}`]);
  await ok(h, [...S, "group", "add", "dev", name]);
  await allow(h, name, family);
  policyFor(h, name, cmd);
  for (const what of ["repo", "profile"])
    await ok(h, ["--as", `shop/${name}`, "runner", "trust", what, "web", "--yes"]);
}

/**
 * Let agent `name` post in `#all`: the poller names no group, so its Requests
 * and their threads are there, and an agent posts there only with `broadcast`.
 */
async function broadcast(h: Harness, name: string): Promise<void> {
  const [status] = await api(h, "PATCH", `/agents/${name}`, {
    capabilities: ["post", "dm", "broadcast"],
  });
  if (status !== 200) throw new Error(`capabilities of ${name} refused: ${status}`);
}

/** The Queue's agent and its local file, landing straight on `main` of `origin`. */
async function enrollQueue(h: Harness, origin: string, extra: Json = {}): Promise<void> {
  await ok(h, [...S, "agent", "new", "lander"]);
  await ok(h, ["agent", "enroll", "shop/lander"]);
  await ok(h, [...S, "group", "add", "dev", "lander"]);
  const k = keys(h, "lander");
  await ok(h, [
    ...S,
    "queue",
    "enroll",
    "lander",
    "--repo",
    "web",
    "--device",
    String(k.device_id),
  ]);
  const profile = JSON.parse(await ok(h, [...S, "--json", "profile", "show", "web"])) as Json;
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
      ...extra,
    }),
  );
}

/** What the Coordinator answers: one Ticket, or two when `two` (the second waits for the first). */
const DRAFT = (two: boolean) =>
  JSON.stringify({
    kind: "draft",
    spec: "Fix the page.",
    assumptions: ["None."],
    tickets: [
      { title: "Fix the page", criteria: ["The page opens."], profile: "web" },
      ...(two
        ? [{ title: "Add a test", criteria: ["It is tested."], profile: "web", blocked_by: [1] }]
        : []),
    ],
  });

export interface Stand {
  h: Harness;
  fake: FakeGithub;
  origin: string;
}

/**
 * Project shop with repository web linked to a fake GitHub (`acme/widgets`,
 * so `acme` is the trusted author by default) and `settings` on its link.
 * With `crew`: a Coordinator, a reviewer and the Queue as well, as scripts
 * that do the work of their role; the builder writes a file for each Ticket.
 */
export async function stand(h: Harness, settings: Json, crew?: { tickets: 1 | 2 }): Promise<Stand> {
  const fake = startFakeGithub("acme/widgets");
  const build = agent(
    h.dir,
    "build-files",
    `case "$1" in
  *"#1:"*) echo one > one.txt ;;
  *"#2:"*) echo two > two.txt ;;
  *) exit 12 ;;
esac`,
  );
  const origin = await shopRepo(h, build, [["true"]]);
  if (crew !== undefined) {
    await allow(h, "builder", "build-family");
    policyFor(h, "builder", build);
    const plan = agent(
      h.dir,
      "shape-draft",
      `printf '%s' '${DRAFT(crew.tickets === 2)}' > "$HMU_SHAPE_RESULT"`,
    );
    await crewMember(h, "planner", "coordinator", "plan-family", plan);
    const verdict = agent(
      h.dir,
      "review-met",
      `printf '%s' '{"criteria":[{"id":"c1","outcome":"met"}]}' > "$HMU_RUN_VERDICT"`,
    );
    await crewMember(h, "reviewer", "reviewer", "review-family", verdict);
    await enrollQueue(h, origin);
    for (const name of ["builder", "planner", "reviewer", "lander"]) await broadcast(h, name);
  }
  await setLink(h, fake, settings);
  // Grouping is on by default: these stands test the Requests as they are with it off.
  await setGrouping(h, false);
  return { h, fake, origin };
}

/** An issue of `author` on the fake: its number. */
export function open(fake: FakeGithub, title: string, author: string, body = ""): number {
  return fake.addIssue({ title, author, body }).number;
}

/** The Coordinator's pass, then each Ticket built, reviewed and landed; `n` Tickets. */
export async function unattended(h: Harness, n: number): Promise<string[]> {
  const run = async (as: string, ...more: string[]) => {
    const code = await h.run(["--as", as, "runner", ...more, "--once"], h.vars);
    if (code !== 0) throw new Error(`${as} runner ${more.join(" ")}: ${h.err.take()}`);
    return h.out.take();
  };
  const said: string[] = [];
  said.push(await run("shop/planner", "--shape"));
  // The plan review (a fake reviewer of another family) approves each waiting plan; no person acts.
  const db = getProjectDb(h.srv.state.projects, projectId(h, "shop"));
  for (const r of workPlanReviewPending(db)) approvePlan(db, r.code, "reviewer", "Plan covers it.");
  for (let i = 0; i < n; i++) {
    said.push(await run("shop/builder"));
    said.push(await run("shop/reviewer"));
    const q = await h.run(["--as", "shop/lander", "queue", "--once"], {
      ...h.vars,
      HMU_WORKER_ANY_OS: "1",
    });
    if (q !== 0) throw new Error(`queue: ${h.err.take()}`);
    said.push(h.out.take());
  }
  return said;
}

/** The commit message at the tip of `main` of the bare repository `origin`, and the ones before it. */
export function landed(h: Harness, origin: string, count: number): string[] {
  const r = Bun.spawnSync(
    ["git", "--git-dir", origin, "log", `-${count}`, "--format=%B%x00", "main"],
    { cwd: h.dir },
  );
  return r.stdout
    .toString()
    .split("\0")
    .map((m) => m.trim())
    .filter((m) => m !== "");
}
