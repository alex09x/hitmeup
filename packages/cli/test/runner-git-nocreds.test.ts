/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A push to https://github.com with no gh, or with a gh that gives no login,
// ends with one clear error that names `gh auth login`, and the Queue's push
// is not run again in the same pass. Other push failures keep their text.

import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Git } from "../src/runner-git.ts";
import { updateBase } from "../src/runner-git-merge.ts";
import { fakeGhCredential, githubHttps } from "./fake-github-git.ts";

const URL = "https://github.com/octo/repo.git";
const git = () => new Git(["PATH", "HOME"], { name: "Test Owner", email: "owner@example.org" });

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), "hmu-nocreds-"));
  const root = join(dir, "srv");
  const bare = join(root, "octo", "repo.git");
  mkdirSync(bare, { recursive: true });
  const g = git();
  await g.plain(bare, ["init", "--quiet", "--bare"]);
  const server = githubHttps(dir, root, "x-access-token", "tok-needed-91");
  const work = join(dir, "work");
  mkdirSync(work);
  await g.plain(work, ["init", "--quiet", "-b", "main"]);
  await g.plain(work, ["config", "http.proxy", server.proxy]);
  await g.plain(work, ["config", "http.sslCAInfo", server.ca]);
  writeFileSync(join(work, "a.txt"), "a\n");
  await g.plain(work, ["add", "--all"]);
  await g.plain(work, ["commit", "--quiet", "-m", "first"]);
  const sha = await g.plain(work, ["rev-parse", "HEAD"]);
  // A `git` first on PATH that records each command's name, then runs the real one.
  const real = Bun.which("git") ?? "git";
  const bin = join(dir, "bin");
  const log = join(dir, "git-commands.log");
  mkdirSync(bin);
  writeFileSync(log, "");
  writeFileSync(
    join(bin, "git"),
    `#!/bin/sh\nfor a in "$@"; do case "$a" in push|fetch|ls-remote) echo "$a" >> '${log}';; esac; done\nexec '${real}' "$@"\n`,
    { mode: 0o755 },
  );
  const count = (word: string) =>
    readFileSync(log, "utf8")
      .split("\n")
      .filter((l) => l === word).length;
  const stop = () => {
    server.stop();
    rmSync(dir, { recursive: true, force: true });
  };
  return { dir, mirror: join(work, ".git"), sha, bin, count, stop };
}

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

describe("a push without GitHub credentials", () => {
  for (const kind of ["no gh", "a gh that refuses"]) {
    test(`${kind}: one clear error naming gh auth login, and one push in the pass`, async () => {
      const s = await setup();
      try {
        const gh =
          kind === "no gh"
            ? "no-such-gh-xyz"
            : fakeGhCredential(s.dir, undefined, join(s.dir, "calls.log"));
        await withEnv({ HMU_GH: gh, PATH: `${s.bin}:${process.env.PATH ?? ""}` }, async () => {
          // The landing's push, as the Queue makes it (updateBase), then what it does on failure.
          const e = await updateBase(git(), s.mirror, URL, "main", s.sha, s.sha);
          expect(e?.credentials).toBe(true);
          expect(e?.refused).toBe(false);
          expect(e?.why).toContain("gh auth login");
          expect(e?.why).not.toContain("could not read Username");
          expect(e?.why).not.toContain("tok-");
          expect(s.count("push")).toBe(1);
          // A command that reads the remote says the same, once.
          const read = await git()
            .remote(s.mirror, URL, "refs/heads/main")
            .catch((x) => x as Error);
          expect((read as Error).message).toContain("gh auth login");
          expect((read as Error).message).not.toContain("could not read Username");
        });
      } finally {
        s.stop();
      }
    });
  }

  test("a remote that refuses keeps its own text and is not a credentials failure", async () => {
    const s = await setup();
    try {
      const bare = join(s.dir, "plain.git");
      await git().plain(s.dir, ["init", "--quiet", "--bare", bare]);
      writeFileSync(
        join(bare, "hooks", "pre-receive"),
        '#!/bin/sh\necho "please run gh auth login elsewhere" >&2\nexit 1\n',
        { mode: 0o755 },
      );
      const rejected = await git().pushWithLease(
        s.mirror,
        bare,
        "--force-with-lease=refs/heads/rejected:",
        `${s.sha}:refs/heads/rejected`,
      );
      expect(rejected?.credentials).toBeUndefined();
      expect(rejected?.refused).toBe(true);
      expect(rejected?.why).toContain("please run gh auth login elsewhere");
      rmSync(join(bare, "hooks", "pre-receive"));
      await git().push(s.mirror, bare, s.sha, "refs/heads/x");
      // A second commit, pushed under a lease that names another commit: it is refused.
      const next = await git().ok(s.mirror, [
        "commit-tree",
        `${s.sha}^{tree}`,
        "-p",
        s.sha,
        "-m",
        "two",
      ]);
      const e = await git().pushWithLease(
        s.mirror,
        bare,
        `--force-with-lease=refs/heads/x:${"1".repeat(40)}`,
        `${next}:refs/heads/x`,
      );
      expect(e).toBeDefined();
      expect(e?.credentials).toBeUndefined();
      expect(e?.why).not.toContain("gh auth login");
      // A lost connection to a host that is not there.
      const lost = await git().pushWithLease(
        s.mirror,
        "https://127.0.0.1:1/octo/repo.git",
        "--force-with-lease=refs/heads/x:",
        `${s.sha}:refs/heads/x`,
      );
      expect(lost?.credentials).toBeUndefined();
      expect(lost?.why).not.toContain("gh auth login");
    } finally {
      s.stop();
    }
  });
});
