/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A fix round that only amends the commit message of the agent's checkout: a
// new candidate with the same tree and the amended message, which goes on to
// the checks; no change at all still fails; an invalid message is refused.

import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { work } from "@hitmeup/proto";
import { build } from "../src/runner-build.ts";
import { parseRunnerConfig } from "../src/runner-config.ts";
import { Git } from "../src/runner-git.ts";
import { Job } from "../src/runner-job.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "hmu-msgonly-"));
const never = new Promise<string>(() => {});
const OWNER = { name: "Test Owner", email: "owner@example.org" };
const PERSON = "-c user.name=Agent -c user.email=agent@example.org";

/** A bare origin with one commit on main: its path and that commit. */
async function origin(dir: string): Promise<[string, string]> {
  const g = new Git(["PATH", "HOME"], OWNER);
  const plain = async (cwd: string, list: string[]) =>
    Git.said(await g.run(cwd, undefined, list), list);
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

/** Run `script` as the agent of a fix Run; the end, the push, and what git says of the candidate. */
async function run(script: string) {
  const d = tmp();
  const [url, head] = await origin(d);
  const checks = [["sh", "-c", "echo checked"]];
  const digest = work.profileDigest("web", 1, "web", checks, 60);
  const cfg = parseRunnerConfig(
    "p",
    JSON.stringify({
      agent_id: "A",
      command: ["sh", "-c", script],
      repos: { web: { url, base: "main" } },
      profiles: { web: { rev: 1, sha256: digest } },
      git_env: ["PATH", "HOME"],
    }),
    "A",
    true,
  );
  const handoff = {
    run: { id: "R1", purpose: "fix", ref: "refs/heads/hmu/web-1/r1", fence: 1 },
    repo: { name: "web", url, base: "main" },
    profile: { name: "web", rev: 1, repo: "web", checks, timeout_s: 60 },
    author: OWNER,
    ticket: { name: "web#1", title: "The page", text: "x", criteria: [], fix_round: 1 },
    request: { code: "web", title: "Site", text: "a site" },
    previous: { ref: "refs/heads/main", head_sha: head, run: "R0" },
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
  const git = new Git(["PATH", "HOME"], OWNER);
  const show = async (sha: string, format: string) =>
    Git.said(await git.run(url, [url], ["show", "-s", `--format=${format}`, sha, "--"]), []);
  return { end, push, head, show };
}

const amend = (message: string) => `git ${PERSON} commit --quiet --amend -m '${message}'`;

describe("a fix round that only amends the commit message", () => {
  test("ends with a new candidate: same tree, the amended message, on to the checks", async () => {
    const r = await run(amend("A better title\n\nTicket: web#1"));
    expect(r.end.failed).toBeUndefined();
    const result = r.end.result as { head_sha: string; checks: { exit: number }[] };
    expect(result.head_sha).not.toBe(r.head);
    expect(r.push).toBe(result.head_sha);
    expect(result.checks[0]?.exit).toBe(0);
    expect(await r.show(result.head_sha, "%T")).toBe(await r.show(r.head, "%T"));
    expect(await r.show(result.head_sha, "%B")).toBe("A better title\n\nTicket: web#1");
    // One commit on the base (here the same commit the candidate was made from).
    expect(await r.show(result.head_sha, "%P")).toBe(r.head);
  }, 30_000);

  test("a message kept together with a file change is kept as well", async () => {
    const r = await run(`echo more > new.txt; git add new.txt; ${amend("Both\n\nTicket: web#1")}`);
    const result = r.end.result as { head_sha: string };
    expect(await r.show(result.head_sha, "%s")).toBe("Both");
    expect(await r.show(result.head_sha, "%T")).not.toBe(await r.show(r.head, "%T"));
  }, 30_000);

  test("no change of the files or the message still fails", async () => {
    const r = await run(`${amend("first")}`);
    expect(r.end.failed).toBe("the agent changed nothing");
    expect(r.push).toBeUndefined();
  }, 30_000);

  test("a message without the Ticket line is refused", async () => {
    const r = await run(amend("A better title"));
    expect(r.end.failed).toContain('must end with the line "Ticket: web#1"');
    expect(r.push).toBeUndefined();
  }, 30_000);

  test("a co-author or generated line is refused", async () => {
    const co = await run(amend("T\n\nCo-Authored-By: Someone <s@example.org>\n\nTicket: web#1"));
    expect(co.end.failed).toContain("co-author or generated");
    const gen = await run(amend("T\n\nGenerated with a tool\n\nTicket: web#1"));
    expect(gen.end.failed).toContain("co-author or generated");
    expect(gen.push).toBeUndefined();
  }, 60_000);
});
