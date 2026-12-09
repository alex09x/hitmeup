/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `hmu queue --once` in the mode "PR, land on green checks" on a project whose remote is
// https://github.com, read by anyone and written only with a login, when the machine's gh
// gives no credentials (no gh, or a gh that refuses): the pass ends with one error that
// names `gh auth login`, and the Queue's push is run once, not again in the same pass.

import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { creds, EXIT_OK } from "../src/index.ts";
import { type FakeGithub, startFakeGithub } from "./fake-github.ts";
import { fakeGhCredential, githubHttps } from "./fake-github-git.ts";
import { Harness } from "./harness.ts";
import { ok } from "./hosting.ts";
import { agent, git, pass, shop } from "./runner-support.ts";

setDefaultTimeout(120_000);

type Json = Record<string, unknown>;

const BRANCH_REF = "refs/heads/hitmeup/site-1";
const GREEN = [{ name: "build", status: "completed", conclusion: "success" }] as const;

const info = async (h: Harness, name: string) =>
  JSON.parse(await ok(h, ["-p", "shop", "--json", "ticket", "show", name])) as Json;

/** git on the bare repository `dir`. */
const g = (h: Harness, dir: string, ...args: string[]) => git(h.dir, ["--git-dir", dir, ...args]);

async function setLanding(h: Harness, landing: string): Promise<void> {
  const r = await fetch(`${h.srv.url}/v1/projects/shop/repos/web/link`, {
    method: "PUT",
    headers: {
      "Hmu-Version": "1",
      "Content-Type": "application/json",
      Authorization: `Bearer ${creds.load(h.configDir())?.token}`,
    },
    body: JSON.stringify({ landing }),
  });
  expect(r.status).toBe(200);
}

/** Ticket site#1 built in a clone of the fake GitHub's repository, accepted, the Queue enrolled on it. */
async function accepted(h: Harness) {
  const fake = startFakeGithub("acme/widgets");
  const origin = await shop(h, agent(h.dir, "writer", "echo first > first.txt"), []);
  g(h, origin, "push", "--quiet", fake.remote, "main:main");
  const folder = join(h.dir, "workspace", "web");
  mkdirSync(join(h.dir, "workspace"), { recursive: true });
  git(h.dir, ["clone", "--quiet", "--", fake.remote, folder]);
  const runner = join(h.configDir(), "runner", "shop", "builder.json");
  const rcfg = JSON.parse(readFileSync(runner, "utf8")) as Json;
  ((rcfg.repos as Record<string, Json>).web as Json).folder = folder;
  writeFileSync(runner, JSON.stringify(rcfg));
  expect((await pass(h))[0]).toBe(EXIT_OK);
  await setLanding(h, "pr_green");
  const v = await info(h, "site#1");
  await ok(h, ["-p", "shop", "ticket", "accept", "site#1", "--if-rev", String(v.rev)]);
  await ok(h, ["-p", "shop", "agent", "new", "lander"]);
  await ok(h, ["agent", "enroll", "shop/lander"]);
  await ok(h, ["-p", "shop", "group", "add", "dev", "lander"]);
  const k = JSON.parse(
    readFileSync(join(h.configDir(), "agents/shop", "lander.json"), "utf8"),
  ) as Json;
  await ok(h, [
    ...["-p", "shop", "queue", "enroll", "lander", "--repo", "web"],
    ...["--device", String(k.device_id)],
  ]);
  const profile = JSON.parse(
    await ok(h, ["-p", "shop", "--json", "profile", "show", "web"]),
  ) as Json;
  const file = join(h.configDir(), "queue/shop/lander.json");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(
    file,
    JSON.stringify({
      agent_id: k.agent_id,
      repo: "web",
      url: origin,
      base: "main",
      github: "https://github.com/acme/widgets",
      folder,
      profiles: { web: { rev: profile.rev, sha256: profile.sha256 } },
      git_env: ["HOME", "PATH"],
    }),
  );
  const runs = (await info(h, "site#1")).runs as Json[];
  return { fake, folder, head: String((runs[0] as Json).head_sha) };
}

/** Make the folder's remote the public https://github.com repository; a counting `git` first on PATH. */
function onGithub(h: Harness, fake: FakeGithub, folder: string) {
  const dir = mkdtempSync(join(tmpdir(), "hmu-queue-nocreds-"));
  const bare = join(dir, "srv", "acme", "widgets.git");
  mkdirSync(dirname(bare), { recursive: true });
  git(h.dir, ["clone", "--quiet", "--bare", "--", fake.remote, bare]);
  const server = githubHttps(dir, join(dir, "srv"), "x-access-token", "tok-needed-91", true);
  git(folder, ["remote", "set-url", "origin", "https://github.com/acme/widgets.git"]);
  git(folder, ["config", "http.proxy", server.proxy]);
  git(folder, ["config", "http.sslCAInfo", server.ca]);
  const real = Bun.which("git") ?? "git";
  const bin = join(dir, "bin");
  const log = join(dir, "git-commands.log");
  mkdirSync(bin);
  writeFileSync(log, "");
  writeFileSync(
    join(bin, "git"),
    `#!/bin/sh\nfor a in "$@"; do [ "$a" = push ] && echo push >> '${log}'; done\nexec '${real}' "$@"\n`,
    { mode: 0o755 },
  );
  const pushes = () =>
    readFileSync(log, "utf8")
      .split("\n")
      .filter((l) => l === "push").length;
  const stop = () => {
    server.stop();
    rmSync(dir, { recursive: true, force: true });
  };
  return { dir, bare, bin, pushes, stop };
}

for (const kind of ["no gh", "a gh that refuses"]) {
  test(`a Queue pass with ${kind}: one error naming gh auth login, one push`, async () => {
    const h = await Harness.start();
    const { fake, folder, head } = await accepted(h);
    const gh = onGithub(h, fake, folder);
    try {
      fake.setRules("main", { contexts: ["build"], requirePullRequest: true });
      fake.setRuns(head, [...GREEN]);
      const ghPath =
        kind === "no gh"
          ? join(gh.dir, "no-such-gh")
          : fakeGhCredential(gh.dir, undefined, join(gh.dir, "calls.log"));
      const path = process.env.PATH;
      process.env.PATH = `${gh.bin}:${path ?? ""}`;
      let status: number;
      try {
        status = await h.run(["--as", "shop/lander", "queue", "--once"], {
          ...h.vars,
          HMU_WORKER_ANY_OS: "1",
          HMU_GITHUB_API: fake.apiBase,
          HMU_GH: ghPath,
        });
      } finally {
        process.env.PATH = path;
      }
      const said = h.out.take() + h.err.take();
      expect(said).toContain("gh auth login");
      expect(status).not.toBe(EXIT_OK);
      expect(said).not.toContain("could not read Username");
      expect(said).not.toContain("tok-needed");
      // The one push of the pass was the Ticket's branch; it was not run again, and nothing landed.
      expect(gh.pushes()).toBe(1);
      expect(g(h, gh.bare, "for-each-ref", "--format=%(refname)", BRANCH_REF)).toBe("");
      expect(fake.pulls).toHaveLength(0);
    } finally {
      gh.stop();
      fake.stop();
    }
  });
}
