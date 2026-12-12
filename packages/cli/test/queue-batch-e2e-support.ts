/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The set-up of the Queue's batch landing tests (queue-batch.ts) on top of
// the GitHub landing set-up (queue-green-support.ts): several Tickets of
// Request site, each writing its own file, built and accepted in order; the
// fake GitHub's checks decided from the commit itself; the remote's pushes
// of the base counted; the base turned red for every Request but one.

import { Database } from "bun:sqlite";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getProjectDb } from "@hitmeup/server/src/projects.ts";
import type { FakeGithub } from "./fake-github.ts";
import type { Harness } from "./harness.ts";
import { ok } from "./hosting.ts";
import { projectId } from "./messaging-support.ts";
import {
  accepted,
  GREEN,
  g,
  info,
  type Json,
  type Many,
  queue,
  RED,
  type Setup,
} from "./queue-green-support.ts";

/**
 * The agent: Ticket `code#n` writes `code-n.txt`, unless `files` names
 * another file for it (two Tickets that write one file conflict).
 */
export const writer = (files: Record<string, string> = {}) => {
  const cases = Object.entries(files)
    .map(([t, f]) => `  ${t}) f=${f} ;;\n`)
    .join("");
  return `t=$(printf '%s' "$1" | grep -o 'Ticket [a-z0-9-]*#[0-9]*' | head -n 1 | sed 's/^Ticket //; s/#/-/')
[ -n "$t" ] || exit 5
f="$t.txt"
case "$t" in
${cases}  *) ;;
esac
printf '%s\\n' "$t" > "$f"`;
};

/** Ticket site#`n` … of Request site (site#1 is there already). */
export async function siteTickets(h: Harness, upTo: number): Promise<void> {
  for (let n = 2; n <= upTo; n++)
    await ok(h, [
      ...["-p", "shop", "ticket", "new", "site", "Page", String(n)],
      ...["-c", `page ${n} opens`, "--profile", "web"],
    ]);
}

/** Request "fix main" (code fix) in Building with Ticket fix#1. */
export async function fixRequest(h: Harness): Promise<void> {
  await ok(h, ["-p", "shop", "request", "new", "#dev", "fix", "main", "--code", "fix"]);
  await ok(h, ["-p", "shop", "request", "move", "fix", "shaping"]);
  const spec = join(h.dir, "FIX.md");
  writeFileSync(spec, "Goal: main is green.\n");
  await ok(h, ["-p", "shop", "request", "spec", "fix", "--file", spec]);
  const rev = JSON.parse(await ok(h, ["-p", "shop", "--json", "request", "show", "fix"])) as Json;
  await ok(h, ["-p", "shop", "request", "move", "fix", "building", "--if-rev", String(rev.rev)]);
  await ok(h, [
    ...["-p", "shop", "ticket", "new", "fix", "Fix", "the", "base"],
    ...["-c", "main is green", "--profile", "web"],
  ]);
}

export interface Batch extends Setup {
  /** The base before the Queue ran. */
  base: string;
  /** The commit Ticket `name`'s Run built. */
  built(name: string): Promise<string>;
}

/**
 * Tickets built and accepted in the order `accept` (site#1… by default
 * `n` of them); the fake's checks green unless a commit holds one of the
 * `breaks` files; the remote counts its base pushes from here on.
 */
export async function batchStand(
  h: Harness,
  o: { n?: number; accept?: string[]; breaks?: string[]; fix?: boolean } & Many = {},
): Promise<Batch> {
  const n = o.n ?? 4;
  const names = o.accept ?? Array.from({ length: n }, (_, i) => `site#${i + 1}`);
  const s = await accepted(h, {
    agent: o.agent ?? writer(),
    ...(o.checks === undefined ? {} : { checks: o.checks }),
    accept: names,
    more: async () => {
      await siteTickets(h, n);
      if (o.fix) await fixRequest(h);
    },
  });
  const { fake } = s;
  fake.setRules("main", { contexts: ["build", "lint"], requirePullRequest: true });
  fake.hooks.runs = (sha) => (holds(h, fake, sha, o.breaks ?? []) ? [...RED] : [...GREEN]);
  g(h, fake.remote, "config", "core.logAllRefUpdates", "always");
  const base = g(h, fake.remote, "rev-parse", "main");
  const built = async (name: string) =>
    String((((await info(h, name)).runs as Json[])[0] as Json).head_sha);
  return { ...s, base, built };
}

/** Whether commit `sha` of the fake's repository holds one of `files`. */
export const holds = (h: Harness, f: FakeGithub, sha: string, files: string[]) =>
  files.some(
    (p) =>
      Bun.spawnSync(["git", "--git-dir", f.remote, "cat-file", "-e", `${sha}:${p}`], {
        cwd: h.dir,
      }).exitCode === 0,
  );

/** How many times the base moved on the remote since the stand was made. */
export const pushes = (f: FakeGithub): number => {
  const log = join(f.remote, "logs", "refs", "heads", "main");
  return existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).length : 0;
};

/** The Tickets of the commits on the remote base after `base`, oldest first. */
export const landed = (h: Harness, f: FakeGithub, base: string): string[] =>
  g(h, f.remote, "rev-list", "--reverse", `${base}..main`)
    .split("\n")
    .filter(Boolean)
    .map((c) => /^Ticket: (\S+)$/m.exec(g(h, f.remote, "show", "-s", "--format=%B", c))?.[1] ?? c);

/** The commits whose check runs were asked for, each once, in the order first asked. */
export const checked = (f: FakeGithub): string[] => {
  const seen: string[] = [];
  for (const l of f.log) {
    const sha = /\/commits\/([0-9a-f]+)\/check-runs/.exec(l)?.[1];
    if (sha !== undefined && !seen.includes(sha)) seen.push(sha);
  }
  return seen;
};

/** The states of Tickets `names`. */
export const states = async (h: Harness, names: string[]) =>
  Promise.all(names.map(async (n) => String((await info(h, n)).state)));

/** Turn base main red for every Request but `request` (by code): the "fix main" Request ciHolds exempts. */
export function redBase(h: Harness, request: string): void {
  const db = getProjectDb(h.srv.state.projects, projectId(h, "shop"));
  const c = new Database(db.path);
  try {
    const id = c
      .query<{ id: string }, [string]>("SELECT id FROM work_requests WHERE code=?1")
      .get(request)?.id;
    c.run(
      `INSERT OR REPLACE INTO ci_base(repo, branch, state, head_sha, first_red_sha, request_id, changed_at, updated_at)
       VALUES ('web', 'main', 'red', ?1, ?1, ?2, 0, 0)`,
      ["b".repeat(40), id ?? null],
    );
  } finally {
    c.close();
  }
}

/** The work_queue rows of the project: phase, device, batch. */
export function rows(h: Harness): Json[] {
  const db = getProjectDb(h.srv.state.projects, projectId(h, "shop"));
  const c = new Database(db.path, { readonly: true });
  try {
    return c
      .query("SELECT id, fence, phase, device_id, batch_id, batch_pos FROM work_queue ORDER BY id")
      .all() as Json[];
  } finally {
    c.close();
  }
}

/** Wait until `done()` holds; the test fails instead of hanging. */
export async function until(what: string, done: () => boolean): Promise<void> {
  const end = Date.now() + 60_000;
  while (!done()) {
    if (Date.now() > end) throw new Error(`waited too long for ${what}`);
    await Bun.sleep(20);
  }
}

export { queue };
