/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The set-up of the Queue's GitHub landing tests: Ticket site#1 built in a
// clone of the fake GitHub's repository, accepted, the Queue enrolled on it.

import { expect } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { creds, EXIT_OK } from "../src/index.ts";
import { type FakeGithub, fakeGh, startFakeGithub } from "./fake-github.ts";
import type { Harness } from "./harness.ts";
import { ok } from "./hosting.ts";
import { agent, git, pass, shop } from "./runner-support.ts";

export type Json = Record<string, unknown>;

export const BRANCH = "hitmeup/site-1";
export const GREEN = [
  { name: "build", status: "completed", conclusion: "success" },
  { name: "lint", status: "completed", conclusion: "success" },
] as const;
export const RED = [
  { name: "build", status: "completed", conclusion: "success" },
  { name: "lint", status: "completed", conclusion: "failure" },
] as const;

export const info = async (h: Harness, name: string) =>
  JSON.parse(await ok(h, ["-p", "shop", "--json", "ticket", "show", name])) as Json;

/** git on the bare repository `dir`. */
export const g = (h: Harness, dir: string, ...args: string[]) =>
  git(h.dir, ["--git-dir", dir, ...args]);

export interface Setup {
  fake: FakeGithub;
  folder: string;
  head: string;
}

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
export async function accepted(h: Harness): Promise<Setup> {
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

/** One pass of the Queue against the fake GitHub; the exit status and what it said. */
export const queue = async (h: Harness, fake: FakeGithub, more: Record<string, string> = {}) => {
  const status = await h.run(["--as", "shop/lander", "queue", "--once"], {
    ...h.vars,
    HMU_WORKER_ANY_OS: "1",
    HMU_GITHUB_API: fake.apiBase,
    HMU_GH: fakeGh(h.dir, "machine-token"),
    HMU_QUEUE_POLL_MS: "50",
    ...more,
  });
  return [status, h.out.take()] as const;
};
