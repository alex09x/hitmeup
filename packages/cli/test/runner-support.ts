/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Shared by the process tests of `hmu runner` (crates/hmu/tests/runner/mod.rs):
// project shop with agent builder enrolled on this machine and allowed to
// run, a real git repository as the remote, a check profile, the owner's
// policy, and Ticket site#1 Ready. The agent program is a shell script.

import { expect } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Socket, TCPSocketListener } from "bun";
import { EXIT_OK } from "../src/index.ts";
import type { Harness } from "./harness.ts";
import { ok } from "./hosting.ts";

type Json = Record<string, unknown>;

/** git in `dir`: what it printed. */
export function git(dir: string, args: string[]): string {
  const r = Bun.spawnSync(
    [
      "git",
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@t.invalid",
      "-c",
      "init.defaultBranch=main",
      ...args,
    ],
    { cwd: dir, stderr: "pipe" },
  );
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
}

/** The refs of the remote `origin` under `refs/heads/hmu/`: [ref, commit]. */
export function results(origin: string): [string, string][] {
  return git(".", ["ls-remote", "--", origin, "refs/heads/hmu/*"])
    .split("\n")
    .filter((l) => l.includes("\t"))
    .map((l) => {
      const [sha, ref] = l.split("\t");
      return [ref ?? "", sha ?? ""];
    });
}

/** The agent program: a shell script with `body`; it gets the hand-off as its last argument. */
export function agent(dir: string, name: string, body: string): string {
  const bin = join(dir, name);
  writeFileSync(bin, `#!/bin/sh\n${body}\n`);
  chmodSync(bin, 0o755);
  return bin;
}

/** Where the Runner of shop/builder keeps its state. */
export const state = (h: Harness) => join(h.configDir(), "runner-state", "shop", "builder");

export function configureSalvage(config: string, options: Json = {}): void {
  const worktrees = join(config, "volume", "worktrees");
  mkdirSync(worktrees, { recursive: true });
  mkdirSync(join(config, "worker"), { recursive: true, mode: 0o700 });
  writeFileSync(
    join(config, "worker", "routing.json"),
    JSON.stringify({ worktrees, free_space_floor_gb: 0, ...options }),
  );
}

/** Install the approved local program for shop/`name`. */
export function policyFor(h: Harness, name: string, command: string, extra: Json = {}): void {
  const key = JSON.parse(
    readFileSync(join(h.configDir(), "agents", "shop", `${name}.json`), "utf8"),
  ) as Json;
  const file = join(h.configDir(), "runner", "shop", `${name}.json`);
  let old: Json = {};
  if (existsSync(file)) {
    try {
      old = JSON.parse(readFileSync(file, "utf8")) as Json;
    } catch {
      old = {};
    }
  }
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(
    file,
    JSON.stringify({
      agent_id: key.agent_id,
      command: [command],
      env: ["PATH", "HOME"],
      timeout_s: 60,
      repos: old.repos ?? {},
      profiles: old.profiles ?? {},
      ...extra,
    }),
  );
}

export const policy = (h: Harness, command: string) => policyFor(h, "builder", command);

/** The project, repository, profile and trust; then the work. The remote's address. */
export async function shop(h: Harness, command: string, checks: unknown[]): Promise<string> {
  const origin = await shopRepo(h, command, checks);
  await manualWork(h);
  return origin;
}

export async function shopRepo(h: Harness, command: string, checks: unknown[]): Promise<string> {
  configureSalvage(h.configDir());
  expect(await h.login()).toBe(EXIT_OK);
  await ok(h, ["project", "new", "shop"]);
  await ok(h, ["-p", "shop", "agent", "new", "builder", "--roles", "builder"]);
  await ok(h, ["agent", "enroll", "shop/builder"]);
  await ok(h, ["-p", "shop", "group", "new", "dev", "--members", "builder"]);
  // The remote: one commit on `main`.
  const seed = join(h.dir, "seed");
  mkdirSync(seed, { recursive: true });
  git(seed, ["init", "--quiet"]);
  writeFileSync(join(seed, "README.md"), "# web\n");
  git(seed, ["add", "--all"]);
  git(seed, ["commit", "--quiet", "-m", "first"]);
  const origin = join(h.dir, "origin.git");
  git(h.dir, ["clone", "--quiet", "--bare", "--", seed, origin]);
  await ok(h, [
    "-p",
    "shop",
    "repo",
    "set",
    "web",
    "--url",
    origin,
    "--author-name",
    "Test Owner",
    "--author-email",
    "owner@example.org",
  ]);
  const set = ["-p", "shop", "profile", "set", "web", "--repo", "web"];
  for (const c of checks) set.push("--check-json", JSON.stringify(c));
  if (checks.length === 0) set.push("--no-checks");
  await ok(h, set);
  const key = JSON.parse(
    readFileSync(join(h.configDir(), "agents", "shop", "builder.json"), "utf8"),
  ) as Json;
  await ok(h, ["-p", "shop", "runner", "allow", "builder", "--device", String(key.device_id)]);
  policy(h, command);
  for (const what of ["repo", "profile"]) {
    const shown = await ok(h, ["--as", "shop/builder", "runner", "trust", what, "web", "--yes"]);
    expect(shown).toContain("allowed in ");
  }
  return origin;
}

/** The work: Request site in Building, Ticket site#1 Ready. */
export async function manualWork(h: Harness): Promise<void> {
  await ok(h, [
    "-p",
    "shop",
    "request",
    "new",
    "#dev",
    "Site:",
    "a",
    "page",
    "--text",
    "One page.",
  ]);
  await ok(h, ["-p", "shop", "request", "move", "site", "shaping"]);
  const spec = join(h.dir, "SPEC.md");
  writeFileSync(spec, "Goal: one page.\n");
  await ok(h, ["-p", "shop", "request", "spec", "site", "--file", spec]);
  await ok(h, ["-p", "shop", "request", "move", "site", "building", "--if-rev", "3"]);
  await ok(h, [
    "-p",
    "shop",
    "ticket",
    "new",
    "site",
    "Write",
    "the",
    "page",
    "-c",
    "index.html opens",
    "--profile",
    "web",
  ]);
  // A Ticket made in a building Request is Ready already.
}

/** One pass of the Runner of `addr` with extra variables: its exit status and output. */
export async function passAs(
  h: Harness,
  addr: string,
  vars: Record<string, string> = {},
): Promise<[number, string]> {
  const code = await h.run(["--as", addr, "runner", "--once"], { ...h.vars, ...vars });
  return [code, h.out.take()];
}

export const pass = (h: Harness, vars: Record<string, string> = {}) =>
  passAs(h, "shop/builder", vars);

/** Ticket site#1 as the server shows it. */
export async function ticket(h: Harness): Promise<Json> {
  return JSON.parse(await ok(h, ["-p", "shop", "--json", "ticket", "show", "site#1"])) as Json;
}

/** A way to the server that a test can cut. */
export interface Way {
  url: string;
  /** Nothing gets through any more, on old connections or new ones. */
  cut(): void;
}

/** A forwarder to the server at `server` (`http://host:port`). */
export function way(server: string): Way {
  const [host, port] = server
    .replace(/^http:\/\//, "")
    .replace(/\/$/, "")
    .split(":");
  const open = new Set<Socket<unknown>>();
  type Side = { up?: Socket<unknown>; queued: Uint8Array[] };
  const listener: TCPSocketListener<Side> = Bun.listen<Side>({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open(c) {
        c.data = { queued: [] };
        open.add(c);
        Bun.connect({
          hostname: host ?? "127.0.0.1",
          port: Number(port),
          socket: {
            open(up) {
              open.add(up);
              c.data.up = up;
              for (const b of c.data.queued.splice(0)) up.write(b);
            },
            data(_, b) {
              c.write(b);
            },
            close() {
              c.end();
            },
            error() {
              c.end();
            },
          },
        }).catch(() => c.end());
      },
      data(c, b) {
        if (c.data.up === undefined) c.data.queued.push(new Uint8Array(b));
        else c.data.up.write(b);
      },
      close(c) {
        c.data.up?.end();
      },
    },
  });
  return {
    url: `http://127.0.0.1:${listener.port}`,
    cut() {
      listener.stop(true);
      for (const s of open) s.terminate();
      open.clear();
    },
  };
}

/** Point every saved server address of `h` at `url`; where it pointed. */
export function point(h: Harness, url: string): string {
  let was = "";
  for (const f of [
    join(h.configDir(), "credentials.json"),
    join(h.configDir(), "agents", "shop", "builder.json"),
  ]) {
    const v = JSON.parse(readFileSync(f, "utf8")) as Json;
    was = String(v.server);
    v.server = url;
    writeFileSync(f, JSON.stringify(v));
  }
  return was;
}
