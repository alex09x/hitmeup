/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The format fix of the Runner policy (runner-fmt-fix.ts): a check list that
// fails only on formatting ends green after the fix, in the same candidate and
// with a second check attempt; any other failure stays the ordinary failed
// Run with no extra commit; a profile with no fix argv runs its checks once.

import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { work } from "@hitmeup/proto";
import { build } from "../src/runner-build.ts";
import { parseRunnerConfig } from "../src/runner-config.ts";
import { Git } from "../src/runner-git.ts";
import { Job } from "../src/runner-job.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "hmu-fmt-"));
const never = new Promise<string>(() => {});
const OWNER = { name: "Test Owner", email: "owner@example.org" };
const git = new Git(["PATH", "HOME"], OWNER);

async function origin(dir: string): Promise<[string, string]> {
  const plain = async (cwd: string, list: string[]) =>
    Git.said(await git.run(cwd, undefined, list), list);
  const seed = join(dir, "seed");
  mkdirSync(seed, { recursive: true });
  await plain(seed, ["init", "--quiet", "-b", "main"]);
  writeFileSync(join(seed, "README.md"), "# web\n");
  await plain(seed, ["add", "--all"]);
  await plain(seed, ["commit", "--quiet", "-m", "first"]);
  const head = (await plain(seed, ["rev-parse", "HEAD"])).trim();
  await plain(dir, ["clone", "--quiet", "--bare", "--", seed, join(dir, "origin.git")]);
  return [join(dir, "origin.git"), head];
}

/** Run a Run whose agent writes `fmt.txt`; the check passes on `good`; `fix` is the policy's fix argv. */
async function run(opts: { fix?: string[]; checkExtra?: string; fixed?: string }) {
  const d = tmp();
  const [url, base] = await origin(d);
  const log = join(d, "attempts.log");
  const checks = [
    [
      "sh",
      "-c",
      `echo attempt >> ${log}; ${opts.checkExtra ?? "true"}; test "$(cat fmt.txt)" = good`,
    ],
  ];
  const digest = work.profileDigest("web", 1, "web", checks, 60);
  const cfg = parseRunnerConfig(
    "p",
    JSON.stringify({
      agent_id: "A",
      command: ["sh", "-c", "echo bad > fmt.txt"],
      repos: { web: { url, base: "main" } },
      profiles: { web: { rev: 1, sha256: digest } },
      git_env: ["PATH", "HOME"],
      ...(opts.fix === undefined ? {} : { format_fix: { web: opts.fix } }),
    }),
    "A",
    true,
  );
  const handoff = {
    run: { id: "R1", purpose: "build", ref: "refs/heads/hmu/web-1/r1", fence: 1 },
    repo: { name: "web", url, base: "main" },
    profile: { name: "web", rev: 1, repo: "web", checks, timeout_s: 60 },
    author: OWNER,
    ticket: { name: "web#1", title: "The page", text: "x", criteria: [], fix_round: 1 },
    request: { code: "web", title: "Site", text: "a site" },
    previous: null,
  };
  const job = new Job({
    cfg,
    state: join(d, "state"),
    addr: "shop/builder",
    handoff,
    argv: cfg.command,
    managed: false,
    cancel: never,
  });
  const [end, push] = await build(job);
  let attempts = 0;
  try {
    attempts = readFileSync(log, "utf8").trim().split("\n").length;
  } catch {
    attempts = 0;
  }
  const count = async (head: string) =>
    Number(
      Git.said(
        await git.run(url, undefined, [
          "--git-dir",
          url,
          "rev-list",
          "--count",
          `${base}..${head}`,
        ]),
        [],
      ),
    );
  return { end, push, attempts, base, count, url };
}

const FIX = ["sh", "-c", "echo good > fmt.txt"];

describe("a check list that fails only on formatting", () => {
  test("ends green: the fix is in the same candidate and the checks ran twice", async () => {
    const r = await run({ fix: FIX });
    expect(r.end.failed).toBeUndefined();
    const result = r.end.result as Record<string, any>;
    expect(result.checks).toHaveLength(1);
    expect(result.checks[0].exit).toBe(0);
    expect(r.attempts).toBe(2);
    expect(result.head_sha).toBe(r.push as string);
    // Still one commit on the base, carrying the fixed file.
    expect(await r.count(result.head_sha)).toBe(1);
    const shown = Git.said(
      await git.run(r.url, undefined, ["--git-dir", r.url, "show", `${result.head_sha}:fmt.txt`]),
      [],
    );
    expect(shown.trim()).toBe("good");
    // The facts show the fix, its commits and the first, failed attempt.
    expect(result.format_fix.argv).toEqual(FIX);
    expect(result.format_fix.head).toBe(result.head_sha);
    expect(result.format_fix.from_head).not.toBe(result.head_sha);
    expect(result.format_fix.first[0].exit).not.toBe(0);
  }, 60_000);
});

describe("a check list that fails for another reason", () => {
  test("a fix that changes nothing: the first failure, no extra commit", async () => {
    const r = await run({ fix: ["true"] });
    const result = r.end.result as Record<string, any>;
    expect(result.checks[0].exit).not.toBe(0);
    expect(result.format_fix).toBeUndefined();
    expect(r.attempts).toBe(1);
    expect(await r.count(result.head_sha)).toBe(1);
    expect(result.head_sha).toBe(r.push as string);
  }, 60_000);

  test("a rerun that still fails: the first failure with the old head", async () => {
    const r = await run({ fix: FIX, checkExtra: "echo other >&2; exit 3" });
    const result = r.end.result as Record<string, any>;
    expect(result.checks[0].exit).toBe(3);
    expect(result.format_fix).toBeUndefined();
    expect(r.attempts).toBe(2);
    expect(await r.count(result.head_sha)).toBe(1);
    const shown = Git.said(
      await git.run(r.url, undefined, ["--git-dir", r.url, "show", `${result.head_sha}:fmt.txt`]),
      [],
    );
    expect(shown.trim()).toBe("bad");
  }, 60_000);

  test("a failing fix: the first failure", async () => {
    const r = await run({ fix: ["sh", "-c", "echo good > fmt.txt; exit 1"] });
    const result = r.end.result as Record<string, any>;
    expect(result.checks[0].exit).not.toBe(0);
    expect(result.format_fix).toBeUndefined();
    expect(r.attempts).toBe(1);
  }, 60_000);
});

describe("a profile with no fix argv", () => {
  test("runs its checks once and runs no fix", async () => {
    const r = await run({});
    const result = r.end.result as Record<string, any>;
    expect(result.checks[0].exit).not.toBe(0);
    expect(result.format_fix).toBeUndefined();
    expect(r.attempts).toBe(1);
    expect(await r.count(result.head_sha)).toBe(1);
  }, 60_000);
});

describe("the policy's fix argv", () => {
  const parse = (extra: unknown) =>
    parseRunnerConfig(
      "p",
      JSON.stringify({ agent_id: "A", command: ["x"], ...(extra as object) }),
      "A",
      true,
    );

  test("is accepted per profile and defaults to none", () => {
    expect(parse({ format_fix: { web: ["fmt", "--write"] } }).format_fix).toEqual({
      web: ["fmt", "--write"],
    });
    expect(parse({}).format_fix).toEqual({});
  });

  test("an empty program name or an empty argv is refused", () => {
    expect(() => parse({ format_fix: { web: [""] } })).toThrow("program must not be empty");
    expect(() => parse({ format_fix: { web: [] } })).toThrow();
  });
});
