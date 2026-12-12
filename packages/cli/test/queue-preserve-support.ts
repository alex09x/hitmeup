/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A Queue device against a fake server that keeps the entry's phase as the
// real one does (an intent moves it to landing with its old, head and
// recovery ref; an observed landing ends it) and gives the entry only to the
// claim key that first took it (another key gets nothing while the entry is
// held, as a fresh claim would from the real server), a real remote whose base moved
// since the candidate was built (so the landing is a merge), and a `git`
// first on PATH that pauses after a chosen ref update, so a test can stop a
// pass right there.

import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { work } from "@hitmeup/proto";
import * as keys from "../src/agentkey.ts";
import type { Stop } from "../src/host-stop.ts";
import type { Env } from "../src/index.ts";
import { serveQueue } from "../src/queue.ts";
import { Git } from "../src/runner-git.ts";

type Obj = Record<string, unknown>;

export const TICKET = "01abcdefghjkmnpqrstvwxyz00";
const owner = { name: "Test Owner", email: "owner@example.org" };

/** The fake Queue server: what it was sent, and its entry. */
export interface FakeQueue {
  url: string;
  /** The actions of the steps, in order. */
  steps: Obj[];
  claims: number;
  /** The key of each claim, in order. */
  keys: string[];
  entry: Obj | null;
  /** The claim key that holds the entry, if one does. */
  holder: string | null;
  /** Called with each step's action before it is answered. */
  onStep: (action: string) => void;
  stop(): void;
}

export function fakeQueue(): FakeQueue {
  const f: FakeQueue = {
    url: "",
    steps: [],
    claims: 0,
    keys: [],
    entry: null,
    holder: null,
    onStep: () => {},
    stop: () => server.stop(true),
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
      if (p === "/v1/projects/P1/queue/claim") {
        f.claims++;
        const key = String(((await req.json()) as Obj).key);
        f.keys.push(key);
        if (f.entry === null) return Response.json({ entry: null });
        f.holder ??= key;
        // Held by another claim: only that claim's key gets the entry back.
        if (f.holder !== key) return Response.json({ entry: null, why: "held by another claim" });
        return Response.json({ entry: f.entry });
      }
      if (p === "/v1/projects/P1/queue/7/step") {
        const body = (await req.json()) as Obj;
        f.steps.push(body);
        const action = String(body.action);
        f.onStep(action);
        const e = f.entry;
        if (action === "intent" && e !== null) {
          e.phase = "landing";
          e.old = body.old;
          e.head = body.head;
          e.staging_ref = `refs/heads/hmu/queue/${TICKET}/${String(body.head)}`;
          return Response.json({ phase: "landing", state: "landing" });
        }
        if ((action === "observed" && body.contains_head === true) || action === "github_branch") {
          f.entry = null;
          f.holder = null;
          return Response.json({ state: "done" });
        }
        return Response.json({ ok: true });
      }
      return Response.json({ error: { code: "not_found", message: p } }, { status: 404 });
    },
  });
  f.url = `http://127.0.0.1:${server.port}`;
  return f;
}

/** The actions of the steps sent, without the renewals. */
export const actions = (f: FakeQueue) =>
  f.steps.map((s) => String(s.action)).filter((a) => a !== "renew");

const SCHEMA = "packages/store/src/schema";
const pad = (n: number) => String(n).padStart(3, "0");
/** The path of server migration `n`. */
export const mig = (n: number) => `${SCHEMA}/server/v${pad(n)}.sql`;

/** The migration list as the generator writes it, for the given numbers. */
function indexText(numbers: number[]): string {
  const imports = numbers.map(
    (n) => `import server${pad(n)} from "./server/v${pad(n)}.sql" with { type: "text" };`,
  );
  const head = "export const SERVER: readonly Migration[] = [";
  const list =
    numbers.length === 1
      ? `${head}[${numbers[0]}, server${pad(numbers[0] as number)}]];`
      : [head, ...numbers.map((n) => `  [${n}, server${pad(n)}],`), "];"].join("\n");
  return `// The ordered migrations.\n\nimport type { Migration } from "../migrate.ts";\n${imports.join("\n")}\n\n${list}\n`;
}

/** The files of the first commit, of the candidate and of the base's later commit. */
type World = Record<"first" | "cand" | "later", Record<string, string>>;
const PLAIN: World = {
  first: { "README.md": "# web\n" },
  cand: { "index.html": "<h1>page</h1>\n" },
  later: { "LATER.md": "later\n" },
};
/** The candidate and the later base both take migration 2: the Queue renumbers the candidate's. */
const MIGRATIONS: World = {
  first: {
    ...PLAIN.first,
    [mig(1)]: "CREATE TABLE t (id INTEGER);\n",
    [`${SCHEMA}/index.ts`]: indexText([1]),
  },
  cand: {
    ...PLAIN.cand,
    [mig(2)]: "ALTER TABLE t ADD COLUMN b TEXT;\n",
    [`${SCHEMA}/index.ts`]: indexText([1, 2]),
  },
  later: {
    ...PLAIN.later,
    [mig(2)]: "ALTER TABLE t ADD COLUMN a TEXT;\n",
    [`${SCHEMA}/index.ts`]: indexText([1, 2]),
  },
};

/**
 * A Queue device of `f` with a remote whose base moved past the candidate's;
 * with `landing` "branch", a GitHub project whose entry lands on the Ticket's
 * branch alone (no GitHub API is asked in that mode); with `migrations`, the
 * candidate's migration collides with the base's and is renumbered at landing.
 */
export async function device(
  f: FakeQueue,
  opts: { landing?: "branch"; migrations?: boolean } = {},
) {
  const { landing } = opts;
  const world = opts.migrations === true ? MIGRATIONS : PLAIN;
  const d = mkdtempSync(join(tmpdir(), "hmu-queue-keep-"));
  const g = new Git(["PATH", "HOME"], owner);
  const sh = async (cwd: string, list: string[]) =>
    Git.said(await g.run(cwd, undefined, list), list);
  const seed = join(d, "seed");
  const put = (files: Record<string, string>) => {
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(dirname(join(seed, file)), { recursive: true });
      writeFileSync(join(seed, file), text);
    }
  };
  mkdirSync(seed);
  await sh(seed, ["init", "--quiet", "-b", "main"]);
  put(world.first);
  await sh(seed, ["add", "--all"]);
  await sh(seed, ["commit", "--quiet", "-m", "first"]);
  const url = join(d, "origin.git");
  await sh(d, ["clone", "--quiet", "--bare", "--", seed, url]);
  const base = await sh(seed, ["rev-parse", "HEAD"]);
  await sh(seed, ["checkout", "--quiet", "-b", "cand"]);
  put(world.cand);
  await sh(seed, ["add", "--all"]);
  await sh(seed, ["commit", "--quiet", "-m", "The page", "-m", "Ticket: web#1"]);
  const head = await sh(seed, ["rev-parse", "HEAD"]);
  await sh(seed, ["push", "--quiet", "--", url, "HEAD:refs/heads/hmu/web-1/r1"]);
  // The base moves on: the landing is a merge.
  await sh(seed, ["checkout", "--quiet", "main"]);
  put(world.later);
  await sh(seed, ["add", "--all"]);
  await sh(seed, ["commit", "--quiet", "-m", "later"]);
  await sh(seed, ["push", "--quiet", "--", url, "main"]);
  const old = await sh(seed, ["rev-parse", "HEAD"]);
  const config = join(d, "config");
  keys.save(config, {
    server: f.url,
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
      ...(landing === undefined ? {} : { github: "https://github.com/acme/widgets" }),
    }),
  );
  f.holder = null;
  f.entry = {
    id: 7,
    fence: 3,
    name: "web#1",
    title: "The page",
    ticket_id: TICKET,
    phase: "checking",
    lease_ms: 600_000,
    author: owner,
    repo: { name: "web", url, base: "main" },
    profile: { name: "web", rev: 1, repo: "web", checks: [], timeout_s: 60 },
    source: { base, head, ref: "refs/heads/hmu/web-1/r1", conflicts: [] },
    ...(landing === undefined ? {} : { landing }),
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
  /** git on the remote: what it printed. */
  const remote = (list: string[]) => sh(d, ["--git-dir", url, ...list]);
  const state = join(config, "queue-state", "shop", "lander");
  /** One pass of the Queue with `stop`. */
  const pass = (stop: Stop) => serveQueue(env, "shop/lander", true, stop);
  return { d, env, out, url, base, head, old, remote, state, pass };
}

/**
 * Put a `git` first on PATH that, after a git `verb` (push, update-ref) with
 * an argument matching `glob` (a shell pattern), says `paused` in `dir` and
 * waits for `go` there. How to take it away.
 */
export function pauseAfter(dir: string, verb: string, glob: string): () => void {
  const real = Bun.which("git") ?? "git";
  const bin = join(dir, "pause-bin");
  mkdirSync(bin, { recursive: true });
  const script = join(bin, "git");
  writeFileSync(
    script,
    [
      "#!/bin/sh",
      `'${real}' "$@"`,
      "code=$?",
      `case " $* " in *" ${verb} "*)`,
      '  for a in "$@"; do',
      `    case "$a" in ${glob}) touch '${dir}/paused'; while [ ! -f '${dir}/go' ]; do sleep 0.05; done;; esac`,
      "  done;;",
      "esac",
      "exit $code",
      "",
    ].join("\n"),
  );
  chmodSync(script, 0o755);
  const was = process.env.PATH;
  process.env.PATH = `${bin}:${was ?? ""}`;
  return () => {
    process.env.PATH = was;
  };
}

/**
 * Put a `git` first on PATH that writes the arguments of every git `verb`
 * call, one call a line, to `log`, then runs the `git` PATH names now (a
 * `pauseAfter` one too). How to take it away.
 */
export function logVerb(dir: string, verb: string, log: string): () => void {
  const real = Bun.which("git", { PATH: process.env.PATH ?? "" }) ?? "git";
  const bin = join(dir, "log-bin");
  mkdirSync(bin, { recursive: true });
  const script = join(bin, "git");
  writeFileSync(
    script,
    [
      "#!/bin/sh",
      `case " $* " in *" ${verb} "*) echo "$*" >> '${log}';; esac`,
      `exec '${real}' "$@"`,
      "",
    ].join("\n"),
  );
  chmodSync(script, 0o755);
  const was = process.env.PATH;
  process.env.PATH = `${bin}:${was ?? ""}`;
  return () => {
    process.env.PATH = was;
  };
}

/** The merge commits (two parents or more) the calls in `log` of `logVerb` wrote. */
export const mergesWritten = (log: string): string[] =>
  existsSync(log)
    ? readFileSync(log, "utf8")
        .split("\n")
        .filter((l) => (l.match(/ -p /g) ?? []).length >= 2)
    : [];

export const until = async (f: () => boolean) => {
  const t = Date.now();
  while (!f()) {
    if (Date.now() - t > 20_000) throw new Error("never happened");
    await Bun.sleep(25);
  }
};

export const paused = (dir: string) => existsSync(join(dir, "paused"));
