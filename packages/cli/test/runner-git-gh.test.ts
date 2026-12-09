/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The gh credential helper of the Runner's git: a push to https://github.com
// gets its login from gh (a fake one), the global hooks still do not run, and
// the token is in no argument and no error text.

import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Git } from "../src/runner-git.ts";
import { credentialArgs, ghPath, loginVars } from "../src/runner-git-opts.ts";
import { fakeGhCredential, githubHttps } from "./fake-github-git.ts";

const URL = "https://github.com/octo/repo.git";
const TOKEN = "tok-7d41b0c9e2";

const git = () => new Git(["PATH", "HOME"], { name: "Test Owner", email: "owner@example.org" });

interface Setup {
  dir: string;
  mirror: string;
  sha: string;
  bare: string;
  calls: string;
  stop: () => void;
}

/** A repository with one commit, and a bare `octo/repo.git` behind the fake github.com. */
async function setup(serves: string): Promise<Setup> {
  const dir = mkdtempSync(join(tmpdir(), "hmu-gh-"));
  const root = join(dir, "srv");
  const bare = join(root, "octo", "repo.git");
  mkdirSync(bare, { recursive: true });
  const g = git();
  await g.plain(bare, ["init", "--quiet", "--bare"]);
  const server = githubHttps(dir, root, "x-access-token", serves);
  const mirror = join(dir, "work");
  mkdirSync(mirror);
  await g.plain(mirror, ["init", "--quiet", "-b", "main"]);
  await g.plain(mirror, ["config", "http.proxy", server.proxy]);
  await g.plain(mirror, ["config", "http.sslCAInfo", server.ca]);
  writeFileSync(join(mirror, "a.txt"), "a\n");
  await g.plain(mirror, ["add", "--all"]);
  await g.plain(mirror, ["commit", "--quiet", "-m", "first"]);
  const sha = await g.plain(mirror, ["rev-parse", "HEAD"]);
  const calls = join(dir, "calls.log");
  writeFileSync(calls, "");
  const stop = () => {
    server.stop();
    rmSync(dir, { recursive: true, force: true });
  };
  return { dir, mirror: join(mirror, ".git"), sha, bare, calls, stop };
}

/** Run `f` with some process variables set (undefined: removed), then put them back. */
async function withEnv(vars: Record<string, string | undefined>, f: () => Promise<void>) {
  const before = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  const apply = (v: Record<string, string | undefined>) => {
    for (const [k, x] of Object.entries(v)) {
      if (x === undefined) delete process.env[k];
      else process.env[k] = x;
    }
  };
  apply(vars);
  try {
    await f();
  } finally {
    apply(before);
  }
}

describe("the gh credential helper of Git.run", () => {
  test("options: an empty helper first, then gh auth git-credential; a path with a space is quoted", () => {
    const key = "credential.https://github.com.helper";
    expect(credentialArgs("push", "/opt/gh")).toEqual([
      "-c",
      `${key}=`,
      "-c",
      `${key}=!/opt/gh auth git-credential`,
    ]);
    expect(credentialArgs("ls-remote", "/my tools/gh")[3]).toBe(
      `${key}=!'/my tools/gh' auth git-credential`,
    );
    // Only the commands that talk to a remote.
    expect(credentialArgs("rev-parse", "/opt/gh")).toEqual([]);
    expect(credentialArgs(undefined, "/opt/gh")).toEqual([]);
  });

  test("gh comes from HMU_GH, else from PATH; none found: no option", async () => {
    expect(ghPath({ HMU_GH: "/x/gh", PATH: "" })).toBe("/x/gh");
    const dir = mkdtempSync(join(tmpdir(), "hmu-gh-path-"));
    try {
      expect(ghPath({ PATH: dir })).toBeUndefined();
      const gh = fakeGhCredential(dir, TOKEN, join(dir, "calls.log"));
      expect(ghPath({ PATH: dir })).toBe(gh);
      expect(ghPath({ PATH: "" })).toBeUndefined();
      await withEnv({ HMU_GH: undefined, PATH: "" }, async () => {
        expect(credentialArgs("fetch")).toEqual([]);
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("login variables are the ones gh finds its login by, and no token", () => {
    const vars = loginVars({ HOME: "/h", GH_CONFIG_DIR: "/c", GH_TOKEN: TOKEN, PATH: "/bin" });
    expect(vars).toEqual([
      ["HOME", "/h"],
      ["GH_CONFIG_DIR", "/c"],
    ]);
  });

  test("a push to https://github.com gets its credentials from gh (c5)", async () => {
    const s = await setup(TOKEN);
    try {
      const gh = fakeGhCredential(s.dir, TOKEN, s.calls);
      await withEnv({ HMU_GH: gh }, async () => {
        const refused = await git().push(s.mirror, URL, s.sha, "refs/heads/hmu/one");
        expect(refused).toBeUndefined();
      });
      expect(await git().plain(s.bare, ["rev-parse", "refs/heads/hmu/one"])).toBe(s.sha);
      expect(readFileSync(s.calls, "utf8")).toContain("auth git-credential get");
      // The login is found through HOME, given to this git.
      expect(readFileSync(s.calls, "utf8")).toContain(`HOME=${process.env.HOME}`);
    } finally {
      s.stop();
    }
  });

  test("a global hooksPath still does not run for the push (c6)", async () => {
    const s = await setup(TOKEN);
    try {
      const home = join(s.dir, "home");
      const hooks = join(home, "hooks");
      const marker = join(s.dir, "hook-ran");
      mkdirSync(hooks, { recursive: true });
      for (const name of ["pre-push", "reference-transaction"]) {
        writeFileSync(join(hooks, name), `#!/bin/sh\necho ${name} >> '${marker}'\n`, {
          mode: 0o755,
        });
      }
      writeFileSync(join(home, ".gitconfig"), `[core]\n\thooksPath = ${hooks}\n`);
      const gh = fakeGhCredential(s.dir, TOKEN, s.calls);
      await withEnv(
        { HMU_GH: gh, HOME: home, GIT_CONFIG_GLOBAL: join(home, ".gitconfig") },
        async () => {
          expect(await git().push(s.mirror, URL, s.sha, "refs/heads/hmu/two")).toBeUndefined();
        },
      );
      expect(await git().plain(s.bare, ["rev-parse", "refs/heads/hmu/two"])).toBe(s.sha);
      expect(existsSync(marker)).toBe(false);
      expect(readFileSync(s.calls, "utf8")).toContain(`HOME=${home}`);
    } finally {
      s.stop();
    }
  });

  test("the token is in no argument and no error text (c7)", async () => {
    // The server wants TOKEN; the fake gh serves another one: the push fails.
    const s = await setup(TOKEN);
    try {
      const other = "tok-other-55aa";
      const gh = fakeGhCredential(s.dir, other, s.calls);
      const args = credentialArgs("push", gh);
      expect(args.join(" ")).not.toContain(other);
      expect(args.join(" ")).not.toContain(TOKEN);
      // A `git` first on PATH that records its own arguments, then runs the real one.
      const real = Bun.which("git") ?? "git";
      const bin = join(s.dir, "bin");
      const argLog = join(s.dir, "git-argv.log");
      mkdirSync(bin);
      writeFileSync(
        join(bin, "git"),
        `#!/bin/sh\nprintf '%s\\n' "$@" >> '${argLog}'\nexec '${real}' "$@"\n`,
        { mode: 0o755 },
      );
      const path = `${bin}:${process.env.PATH ?? ""}`;
      await withEnv({ HMU_GH: gh, PATH: path }, async () => {
        const e = await git().push(s.mirror, URL, s.sha, "refs/heads/hmu/three");
        expect(e).toBeDefined();
        expect(e?.why).not.toContain(other);
        expect(e?.why).not.toContain(TOKEN);
      });
      const argv = readFileSync(argLog, "utf8");
      expect(argv).toContain("push");
      expect(argv).toContain(`credential.https://github.com.helper=!${gh} auth git-credential`);
      expect(argv).not.toContain(other);
      expect(argv).not.toContain(TOKEN);
      // gh that is logged out: git still runs, and fails without a token anywhere.
      const out = fakeGhCredential(s.dir, undefined, s.calls);
      await withEnv({ HMU_GH: out }, async () => {
        const e = await git().push(s.mirror, URL, s.sha, "refs/heads/hmu/four");
        expect(e).toBeDefined();
        expect(e?.why).not.toContain(TOKEN);
      });
    } finally {
      s.stop();
    }
  });

  test("a relative HMU_GH is resolved to an absolute path", () => {
    const rel = ghPath({ HMU_GH: "./bin/gh", PATH: "" });
    expect(rel).toBe(join(process.cwd(), "bin/gh"));
    const abs = ghPath({ HMU_GH: "/opt/gh/bin/gh", PATH: "" });
    expect(abs).toBe("/opt/gh/bin/gh");
    expect(ghPath({ HMU_GH: "no-such-gh-xyz", PATH: "" })).toBeUndefined();
  });
});
