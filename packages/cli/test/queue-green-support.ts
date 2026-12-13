/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The set-up of the Queue's GitHub landing tests: Ticket site#1 (or several
// Tickets, for a batch) built in a clone of the fake GitHub's repository,
// accepted, the Queue enrolled on it.

import { expect } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { creds, EXIT_OK } from "../src/index.ts";
import { session } from "../src/io.ts";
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

export async function setLanding(h: Harness, landing: string): Promise<void> {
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

/** More than the one Ticket: what else the set-up builds and accepts. */
export interface Many {
  /** The agent program's body (by default it writes first.txt). */
  agent?: string;
  /** The profile's checks (by default none). */
  checks?: unknown[];
  /** More Tickets of Request site (site#2 on), and the Tickets of other Requests. */
  more?: () => Promise<void>;
  /** The Tickets accepted, in this order (by default site#1). */
  accept?: string[];
}

/** Built by the Runner, then accepted in the order given; Ticket site#1 alone by default. The Queue enrolled on them. */
export async function accepted(h: Harness, o: Many = {}): Promise<Setup> {
  const fake = startFakeGithub("acme/widgets");
  const body = o.agent ?? "echo first > first.txt";
  const origin = await shop(h, agent(h.dir, "writer", body), o.checks ?? []);
  g(h, origin, "push", "--quiet", fake.remote, "main:main");
  const folder = join(h.dir, "workspace", "web");
  mkdirSync(join(h.dir, "workspace"), { recursive: true });
  git(h.dir, ["clone", "--quiet", "--", fake.remote, folder]);
  const runner = join(h.configDir(), "runner", "shop", "builder.json");
  const rcfg = JSON.parse(readFileSync(runner, "utf8")) as Json;
  ((rcfg.repos as Record<string, Json>).web as Json).folder = folder;
  writeFileSync(runner, JSON.stringify(rcfg));
  await o.more?.();
  const names = o.accept ?? ["site#1"];
  for (const _ of names) expect((await pass(h))[0]).toBe(EXIT_OK);
  await setLanding(h, "pr_green");
  for (const n of names) {
    const v = await info(h, n);
    await ok(h, ["-p", "shop", "ticket", "accept", n, "--if-rev", String(v.rev)]);
  }
  await lander(h, "lander", origin, folder);
  const runs = (await info(h, names[0] ?? "site#1")).runs as Json[];
  return { fake, folder, head: String((runs[0] as Json).head_sha) };
}

/** Queue device shop/`name` enrolled on repository web, with its Queue policy. */
export async function lander(h: Harness, name: string, origin: string, folder: string) {
  await ok(h, ["-p", "shop", "agent", "new", name]);
  await ok(h, ["agent", "enroll", `shop/${name}`]);
  await ok(h, ["-p", "shop", "group", "add", "dev", name]);
  const k = JSON.parse(
    readFileSync(join(h.configDir(), "agents/shop", `${name}.json`), "utf8"),
  ) as Json;
  await ok(h, [
    ...["-p", "shop", "queue", "enroll", name, "--repo", "web"],
    ...["--device", String(k.device_id)],
  ]);
  const profile = JSON.parse(
    await ok(h, ["-p", "shop", "--json", "profile", "show", "web"]),
  ) as Json;
  const file = join(h.configDir(), `queue/shop/${name}.json`);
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
}

/** A project setting, set by the owner (`queue_batch_max`, …). */
export async function setting(h: Harness, key: string, value: unknown): Promise<void> {
  await session(h.env()).client.call("PUT", `/v1/projects/shop/settings/${key}`, {
    body: { value },
  });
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
