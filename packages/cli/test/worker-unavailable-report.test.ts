/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A role the worker cannot install is in its next machine report with the
// reason (no Rust counterpart), and is gone from it once the role installs.

import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Harness } from "./harness.ts";
import { git } from "./runner-support.ts";
import { setup, web } from "./worker-team-support.ts";

setDefaultTimeout(240_000);

type Json = Record<string, unknown>;
const LINK = "https://github.com/acme/shop";

let saved: string | undefined;
beforeEach(() => {
  saved = process.env.GIT_CONFIG_GLOBAL;
});
afterEach(() => {
  if (saved === undefined) delete process.env.GIT_CONFIG_GLOBAL;
  else process.env.GIT_CONFIG_GLOBAL = saved;
});

const unavailable = async (h: Harness) => {
  const items = ((await web(h, "GET", "/v1/me/workers")).items ?? []) as Json[];
  const report = (items[0]?.report ?? {}) as Json;
  return (report.unavailable ?? null) as
    | { project_id: string; repo: string; role: string; why: string }[]
    | null;
};

test("a role that failed to install is reported with its reason, and clears after it installs", async () => {
  const h = await Harness.start();
  const origin = await setup(h);
  const bare = join(h.dir, "github-shop.git");
  git(h.dir, ["clone", "--quiet", "--bare", "--", join(h.dir, "seed"), bare]);
  const config = join(h.dir, "gitconfig");
  writeFileSync(config, `[url "file://${bare}"]\n\tinsteadOf = ${LINK}\n`);
  process.env.GIT_CONFIG_GLOBAL = config;
  const machine = JSON.parse(readFileSync(join(h.configDir(), "worker/machine.json"), "utf8"));
  const plain = join(h.dir, "plain");
  mkdirSync(plain);
  writeFileSync(join(plain, "notes.txt"), "mine\n");
  await web(h, "PUT", "/v1/projects/shop/worker-team", {
    worker_id: machine.worker_id,
    group: "dev",
    repo: {
      name: "web",
      url: origin,
      base: "main",
      author: { name: "Test Owner", email: "owner@example.org" },
      github: LINK,
      folder: plain,
    },
    template: "web",
    adopt: {},
  });
  // Not a git repository: no role installs, and each is reported with the reason.
  expect(await h.run(["worker", "run", "--once"])).not.toBe(0);
  const first = await unavailable(h);
  expect(first?.map((u) => u.role).sort()).toEqual(["build", "chat", "queue", "review", "shape"]);
  for (const u of first ?? []) {
    expect(u.repo).toBe("web");
    expect(u.why).toContain("not a git repository");
  }
  // The folder is mended: the roles install, and the report names none.
  await web(h, "PUT", "/v1/projects/shop/repos/web/link", { folder: join(h.dir, "fresh") });
  expect(await h.run(["worker", "run", "--once"])).toBe(0);
  expect(await unavailable(h)).toBeNull();
});
