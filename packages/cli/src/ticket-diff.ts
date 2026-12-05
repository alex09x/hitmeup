/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What a person accepts: the change of a Ticket's candidate against its base.
// The Ticket (as the server gave it) names the candidate Run's base_sha and
// head_sha; the change is read from a Git repository on this machine that
// holds both commits. Only fixed git invocations run, built here from shas
// that are checked first; nothing the caller wrote is ever run, and the
// server's database is not read. The MCP tool calls ticketDiff() as it is.

import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fail } from "./failure.ts";
import { at, type Json, list, maybeStr } from "./json.ts";

/** The patch text kept (bytes); a longer one is cut and marked truncated. */
export const PATCH_LIMIT = 64 * 1024;

export interface DiffFile {
  /** A, M, D, T, or R/C with `from` the old path. */
  status: string;
  path: string;
  from?: string;
}

export interface TicketDiff {
  ticket: string;
  base_sha: string;
  head_sha: string;
  /** The repository the change was read from. */
  repo: string;
  files: DiffFile[];
  files_total: number;
  patch: string;
  truncated: boolean;
  /** The size of the whole patch in bytes. */
  total_bytes: number;
}

const FULL_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** Every git command here runs with this and nothing from the user's own configuration. */
const FIXED = [
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "protocol.ext.allow=never",
];

/** The candidate's base and head of a Ticket; a clear failure when there is none or a sha is bad. */
export function candidateShas(ticket: Json): { base: string; head: string; repo?: string } {
  const name = maybeStr(ticket, "name") ?? "the Ticket";
  const cand = at(ticket, "candidate");
  if (cand === null || cand === undefined)
    throw fail("client.usage", `${name} has no candidate yet`);
  // The Ticket names its candidate by Run id; the shas are on that Run in its `runs`.
  let c: Json = cand;
  if (typeof cand === "string") {
    const run = list(ticket, "runs").find((r) => maybeStr(r, "id") === cand);
    if (run === undefined) {
      throw fail("client.usage", `the candidate Run of ${name} is not among its runs`);
    }
    c = run;
  }
  const base = maybeStr(c, "base_sha");
  const head = maybeStr(c, "head_sha");
  for (const [what, sha] of [
    ["base_sha", base],
    ["head_sha", head],
  ] as const) {
    if (sha === undefined || !FULL_SHA.test(sha)) {
      throw fail("client.usage", `the candidate of ${name} has no valid ${what}`);
    }
  }
  const repo = maybeStr(c, "repo");
  return { base: base as string, head: head as string, ...(repo === undefined ? {} : { repo }) };
}

interface GitOut {
  ok: boolean;
  total: number;
  bytes: Buffer;
}

/** One fixed git command in `dir`; the first `keep` bytes of its output and the whole size. */
async function git(dir: string, args: string[], keep: number): Promise<GitOut> {
  const p = Bun.spawn(["git", ...FIXED, "-C", dir, ...args], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
      LC_ALL: "C",
    },
  });
  const parts: Uint8Array[] = [];
  let kept = 0;
  let total = 0;
  for await (const chunk of p.stdout as AsyncIterable<Uint8Array>) {
    total += chunk.length;
    if (kept < keep) {
      const part = chunk.subarray(0, keep - kept);
      parts.push(part);
      kept += part.length;
    }
  }
  const ok = (await p.exited) === 0;
  return { ok, total, bytes: Buffer.concat(parts) };
}

async function holds(dir: string, shas: string[]): Promise<boolean> {
  if (!existsSync(dir)) return false;
  for (const sha of shas) {
    const r = await git(dir, ["cat-file", "-e", `${sha}^{commit}`], 0);
    if (!r.ok) return false;
  }
  return true;
}

/** `git diff --name-status -z` output as a list. */
function parseNames(raw: string): DiffFile[] {
  const parts = raw.split("\0");
  const files: DiffFile[] = [];
  for (let i = 0; i < parts.length; i++) {
    const code = parts[i];
    if (code === undefined || code === "") continue;
    const status = code.slice(0, 1);
    if (status === "R" || status === "C") {
      files.push({ status, path: parts[i + 2] ?? "", from: parts[i + 1] ?? "" });
      i += 2;
    } else {
      files.push({ status, path: parts[i + 1] ?? "" });
      i += 1;
    }
  }
  return files;
}

/** The change of the Ticket's candidate, read from the first of `places` that holds both commits. */
export async function ticketDiff(
  ticket: Json,
  places: string[],
  limit = PATCH_LIMIT,
): Promise<TicketDiff> {
  const { base, head } = candidateShas(ticket); // validated before any git call
  let repo: string | undefined;
  for (const p of places) {
    if (await holds(p, [base, head])) {
      repo = p;
      break;
    }
  }
  if (repo === undefined) {
    const looked = places.length > 0 ? places.join(", ") : "nowhere (no repository is known here)";
    throw fail(
      "client.no_repository",
      `no Git repository of the project on this machine holds the candidate (${base.slice(0, 12)}..${head.slice(0, 12)}); looked in: ${looked}. Use --repo PATH for a clone, or run it where the Runner's mirror is.`,
    );
  }
  const common = ["--no-ext-diff", "--no-textconv", "--no-color", "-M"];
  const names = await git(
    repo,
    ["diff", ...common, "--name-status", "-z", base, head],
    Number.MAX_SAFE_INTEGER,
  );
  const patch = await git(repo, ["diff", ...common, "--patch", base, head], limit);
  if (!names.ok || !patch.ok) {
    throw fail("client.io", `git could not diff ${base}..${head} in ${repo}`);
  }
  const all = parseNames(names.bytes.toString("utf8"));
  return {
    ticket: maybeStr(ticket, "name") ?? "",
    base_sha: base,
    head_sha: head,
    repo,
    files: all,
    files_total: all.length,
    patch: patch.bytes.toString("utf8"),
    truncated: patch.total > limit,
    total_bytes: patch.total,
  };
}

/**
 * Where this machine may hold the project's repository: the given paths, the clones of the
 * project's repositories under the owner's `worktrees` folder, the Runner's mirrors, and the
 * folder the command runs in (a clone being worked in).
 */
export function repoPlaces(
  given: string[],
  configDir: string,
  project: string,
  worktrees?: string,
  cwd: string | null = process.cwd(),
): string[] {
  const out = [...given];
  if (worktrees !== undefined) {
    const root = join(worktrees, project);
    try {
      for (const name of readdirSync(root)) {
        const clone = join(root, name, "clone");
        if (existsSync(clone)) out.push(clone);
      }
    } catch {
      // No such folder.
    }
  }
  const base = join(configDir, "runner-state", project);
  try {
    for (const role of readdirSync(base)) {
      const repos = join(base, role, "repos");
      if (!existsSync(repos)) continue;
      for (const r of readdirSync(repos)) if (r.endsWith(".git")) out.push(join(repos, r));
    }
  } catch {
    // No Runner here.
  }
  if (cwd !== null) out.push(cwd);
  return out;
}

/** The change as text for a person. */
export function diffText(d: TicketDiff): string {
  let out = `${d.ticket}: ${d.base_sha.slice(0, 12)}..${d.head_sha.slice(0, 12)} (from ${d.repo})\n`;
  out += `${d.files_total} file${d.files_total === 1 ? "" : "s"} changed\n`;
  for (const f of d.files) {
    out += `  ${f.status}  ${f.from !== undefined ? `${f.from} -> ` : ""}${f.path}\n`;
  }
  out += `\n${d.patch}`;
  if (d.patch !== "" && !d.patch.endsWith("\n")) out += "\n";
  if (d.truncated) out += `\n[patch cut at ${d.patch.length} of ${d.total_bytes} bytes]\n`;
  return out;
}
