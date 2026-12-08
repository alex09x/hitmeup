/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A team bound to a GitHub link with a working folder (no Rust counterpart):
// the machine clones a missing folder, checks an existing one, refuses any
// other with a reason the owner reads on the server, and writes the folder and
// the link, never a token, into the runner and Queue configuration. GitHub is
// a bare repository: git's own `insteadOf` sends the link to it.

import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Harness } from "./harness.ts";
import { git } from "./runner-support.ts";
import { setup, web } from "./worker-team-support.ts";

setDefaultTimeout(240_000);

type Json = Record<string, unknown>;
const LINK = "https://github.com/acme/shop";
const SECRET = "ghp_0123456789abcdefghijklmnopqrstuvwxyz";

let saved: Record<string, string | undefined> = {};
beforeEach(() => {
  saved = {
    GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
    GH_TOKEN: process.env.GH_TOKEN,
    GITHUB_TOKEN: process.env.GITHUB_TOKEN,
  };
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

/** The bare repository standing in for GitHub; git sends the link to it. */
function github(h: Harness): string {
  const bare = join(h.dir, "github-shop.git");
  git(h.dir, ["clone", "--quiet", "--bare", "--", join(h.dir, "seed"), bare]);
  const config = join(h.dir, "gitconfig");
  writeFileSync(config, `[url "file://${bare}"]\n\tinsteadOf = ${LINK}\n`);
  process.env.GIT_CONFIG_GLOBAL = config;
  // The machine has a login; none of it may reach a file of ours.
  process.env.GH_TOKEN = SECRET;
  process.env.GITHUB_TOKEN = SECRET;
  return bare;
}

async function bound(h: Harness, origin: string, folder: string): Promise<void> {
  const machine = JSON.parse(readFileSync(join(h.configDir(), "worker/machine.json"), "utf8"));
  await web(h, "PUT", "/v1/projects/shop/worker-team", {
    worker_id: machine.worker_id,
    group: "dev",
    repo: {
      name: "web",
      url: origin,
      base: "main",
      author: { name: "Test Owner", email: "owner@example.org" },
      github: LINK,
      folder,
    },
    template: "web",
    adopt: {},
  });
}

/** Every installed role file of project shop, as text. */
function installed(h: Harness): [string, string][] {
  const out: [string, string][] = [];
  const walk = (dir: string) => {
    if (!existsSync(dir)) return;
    for (const n of readdirSync(dir)) {
      const p = join(dir, n);
      if (statSync(p).isDirectory()) walk(p);
      else if (p.endsWith(".json")) out.push([p, readFileSync(p, "utf8")]);
    }
  };
  walk(join(h.configDir(), "worker/roles/shop"));
  return out;
}

const refused = async (h: Harness) =>
  (((await web(h, "GET", "/v1/projects/shop/worker-team")).repo as Json).refused ?? null) as
    | string
    | null;

test("a missing folder is cloned, and the configuration names it and the link, with no token", async () => {
  const h = await Harness.start();
  const origin = await setup(h);
  const bare = github(h);
  const folder = join(h.dir, "workspace", "shop");
  await bound(h, origin, folder);
  expect(existsSync(folder)).toBe(false);
  expect(await h.run(["worker", "run", "--once"])).toBe(0);
  // Cloned with git's own setup, from the link.
  expect(readFileSync(join(folder, "README.md"), "utf8")).toBe("# web\n");
  expect(git(folder, ["rev-parse", "HEAD"])).toBe(
    git(h.dir, ["--git-dir", bare, "rev-parse", "HEAD"]),
  );
  expect(await refused(h)).toBeNull();
  const files = installed(h);
  expect(files.length).toBe(5);
  for (const [path, text] of files) {
    expect(text).not.toContain(SECRET);
    expect(text.toLowerCase()).not.toMatch(/token|ghp_|github_pat|authorization/);
    const v = JSON.parse(text) as Json;
    const repo = (path.includes("/queue/") ? v : (v.repos as Json | undefined)?.web) as
      | Json
      | undefined;
    // The chat host has no repository.
    if (path.includes("/chat/")) continue;
    expect([path, repo?.github, repo?.folder]).toEqual([path, LINK, folder]);
  }
  expect(files.some(([p]) => p.includes("/queue/"))).toBe(true);
  expect(readFileSync(join(h.configDir(), "worker/installed.json"), "utf8")).not.toContain(SECRET);
});

test("an existing folder with the same origin is bound as it is: no clone, no change", async () => {
  const h = await Harness.start();
  const origin = await setup(h);
  const bare = github(h);
  const folder = join(h.dir, "mine");
  // A clone through ssh-style origin, on its own branch, with staged and unstaged work.
  git(h.dir, ["clone", "--quiet", "--", bare, folder]);
  git(folder, ["remote", "set-url", "origin", "git@github.com:Acme/Shop.git"]);
  git(folder, ["checkout", "--quiet", "-b", "topic"]);
  writeFileSync(join(folder, "staged.txt"), "staged\n");
  git(folder, ["add", "staged.txt"]);
  writeFileSync(join(folder, "README.md"), "# edited\n");
  writeFileSync(join(folder, "untracked.txt"), "untracked\n");
  // Something GitHub has that the folder has not: a fetch would show it.
  const other = join(h.dir, "other");
  git(h.dir, ["clone", "--quiet", "--", bare, other]);
  writeFileSync(join(other, "later.txt"), "later\n");
  git(other, ["add", "later.txt"]);
  git(other, ["commit", "--quiet", "-m", "later"]);
  git(other, ["push", "--quiet", "origin", "HEAD"]);
  const state = () => ({
    head: git(folder, ["symbolic-ref", "HEAD"]),
    refs: git(folder, ["for-each-ref"]),
    status: git(folder, ["status", "--porcelain=v2", "--branch"]),
    index: git(folder, ["ls-files", "--stage"]),
    files: ["README.md", "staged.txt", "untracked.txt"].map((f) =>
      readFileSync(join(folder, f), "utf8"),
    ),
    all: readdirSync(folder).sort(),
  });
  const before = state();
  await bound(h, origin, folder);
  expect(await h.run(["worker", "run", "--once"])).toBe(0);
  expect(state()).toEqual(before);
  expect(await refused(h)).toBeNull();
  const queue = installed(h).find(([p]) => p.includes("/queue/")) as [string, string];
  expect(JSON.parse(queue[1])).toMatchObject({ github: LINK, folder });
});

test("a folder that is another repository, or no repository, is refused with its reason on the server", async () => {
  const h = await Harness.start();
  const origin = await setup(h);
  github(h);
  const wrong = join(h.dir, "wrong");
  git(h.dir, ["clone", "--quiet", "--", join(h.dir, "seed"), wrong]);
  git(wrong, ["remote", "set-url", "origin", "https://user:s3cr3tpw@github.com/acme/other.git"]);
  await bound(h, origin, wrong);
  // Every role is refused: the pass fails, and nothing is installed.
  expect(await h.run(["worker", "run", "--once"])).not.toBe(0);
  const why = await refused(h);
  expect(why).toContain(wrong);
  expect(why).toContain("https://github.com/acme/other");
  expect(why).toContain(LINK);
  expect(why).not.toContain("s3cr3tpw");
  expect(installed(h)).toEqual([]);
  expect(git(wrong, ["remote", "get-url", "origin"])).toContain("acme/other");

  // A folder that is not a repository.
  const plain = join(h.dir, "plain");
  mkdirSync(plain);
  writeFileSync(join(plain, "notes.txt"), "mine\n");
  await web(h, "PUT", "/v1/projects/shop/repos/web/link", { folder: plain });
  expect(await h.run(["worker", "run", "--once"])).not.toBe(0);
  expect(await refused(h)).toContain("not a git repository");
  expect(readdirSync(plain)).toEqual(["notes.txt"]);
  expect(installed(h)).toEqual([]);

  // The owner chooses a folder that is not there: it is cloned, and the reason goes.
  const fresh = join(h.dir, "fresh");
  await web(h, "PUT", "/v1/projects/shop/repos/web/link", { folder: fresh });
  expect(await h.run(["worker", "run", "--once"])).toBe(0);
  expect(existsSync(join(fresh, "README.md"))).toBe(true);
  expect(await refused(h)).toBeNull();
  expect(installed(h).length).toBe(5);
});
